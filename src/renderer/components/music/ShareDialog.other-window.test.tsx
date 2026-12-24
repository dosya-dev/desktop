// Two windows sharing the same playlist: Done changes only what this dialog
// changed, a newer list is shown while nothing was changed here, and a list
// that arrives late overwrites nothing.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/workspace-context", () => ({ useWorkspace: () => ({ active: { id: "ws_1" } }), onWorkspaceChange: () => () => {}, getActiveWorkspaceId: () => "ws_1" }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const h = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  api: { get: (p: string) => h.get(p), put: (p: string, body: unknown) => h.put(p, body), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));

const { ShareDialog } = await import("./ShareDialog");
const { ApiError } = await import("@/lib/api-client");
const { toast } = await import("sonner");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

const list = { id: "l1", title: "Road trip", created_by: "u1" } as unknown as Parameters<typeof ShareDialog>[0]["list"];
const person = (id: string, role = "viewer") => ({ principal_type: "user", principal_id: id, role });
const roster = [
  { user_id: "u1", name: "Olivia Owner", email: "o@x.io" },
  { user_id: "u2", name: "Ada Lovelace", email: "ada@x.io" },
  { user_id: "u3", name: "Grace Hopper", email: "grace@x.io" },
];

let members: unknown[] = [];
let team: unknown[] = [];
let held: Promise<void> | null = null;
let heldTeam: Promise<void> | null = null;
let heldSave: Promise<void> | null = null;
let failMembers = false;
/** The body of a 400: what the server says when it does not take a list. */
let refusal: Record<string, unknown> | null = null;
let saved: unknown[] = [];
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };

let root: Root | null = null;
let el: HTMLDivElement | null = null;
let qc: QueryClient;
let setOpen: (o: boolean) => void = () => {};
function Host() {
  const [open, set] = useState(false);
  setOpen = set;
  return open ? <ShareDialog list={list} onClose={() => set(false)} /> : null;
}

beforeEach(() => {
  members = [person("u2")];
  team = roster;
  held = null; heldTeam = null; heldSave = null; failMembers = false; refusal = null; saved = [];
  vi.mocked(toast.error).mockReset();
  // The app's own staleTime: every opening must ask again all the same.
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 5 * 60_000 } } });
  h.get.mockReset(); h.put.mockReset();
  h.put.mockImplementation(async () => { await heldSave; if (refusal) throw new ApiError(String(refusal.error), 400, { ok: false, ...refusal }); return { ok: true, members: saved }; });
  h.get.mockImplementation(async (path: string) => {
    if (path.startsWith("/api/team")) { const now = team; await heldTeam; return { ok: true, members: now }; }
    const now = members; const fail = failMembers;
    await held;
    if (fail) throw new Error("offline");
    return { ok: true, members: now };
  });
});
afterEach(() => { if (root) act(() => root!.unmount()); el?.remove(); document.body.innerHTML = ""; root = null; el = null; });

const flush = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });
async function mount() {
  el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
  await act(async () => { root!.render(<QueryClientProvider client={qc}><Host /></QueryClientProvider>); });
}
const setDialog = async (open: boolean) => { await act(async () => { setOpen(open); }); await flush(); };
const q = <T extends Element>(s: string) => document.body.querySelector<T>(s);
const roleOf = (id: string) => q<HTMLSelectElement>(`[data-testid="share-role-${id}"]`)?.value;
const click = async (e: Element | null) => { await act(async () => { (e as HTMLElement).click(); }); await flush(); };
const setValue = async (e: HTMLInputElement | HTMLSelectElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), "value")!.set!.call(e, value);
    e.dispatchEvent(new Event(e instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
};
const search = async (text: string) => { await setValue(q<HTMLInputElement>('[data-testid="share-invite-input"]')!, text); await flush(); };
const everyoneSwitch = () => q<HTMLButtonElement>('[data-testid="share-everyone-switch"]')!;
const setRole = (id: string, role: string) => setValue(q<HTMLSelectElement>(`[data-testid="share-role-${id}"]`)!, role);
const done = () => click(q('[data-testid="share-done"]'));
const puts = () => h.put.mock.calls.map((c) => c[1]) as { members: unknown[]; base?: unknown[] }[];

describe("ShareDialog next to another window", () => {
  it("sends the list it started from with a save, so the server knows what was changed here", async () => {
    members = [{ ...person("u2", "contributor"), list_id: "l1", added_by: "u1", added_at: 5 }];
    await mount();
    await setDialog(true);
    await click(q('[data-testid="share-everyone-switch"]'));
    await done();
    expect(h.put.mock.calls[0][0]).toBe("/api/music/lists/l1/members");
    expect(puts()).toEqual([{
      workspace_id: "ws_1",
      members: [{ principal_type: "workspace", principal_id: "ws_1", role: "viewer" }, person("u2", "contributor")],
      base: [person("u2", "contributor")],
    }]);
  });

  it("asks for the list again each time it opens and shows it: somebody removed elsewhere is not sent", async () => {
    await mount();
    await setDialog(true);
    expect(roleOf("u2")).toBe("viewer");
    await setDialog(false);
    members = [person("u3", "editor")]; // another window swapped Ada for Grace
    await setDialog(true);
    expect(roleOf("u2")).toBeUndefined();
    expect(roleOf("u3")).toBe("editor");
    await setRole("u3", "viewer");
    await done();
    expect(puts()[0]).toMatchObject({ members: [person("u3")], base: [person("u3", "editor")] });
  });

  it("a newer list that arrives after a change overwrites nothing, and the save names the list that was on screen", async () => {
    await mount();
    await setDialog(true);
    await setDialog(false);
    const late = gate();
    held = late.p;
    members = [person("u3")];
    await setDialog(true);
    await setRole("u2", "editor");
    late.open();
    await flush();
    expect(roleOf("u2")).toBe("editor");
    expect(roleOf("u3")).toBeUndefined();
    await done();
    expect(puts()[0]).toMatchObject({ members: [person("u2", "editor")], base: [person("u2")] });
  });

  it("opens with the saved list at once, before it has been read again", async () => {
    await mount();
    await setDialog(true);
    await setRole("u2", "remove");
    saved = [person("u3", "contributor")]; // the merged list the server stored
    held = new Promise(() => {});
    await done();
    expect(q('[data-testid="share-dialog"]')).toBeNull();
    await setDialog(true);
    expect(roleOf("u2")).toBeUndefined();
    expect(roleOf("u3")).toBe("contributor");
  });

  it("takes no change while a save is running, so nothing is lost when the dialog closes, and takes them again when it failed", async () => {
    await mount();
    await setDialog(true);
    await setValue(q<HTMLInputElement>('[data-testid="share-invite-input"]')!, "grace");
    let fail!: (e: Error) => void;
    heldSave = new Promise((_, reject) => { fail = reject; });
    await done();
    await click(q('[data-invite="u3"]'));
    await setRole("u2", "remove");
    await click(q('[data-testid="share-everyone-switch"]'));
    expect(roleOf("u3")).toBeUndefined();
    expect(q<HTMLInputElement>('[data-testid="share-invite-input"]')!.value).toBe("grace");
    expect(roleOf("u2")).toBe("viewer");
    expect(q('[data-testid="share-everyone-switch"]')!.getAttribute("aria-checked")).toBe("false");
    fail(new Error("offline"));
    await flush();
    await click(q('[data-invite="u3"]'));
    await setRole("u2", "editor");
    heldSave = null;
    await done();
    expect(puts().map((p) => p.members)).toEqual([[person("u2")], [person("u2", "editor"), person("u3")]]);
    expect(q('[data-testid="share-dialog"]')).toBeNull();
  });

  it("nobody can be added or saved before the list is there, so no pick is lost when it arrives", async () => {
    const late = gate();
    held = late.p;
    await mount();
    await setDialog(true);
    await setValue(q<HTMLInputElement>('[data-testid="share-invite-input"]')!, "grace");
    await flush();
    expect(q('[data-invite="u3"]')).toBeNull();
    expect(q<HTMLButtonElement>('[data-testid="share-done"]')!.disabled).toBe(true);
    late.open();
    await flush();
    await click(q('[data-invite="u3"]'));
    await done();
    expect(puts()[0]).toMatchObject({ members: [person("u2"), person("u3")], base: [person("u2")] });
  });

  it("a list that could not be read cannot be saved as an empty one", async () => {
    failMembers = true;
    await mount();
    await setDialog(true);
    expect(q('[data-testid="share-error"]')).not.toBeNull();
    expect(q<HTMLButtonElement>('[data-testid="share-everyone-switch"]')!.disabled).toBe(true);
    await done();
    expect(puts()).toEqual([]);
  });

  it("takes off nobody but the people removed here, also when it does not know their names", async () => {
    qc.setQueryData(["music-roster", "ws_1"], roster);
    team = [roster[0], roster[2], { user_id: "u4", name: "Eve", email: "eve@x.io" }]; // Ada left, Eve joined
    members = [person("u2"), person("u4")];
    saved = members;
    const late = gate();
    heldTeam = late.p;
    await mount();
    await setDialog(true);
    await done();
    expect(puts()[0].members).toEqual([person("u2"), person("u4")]);
    late.open();
    await setDialog(true);
    expect(q('[data-person="u4"]')!.textContent).toContain("Eve");
    expect(q('[data-person="u2"]')).toBeNull(); // nobody to give a role to any more
    await done();
    // Who has left is the server's to know: it drops that row, and it alone.
    expect(puts()[1]).toMatchObject({ members: [person("u2"), person("u4")], base: [person("u2"), person("u4")] });
  });

  it("Done without a change keeps somebody who joined after the names were read", async () => {
    await mount();
    await setDialog(true);
    members = [person("u2"), person("u4", "editor")]; // Eve joined and was added in another window
    await act(async () => { await qc.invalidateQueries({ queryKey: ["music", "ws_1"] }); }); // an upload finished: the list is read again, the names are not
    await flush();
    await done();
    expect(puts()[0]).toMatchObject({ members: [person("u2"), person("u4", "editor")], base: [person("u2"), person("u4", "editor")] });
  });

  it("somebody who has left the workspace takes no place on a full list", async () => {
    members = Array.from({ length: 100 }, (_, i) => person(`x${i}`));
    team = [...roster, ...Array.from({ length: 99 }, (_, i) => ({ user_id: `x${i}`, name: `Person ${i}`, email: `p${i}@x.io` }))];
    await mount();
    await setDialog(true);
    expect(q('[data-testid="share-full"]')).toBeNull();
    await search("grace");
    await click(q('[data-invite="u3"]'));
    await done();
    expect(puts()[0]).toMatchObject({ members: [...members, person("u3")], base: members });
  }, 20_000);

  describe("after the server refused the list", () => {
    const toasts = () => vi.mocked(toast.error).mock.calls.map((c) => String(c[0]));
    const full = { error: "At most 100 members", code: "too_many_members" };

    it("a list another window filled up: says so and goes on from the list as it is now, with what was changed here", async () => {
      await mount();
      await setDialog(true);
      await search("grace");
      await click(q('[data-invite="u3"]'));
      await click(everyoneSwitch());
      members = [person("u2", "editor"), person("u4")];
      refusal = full;
      await done();
      expect(toasts()).toEqual(["This list is shared with as many people as it can be (100). Remove someone to add another."]);
      expect(roleOf("u2")).toBe("editor");
      refusal = null;
      await click(everyoneSwitch());
      await done();
      expect(puts()[1]).toMatchObject({ members: [person("u2", "editor"), person("u4"), person("u3")], base: members });
      expect(q('[data-testid="share-dialog"]')).toBeNull();
    });

    it("goes on from the list as it is now, also when Music is refreshed while that list is on its way", async () => {
      await mount();
      await setDialog(true);
      await click(everyoneSwitch());
      members = [person("u2"), person("u3", "editor")];
      refusal = full;
      const late = gate();
      held = late.p;
      await done();
      await act(async () => { void qc.invalidateQueries({ queryKey: ["music", "ws_1"] }); }); // a song that finished uploading does this
      await flush();
      late.open();
      await flush();
      expect(roleOf("u3")).toBe("editor");
      refusal = null;
      await done();
      expect(puts()[1]).toMatchObject({ members: [{ principal_type: "workspace", principal_id: "ws_1", role: "viewer" }, person("u2"), person("u3", "editor")], base: members });
    });

    it("an answer that was asked for before a save does not come back at the next opening", async () => {
      await mount();
      await setDialog(true);
      await setRole("u2", "editor");
      refusal = full;
      const late = gate();
      held = late.p;
      await done();
      refusal = null;
      saved = [person("u2", "editor")];
      held = new Promise(() => {}); // no list asked for from here on arrives
      await done();
      expect(q('[data-testid="share-dialog"]')).toBeNull();
      late.open();
      await flush();
      await setDialog(true);
      expect(roleOf("u2")).toBe("editor");
    });

    it("somebody invited here has left: says so, takes them off, and the next try works", async () => {
      await mount();
      await setDialog(true);
      await search("grace");
      await click(q('[data-invite="u3"]'));
      await setRole("u2", "editor");
      team = roster.slice(0, 2);
      refusal = { error: "Not a member of this workspace", code: "not_in_workspace", user_ids: ["u3"] };
      await done();
      expect(toasts()).toEqual(["Someone on this list is no longer in this workspace. We took them off. Try again."]);
      expect(q('[data-person="u3"]')).toBeNull();
      await search("grace");
      expect(q('[data-invite="u3"]')).toBeNull(); // the names were read again
      refusal = null;
      await done();
      expect(puts()[1]).toMatchObject({ members: [person("u2", "editor")], base: [person("u2")] });
    });
  });

  it("while a save runs every control is off and says so, the focus stays on Done, and pressing it again sends nothing", async () => {
    members = [person("u2"), { principal_type: "workspace", principal_id: "ws_1", role: "viewer" }];
    await mount();
    await setDialog(true);
    await search("grace");
    const doneButton = () => q<HTMLButtonElement>('[data-testid="share-done"]')!;
    const controls = () => [...document.body.querySelectorAll<HTMLInputElement>('[data-testid="share-dialog"] :is(input, select, button)')].filter((c) => c !== (doneButton() as Element));
    expect(controls().filter((c) => c.disabled)).toEqual([]);
    doneButton().focus();
    let fail!: (e: Error) => void;
    heldSave = new Promise((_, reject) => { fail = reject; });
    await done();
    expect(controls().length).toBeGreaterThan(4);
    expect(controls().filter((c) => !c.disabled).map((c) => c.outerHTML)).toEqual([]);
    // Not `disabled`: a button that is switched off that way loses the focus it has, and Escape and Tab with it.
    expect(doneButton().disabled).toBe(false);
    expect(doneButton().getAttribute("aria-disabled")).toBe("true");
    expect(doneButton().getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(doneButton());
    await done();
    expect(puts()).toHaveLength(1);

    fail(new Error("offline"));
    await flush();
    expect(vi.mocked(toast.error).mock.calls).toEqual([["Something went wrong"]]);
    expect(controls().filter((c) => c.disabled)).toEqual([]);
    expect(doneButton().hasAttribute("aria-disabled")).toBe(false);
    expect(doneButton().hasAttribute("aria-busy")).toBe(false);
    expect(document.activeElement).toBe(doneButton());
    heldSave = null;
    await done();
    expect(puts()).toHaveLength(2);
    expect(q('[data-testid="share-dialog"]')).toBeNull();
  });
});
