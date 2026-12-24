// QA TC-039: the Hide dialog sometimes showed only a spinner, forever. It
// waited on three requests with no deadline, so one request that never
// answered left it spinning with Apply greyed out. Now the visibility read has
// a deadline and the dialog offers a retry; the roster no longer gates it.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";

const { get, post, me } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({ ok: true })),
  me: { roleId: null as string | null },
}));
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  api: { get, post },
}));
vi.mock("@/lib/use-permissions", () => ({ usePermissions: () => ({ roleId: me.roleId }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ApiError, NetworkError } from "@/lib/api-client";
import { toast } from "sonner";
import { HideModal, HIDE_LOAD_TIMEOUT_MS } from "./HideModal";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

/** A request that only ever ends by being aborted, like a stalled connection. */
function hang(_path: string, signal?: AbortSignal) {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  });
}

function roster(path: string) {
  if (path.startsWith("/api/team")) return Promise.resolve({ ok: true, members: [] });
  if (path.startsWith("/api/roles")) return Promise.resolve({ ok: true, roles: [] });
  return null;
}

beforeEach(() => {
  vi.useFakeTimers();
  get.mockReset();
  post.mockReset();
  post.mockImplementation(async () => ({ ok: true }));
  me.roleId = null;
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.useRealTimers();
});

async function open() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <HideModal
        open
        target={{ id: "f1", name: "report.docx", type: "file" }}
        workspaceId="ws1"
        onClose={() => {}}
        onDone={() => {}}
      />,
    );
  });
}

const spinner = () => document.body.querySelector('[role="status"]');
const button = (text: string) =>
  [...document.body.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);

describe("HideModal - loading never spins forever", () => {
  it("a visibility read that never answers turns into an error with Retry, and Retry loads", async () => {
    get.mockImplementation((path: string, signal?: AbortSignal) => roster(path) ?? hang(path, signal));
    await open();
    expect(spinner(), "spinner while loading").toBeTruthy();

    await act(async () => { await vi.advanceTimersByTimeAsync(HIDE_LOAD_TIMEOUT_MS + 10); });
    expect(spinner(), "spinner gone after the deadline").toBeNull();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toMatch(/reach the server/i);
    expect(button("Apply")?.disabled, "Apply stays off without the current state").toBe(true);

    get.mockImplementation((path: string) => roster(path) ?? Promise.resolve({ ok: true, hidden_mode: "everyone", rules: [] }));
    await act(async () => { button("Retry")!.click(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(spinner()).toBeNull();
    expect(document.body.querySelector('[role="alert"]')).toBeNull();
    const everyone = [...document.body.querySelectorAll<HTMLInputElement>('input[name="hide-mode"]')][1];
    expect(everyone.checked, "loaded mode is shown").toBe(true);
    expect(button("Apply")?.disabled).toBe(false);
  });

  it("a stalled member/role list does not hold the dialog", async () => {
    get.mockImplementation((path: string, signal?: AbortSignal) =>
      path.startsWith("/api/files/") ? Promise.resolve({ ok: true, hidden_mode: "none", rules: [] }) : hang(path, signal));
    await open();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(spinner()).toBeNull();
    expect(button("Apply")?.disabled).toBe(false);
  });
});

/**
 * The lists only put names in the pickers, and a role may be allowed to see
 * one of them and not the other. They used to be read as a pair, so one
 * refusal emptied both and the dialog said the workspace had nobody in it.
 */
describe("HideModal - the people and the roles are read on their own", () => {
  type Target = { id: string; name: string; type: "file" | "folder" };
  type Answer = () => Promise<unknown>;
  const FILE: Target = { id: "fi_1", name: "Salaries.xlsx", type: "file" };
  const FOLDER: Target = { id: "fo_1", name: "Holiday", type: "folder" };
  const MEMBERS = [
    { user_id: "u_me", name: "Me", email: "me@x.test", role_id: "r_admin", is_you: true },
    { user_id: "u_2", name: "Bora", email: "bora@x.test", role_id: "r_member", is_you: false },
    { user_id: "u_3", name: "Cem", email: "cem@x.test", role_id: "r_member", is_you: false },
  ];
  const ROLES = [{ id: "r_admin", name: "Admin" }, { id: "r_member", name: "Member" }];
  const NO_MEMBERS = "You don't have permission to view team members";
  const NO_ROLES = "You don't have permission to view roles";
  const refused = (error: string): Answer => () => Promise.reject(new ApiError(error, 403, { ok: false, error }));
  const answers = {
    state: (async () => ({ ok: true, hidden_mode: "users", rules: [{ target_id: "u_2" }, { target_id: "u_3" }] })) as Answer,
    team: (async () => ({ ok: true, members: MEMBERS })) as Answer,
    roles: (async () => ({ ok: true, roles: ROLES })) as Answer,
  };

  /** Each read answers as told, and ends when it is aborted, like a real one. */
  function wire(over: Partial<Record<"state" | "team" | "roles", (path: string) => Promise<unknown>>> = {}) {
    const a = { ...answers, ...over };
    get.mockImplementation((path: string, signal?: AbortSignal) => {
      const read = path.endsWith("/hide") ? a.state : path.startsWith("/api/team") ? a.team : a.roles;
      return new Promise((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        read(path).then(resolve, reject);
      });
    });
  }
  async function show(target: Target | null, workspaceId = "ws1") {
    if (!root) {
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
    }
    await act(async () => {
      root!.render(<HideModal open={!!target} target={target} workspaceId={workspaceId} onClose={() => {}} onDone={() => {}} />);
    });
    await act(async () => {});
  }

  const text = () => document.body.textContent ?? "";
  const apply = () => button("Apply")!;
  const radios = () => [...document.body.querySelectorAll<HTMLInputElement>('input[name="hide-mode"]')];
  /** 0 Visible, 1 everybody, 2 specific users, 3 specific roles. */
  const checked = () => radios().findIndex((r) => r.checked);
  const pick = (n: number) => act(async () => { radios()[n]!.click(); });
  const row = (label: string) => [...document.body.querySelectorAll("button")].find((b) => b.textContent?.includes(label));
  const failed = () => document.body.querySelector('[data-testid="hide-list-error"]')?.textContent ?? null;
  const posts = () => post.mock.calls.map(([path, body]) => ({ path, body }));

  it("shows the roles when only the member list is refused, and says why the people are missing", async () => {
    wire({ team: refused(NO_MEMBERS) });
    await show(FILE);
    expect(text()).not.toContain("No members found");
    expect(failed()).toContain("We couldn't load the members");
    expect(failed()).toContain(NO_MEMBERS);
    await pick(3);
    expect(row("Member")).toBeTruthy();
    expect(text()).not.toContain("No roles found");
    expect(failed(), "nothing is missing here").toBeNull();
  });

  it("shows the people when only the role list is refused, and says why the roles are missing", async () => {
    wire({ roles: refused(NO_ROLES) });
    await show(FILE);
    expect(row("Bora")).toBeTruthy();
    expect(failed()).toBeNull();
    await pick(3);
    expect(text()).not.toContain("No roles found");
    expect(failed()).toContain(NO_ROLES);
  });

  it.each([
    ["the role list", { roles: refused(NO_ROLES) }],
    ["the member list", { team: refused(NO_MEMBERS) }],
    ["both lists", { team: refused(NO_MEMBERS), roles: refused(NO_ROLES) }],
  ] as const)("keeps a hidden file hidden from the same people when %s is refused", async (_what, over) => {
    wire(over);
    await show(FILE);
    expect(checked()).toBe(2);
    expect(text()).toContain("2 selected");
    await act(async () => { apply().click(); });
    expect(posts()).toEqual([{ path: "/api/files/fi_1/hide", body: { hidden_mode: "users", targets: ["u_2", "u_3"] } }]);
  });

  it("puts the saved people back when the saved option is picked again", async () => {
    wire({ team: refused(NO_MEMBERS) });
    await show(FILE);
    await pick(1);
    await pick(2);
    await act(async () => { apply().click(); });
    expect(posts().map((p) => p.body)).toEqual([{ hidden_mode: "users", targets: ["u_2", "u_3"] }]);
  });

  it("names both lists, once, when neither could be loaded", async () => {
    wire({ team: refused(NO_MEMBERS), roles: refused(NO_ROLES) });
    await show(FILE);
    expect(failed()).toBe(`Members and roles could not be loaded: ${NO_MEMBERS}`);
  });

  it("a connection that never answers says so once, and Try again fills the lists without touching the choice", async () => {
    let works = false;
    const list = (answer: Answer) => () => (works ? answer() : new Promise(() => {}));
    wire({ team: list(answers.team), roles: list(answers.roles) });
    await show(FILE);
    expect(checked()).toBe(2);
    expect(failed(), "still on their way").toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(HIDE_LOAD_TIMEOUT_MS + 10); });
    expect(failed()).toMatch(/^Members and roles could not be loaded\./);
    expect(text().match(/could not be loaded/g)).toHaveLength(1);
    expect(apply().disabled).toBe(false);

    works = true;
    await act(async () => { button("Try again")!.click(); });
    expect(failed()).toBeNull();
    expect(row("Bora")).toBeTruthy();
    expect(checked()).toBe(2);
    expect(text()).toContain("2 selected");
  });

  it("keeps your own role out of reach when the member list, which names it, is refused", async () => {
    me.roleId = "r_admin";
    wire({ team: refused(NO_MEMBERS) });
    await show(FILE);
    await pick(3);
    expect(row("Admin")!.disabled).toBe(true);
    expect(row("Member")!.disabled).toBe(false);
  });

  it("does not show the people of the workspace that was open before", async () => {
    wire({ team: (path) => (path.includes("ws1") ? answers.team() : refused(NO_MEMBERS)()) });
    await show(FILE, "ws1");
    expect(row("Bora")).toBeTruthy();
    await show(null, "ws1");
    await show(FOLDER, "ws2");
    expect(row("Bora")).toBeUndefined();
    expect(failed()).toContain(NO_MEMBERS);
  });

  it("never carries the last item over to one that cannot be read", async () => {
    wire({ state: (path) => (path.includes("fi_1") ? answers.state() : refused("Access denied")()) });
    await show(FILE);
    expect(checked()).toBe(2);
    await show(null);
    await show(FOLDER);
    expect(radios()).toHaveLength(0);
    expect(text()).toContain("Access denied");
    expect(apply().disabled).toBe(true);
  });

  // An album's own folder is hidden in a way only the album sets. The server
  // refuses it from here, so it is never sent back.
  it("waits for a choice on an album's folder instead of sending its own setting back", async () => {
    wire({ state: async () => ({ ok: true, hidden_mode: "only_users", rules: [{ target_id: "u_2" }] }) });
    await show(FOLDER);
    expect(checked()).toBe(-1);
    expect(apply().disabled).toBe(true);
    await pick(1);
    expect(apply().disabled).toBe(false);
    await act(async () => { apply().click(); });
    expect(posts()).toEqual([{ path: "/api/folders/fo_1/hide", body: { hidden_mode: "everyone" } }]);
  });

  // The server says what is wrong and what to do about it, a list that is too
  // long for one item, say. A save that got no answer says that instead.
  it.each([
    ["the reason the server gives", new ApiError("You can hide this from up to 200 people.", 400, { ok: false }), "You can hide this from up to 200 people."],
    ["that the server cannot be reached", new NetworkError("offline"), "Can't reach the server. Check your connection and try again."],
    ["its own sentence for anything else", new Error("boom"), "Failed to update visibility"],
  ] as const)("shows %s when a save fails, and keeps the choice", async (_what, failure, sentence) => {
    wire();
    post.mockImplementation(async () => { throw failure; });
    await show(FILE);
    await act(async () => { row("Cem")!.click(); });
    await act(async () => { apply().click(); });
    expect(posts().map((p) => p.body)).toEqual([{ hidden_mode: "users", targets: ["u_2"] }]);
    expect(text()).toContain(sentence);
    expect(text()).not.toContain("boom");
    expect(checked()).toBe(2);
    expect(text()).toContain("1 selected");
    expect(apply().disabled).toBe(false);
  });
});

// The dialog can be closed while Apply runs, and opened for another item. The
// answer for the first one must not close that dialog, nor show its error
// there. Some pages keep one dialog, others build one for each opening.
describe.each([["one dialog for every opening", true], ["a new dialog for each opening", false]])("HideModal - closed before Apply was done, %s", (_what, keeps) => {
  type Target = { id: string; name: string; type: "file" | "folder" };
  const A: Target = { id: "fa", name: "Salaries.xlsx", type: "file" };
  const B: Target = { id: "fb", name: "Payroll", type: "folder" };
  const FAILED = "Failed to update visibility";
  let saved: Record<string, string>;
  let posts: { path: string; mode: string; answer: (r: unknown) => Promise<void>; refuse: () => Promise<void> }[];
  let show!: (target: Target | null) => Promise<void>;
  const onClose = vi.fn();
  const onDone = vi.fn();

  beforeEach(async () => {
    saved = {};
    posts = [];
    for (const f of [onClose, onDone, vi.mocked(toast.success), vi.mocked(toast.error)]) f.mockClear();
    get.mockImplementation((path: string) => roster(path) ?? Promise.resolve({ ok: true, hidden_mode: saved[path] ?? "none", rules: [] }));
    post.mockImplementation(((path: string, body: { hidden_mode: string }) => new Promise((resolve, reject) => {
      posts.push({
        path,
        mode: body.hidden_mode,
        answer: (r) => act(async () => { saved[path] = body.hidden_mode; resolve(r); }),
        refuse: () => act(async () => { reject(new Error("no")); }),
      });
    })) as unknown as () => Promise<{ ok: boolean }>);
    let setTarget!: (target: Target | null) => void;
    function Host() {
      const [target, set] = useState<Target | null>(null);
      setTarget = set;
      if (!keeps && !target) return null;
      return <HideModal open={!!target} target={target} workspaceId="ws1" onClose={() => { onClose(); set(null); }} onDone={onDone} />;
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => { root!.render(<Host />); });
    show = async (target) => { await act(async () => { setTarget(target); }); await act(async () => {}); };
  });
  afterEach(() => { post.mockImplementation(async () => ({ ok: true })); });

  const dialog = () => document.body.querySelector('[role="dialog"]');
  const press = (text: string) => act(async () => { button(text)!.click(); });
  const radios = () => [...document.body.querySelectorAll<HTMLInputElement>('input[name="hide-mode"]')];
  const checked = () => radios().findIndex((r) => r.checked);
  const pick = (n: number) => act(async () => { radios()[n].click(); });

  it("leaves the dialog of the next item open, with what was picked there", async () => {
    await show(A);
    await pick(1);
    await press("Apply");
    await press("Cancel");
    await show(B);
    await pick(1);
    await posts[0].answer({ ok: true });
    expect(dialog()!.textContent).toContain("Hide folder");
    expect(checked()).toBe(1);
    // The first item is hidden now: that is said, and the list is read again.
    expect(vi.mocked(toast.success).mock.calls[0][1]).toEqual({ description: "Salaries.xlsx is now hidden." });
    expect(onDone).toHaveBeenCalledTimes(1);

    await press("Apply");
    expect(posts.map((p) => [p.path, p.mode])).toEqual([["/api/files/fa/hide", "everyone"], ["/api/folders/fb/hide", "everyone"]]);
    await posts[1].answer({ ok: true });
    expect(dialog()).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("lets the next item be applied while the first one still runs, each with an end of its own", async () => {
    await show(A);
    await pick(1);
    await press("Apply");
    await press("Cancel");
    await show(B);
    expect(button("Apply")!.disabled).toBe(false);
    await pick(1);
    await press("Apply");
    expect(posts).toHaveLength(2);
    await posts[0].answer({ ok: true });
    expect(button("Apply")!.disabled).toBe(true);
    await posts[1].answer({ ok: true });
    expect(dialog()).toBeNull();
  });

  it.each([
    ["is refused", (n: number) => posts[n].refuse()],
    ["answers that it failed", (n: number) => posts[n].answer({ ok: false, error: FAILED })],
  ])("names the first item outside the dialog when it %s, and shows no error for the next one", async (_end, end) => {
    await show(A);
    await pick(1);
    await press("Apply");
    await press("Cancel");
    await show(B);
    await end(0);
    expect(dialog()!.textContent).toContain("Hide folder");
    expect(dialog()!.textContent).not.toContain(FAILED);
    expect(vi.mocked(toast.error).mock.calls).toEqual([[FAILED, { description: "Salaries.xlsx" }]]);
    expect(onDone).not.toHaveBeenCalled();
  });

  it.each([
    ["worked", (n: number) => posts[n].answer({ ok: true }), 1],
    ["failed", (n: number) => posts[n].refuse(), 0],
  ])("reads the visibility of the same item only once the change that runs has %s", async (_end, end, mode) => {
    await show(A);
    await pick(1);
    await press("Apply");
    await press("Cancel");
    await show(A);
    // Read now, it would be the state from before, and Apply would put that back.
    expect(spinner()).toBeTruthy();
    expect(button("Apply")!.disabled).toBe(true);
    await end(0);
    await act(async () => {});
    expect(checked()).toBe(mode);
    expect(button("Apply")!.disabled).toBe(false);
  });

  it("says that the visibility cannot be read when the change that runs never ends", async () => {
    await show(A);
    await pick(1);
    await press("Apply");
    await press("Cancel");
    await show(A);
    await act(async () => { await vi.advanceTimersByTimeAsync(HIDE_LOAD_TIMEOUT_MS + 10); });
    expect(document.body.querySelector('[role="alert"]')?.textContent).toMatch(/reach the server/i);
    expect(button("Apply")!.disabled).toBe(true);
    await posts[0].answer({ ok: true });
    await press("Retry");
    await act(async () => {});
    expect(checked()).toBe(1);
  });

  it("keeps the error in the dialog as long as that is open, and closes once it worked", async () => {
    await show(A);
    await pick(1);
    await press("Apply");
    await posts[0].refuse();
    expect(dialog()!.textContent).toContain(FAILED);
    expect(toast.error).not.toHaveBeenCalled();
    expect(button("Apply")!.disabled).toBe(false);
    await press("Apply");
    await posts[1].answer({ ok: true });
    expect(dialog()).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledTimes(1);
  });
});
