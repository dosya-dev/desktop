// Two people, or two windows, sharing the same album: a save changes only what
// this dialog changed, a newer list is shown while nothing was changed here,
// and a list that arrives late never takes a tick away.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/workspace-context", () => ({ useWorkspace: () => ({ active: { id: "ws_1" } }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const h = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  api: { get: (p: string) => h.get(p), put: (p: string, body: unknown) => h.put(p, body), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));

const { AlbumMembersDialog, rosterQueryKey } = await import("./AlbumMembersDialog");
const { albumQueryKey, useAlbum } = await import("@/lib/use-albums");
const { ApiError } = await import("@/lib/api-client");
const { toast } = await import("sonner");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

type Role = "viewer" | "contributor" | "editor";
const person = (id: string, role: Role = "viewer") => ({ principal_type: "user" as const, principal_id: id, role });
const everyone = (role: Role = "viewer") => ({ principal_type: "workspace" as const, principal_id: "ws_1", role });
const colleague = (id: string) => ({ user_id: id, name: id, email: `${id}@example.com`, avatar_url: null });

/** What the server has now. A read that is held answers when the test lets it. */
let stored: unknown[] = [];
let team: string[] = [];
let holdAlbum: Promise<void> | null = null;
let holdTeam: Promise<void> | null = null;
let holdSave: Promise<void> | null = null;
let failAlbum = false;
let failSave = false;
/** The body of a 400: what the server says when it does not take a list. */
let refusal: Record<string, unknown> | null = null;
let saved: unknown[] = [];
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };

let root: Root | null = null;
let el: HTMLDivElement | null = null;
let qc: QueryClient;
let setOpen: (o: boolean) => void = () => {};

/** The album page in small: it fills the dialog from its own query and mounts it on Share, as AlbumPage does. */
function Page() {
  const album = useAlbum("al1");
  const [open, set] = useState(false);
  setOpen = set;
  return album.data && open
    ? <AlbumMembersDialog albumId="al1" ownerId="u_me" members={album.data.members} onClose={() => set(false)} />
    : null;
}

beforeEach(() => {
  stored = [person("bea"), person("can")];
  team = ["u_me", "bea", "can", "dee"];
  holdAlbum = null; holdTeam = null; holdSave = null; failAlbum = false; failSave = false; refusal = null; saved = [];
  vi.mocked(toast.error).mockReset();
  // The app's own staleTime: opening the dialog must ask again although the page's copy counts as fresh.
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 5 * 60_000 } } });
  h.get.mockReset(); h.put.mockReset();
  h.put.mockImplementation(async () => { await holdSave; if (refusal) throw new ApiError(String(refusal.error), 400, { ok: false, ...refusal }); if (failSave) throw new Error("offline"); return { ok: true, members: saved }; });
  h.get.mockImplementation(async (path: string) => {
    if (path.startsWith("/api/team")) { const now = team.map(colleague); await holdTeam; return { ok: true, members: now }; }
    const now = stored; const fail = failAlbum;
    await holdAlbum;
    if (fail) throw new Error("offline");
    return {
      ok: true, access: "owner", members: now, home_folder: { id: "fo", state: "ok", can_upload: true, reason: null },
      album: { id: "al1", created_by: "u_me", title: "Summer", description: null, cover_file_id: null, home_folder_id: "fo", kind: "album", sort_mode: "taken_desc", created_at: 1, updated_at: 1 },
    };
  });
});
afterEach(() => { if (root) act(() => root!.unmount()); el?.remove(); document.body.innerHTML = ""; root = null; el = null; });

const flush = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });
async function mount() {
  el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
  await act(async () => { root!.render(<QueryClientProvider client={qc}><Page /></QueryClientProvider>); });
  await flush();
}
const openDialog = async () => { await act(async () => { setOpen(true); }); await flush(); };
const closeDialog = async () => { await act(async () => { setOpen(false); }); await flush(); };
const q = <T extends Element>(s: string) => document.body.querySelector<T>(s);
const box = (id: string) => q<HTMLInputElement>(`input[data-user="${id}"]`)!;
const roleOf = (id: string) => box(id).closest("li")!.querySelector("select")?.value;
const click = async (e: Element | null) => { await act(async () => { (e as HTMLElement).click(); }); await flush(); };
const setRole = async (id: string, role: Role) => {
  const select = box(id).closest("li")!.querySelector("select")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, role);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
};
const saveButton = () => q<HTMLButtonElement>("[data-album-members-save]")!;
const theSwitch = () => q<HTMLButtonElement>("[data-album-everyone-switch]")!;
const save = () => click(saveButton());
/** The page reads the album again, as after any album write. */
const refetch = async () => {
  await act(async () => { await qc.refetchQueries({ queryKey: albumQueryKey("ws_1", "al1") }); });
  await flush();
};
const puts = () => h.put.mock.calls.map((c) => c[1]) as { workspace_id: string; members: unknown[]; base?: unknown[] }[];
const FULL = "This album is shared with as many people as it can be (100). Remove someone to add another.";
const GONE = "Someone on this list is no longer in this workspace. We took them off. Try again.";
const toasts = () => vi.mocked(toast.error).mock.calls.map((c) => String(c[0]));
const reads = () => h.get.mock.calls.filter((c) => String(c[0]).startsWith("/api/albums/al1?")).length;

describe("AlbumMembersDialog", () => {
  it("sends the list it started from with a save, so the server knows what was changed here", async () => {
    stored = [{ ...person("bea", "editor"), album_id: "al1", added_by: "u_me", added_at: 5 }, everyone("contributor")];
    await mount();
    await openDialog();
    await click(box("can"));
    await save();
    expect(h.put.mock.calls[0][0]).toBe("/api/albums/al1/members");
    expect(puts()).toEqual([{
      workspace_id: "ws_1",
      members: [everyone("contributor"), person("bea", "editor"), person("can")],
      base: [person("bea", "editor"), everyone("contributor")],
    }]);
  });

  it("asks for the list again when it opens and shows it: somebody removed elsewhere is not ticked and not sent", async () => {
    await mount();
    expect(reads()).toBe(1);
    stored = [person("can", "editor")]; // another window removed Bea and changed Can's role
    await openDialog();
    expect(reads()).toBe(2);
    expect(box("bea").checked).toBe(false);
    expect(roleOf("can")).toBe("editor");
    await click(box("dee"));
    await save();
    expect(puts()[0].members).toEqual([person("can", "editor"), person("dee")]);
    expect(puts()[0].base).toEqual([person("can", "editor")]);
  });

  it("a newer list that arrives after a change takes no tick away, and the save names the list that was on screen", async () => {
    await mount();
    const late = gate();
    holdAlbum = late.p;
    stored = [person("can", "editor"), person("dee")];
    await openDialog();
    await click(box("bea")); // unticked before the answer is in
    await setRole("can", "contributor");
    late.open();
    await flush();
    await refetch();
    expect(box("bea").checked).toBe(false);
    expect(box("dee").checked).toBe(false);
    expect(roleOf("can")).toBe("contributor");
    await save();
    expect(puts()[0].members).toEqual([person("can", "contributor")]);
    expect(puts()[0].base).toEqual([person("bea"), person("can")]);
  });

  it("opens with the saved list at once, before the album has been read again", async () => {
    await mount();
    await openDialog();
    await click(box("bea"));
    saved = [person("can"), person("dee", "editor")]; // the merged list the server stored
    holdAlbum = new Promise(() => {});
    await save();
    expect(q("[data-album-members-dialog]")).toBeNull();
    await openDialog();
    expect(box("bea").checked).toBe(false);
    expect(box("can").checked).toBe(true);
    expect(roleOf("dee")).toBe("editor");
  });

  it("starts over at the next opening, from the newest list", async () => {
    await mount();
    await openDialog();
    await click(box("bea"));
    await closeDialog();
    stored = [person("bea", "contributor")];
    await openDialog();
    expect(roleOf("bea")).toBe("contributor");
    expect(box("can").checked).toBe(false);
  });

  it("works from the list it has when asking again fails, and a second try of a failed save sends the same", async () => {
    await mount();
    failAlbum = true;
    await openDialog();
    expect(qc.getQueryState(albumQueryKey("ws_1", "al1"))?.status).toBe("success");
    await click(box("dee"));
    failSave = true;
    const before = h.get.mock.calls.length;
    await save();
    expect(toasts()).toEqual(["Something went wrong"]);
    expect(h.get.mock.calls.length).toBe(before); // the same save can go out again as it is
    expect(box("dee").checked).toBe(true);
    failSave = false;
    await save();
    expect(puts()[0]).toMatchObject({ members: [person("bea"), person("can"), person("dee")], base: [person("bea"), person("can")] });
    expect(puts()[1]).toEqual(puts()[0]);
  });

  it("takes no change while a save is running, so no tick is lost when the dialog closes, and takes them again when it failed", async () => {
    await mount();
    await openDialog();
    await click(box("bea"));
    const answer = gate();
    holdSave = answer.p;
    await save();
    await click(box("dee"));
    await setRole("can", "editor");
    await click(q("[data-album-everyone-switch]"));
    expect(box("dee").checked).toBe(false);
    expect(roleOf("can")).toBe("viewer");
    expect(q("[data-album-everyone-switch]")!.getAttribute("aria-checked")).toBe("false");
    failSave = true;
    answer.open();
    await flush();
    await click(box("dee"));
    await setRole("can", "editor");
    failSave = false;
    await save();
    expect(puts().map((p) => p.members)).toEqual([[person("can")], [person("can", "editor"), person("dee")]]);
    expect(q("[data-album-members-dialog]")).toBeNull();
  });

  it("with 100 people the switch for everyone is off limits, instead of dropping one of them", async () => {
    const ids = Array.from({ length: 100 }, (_, i) => `p${i}`);
    stored = ids.map((id) => person(id));
    team = ["u_me", ...ids];
    await mount();
    await openDialog();
    const everyoneSwitch = q<HTMLButtonElement>("[data-album-everyone-switch]")!;
    await click(everyoneSwitch);
    expect(everyoneSwitch.getAttribute("aria-checked")).toBe("false");
    expect(everyoneSwitch.disabled).toBe(true);
    // A switch that does nothing says why, on screen and to a screen reader.
    expect(document.getElementById(everyoneSwitch.getAttribute("aria-describedby") ?? "")?.textContent).toBe(FULL);
    await click(box("p99")); // one place is free again
    expect(everyoneSwitch.disabled).toBe(false);
    expect(q("[data-album-members-full]")).toBeNull();
    expect(everyoneSwitch.hasAttribute("aria-describedby")).toBe(false);
    await click(everyoneSwitch);
    await save();
    expect(puts()[0].members).toEqual([everyone(), ...stored.slice(0, 99)]);
  }, 20_000);

  it("takes off nobody but the people unticked here, also when it does not know their names", async () => {
    // The page read the names a moment ago, before Eve joined and was added in another window.
    qc.setQueryData(rosterQueryKey("ws_1"), team.map(colleague));
    await mount();
    team = [...team.filter((id) => id !== "can"), "eve"]; // Can has left the workspace meanwhile
    stored = [person("bea"), person("can"), person("eve")];
    const late = gate();
    holdTeam = late.p;
    await openDialog();
    await save();
    expect(puts()[0].members).toEqual([person("bea"), person("can"), person("eve")]);

    await openDialog();
    late.open();
    await flush();
    expect(box("eve").checked).toBe(true);
    await save();
    // Who has left is the server's to know: it drops that row, and it alone.
    expect(puts()[1].members).toEqual([person("bea"), person("can"), person("eve")]);
    expect(puts()[1].base).toEqual([person("bea"), person("can"), person("eve")]);
  });

  it("somebody who has left the workspace takes no place on a full list", async () => {
    const ids = Array.from({ length: 100 }, (_, i) => `p${i}`);
    stored = ids.map((id) => person(id));
    team = ["u_me", ...ids.slice(1), "dee"];
    await mount();
    await openDialog();
    expect(q("[data-album-members-full]")).toBeNull();
    await click(box("dee"));
    await save();
    expect(puts()[0].members).toEqual([...stored, person("dee")]);
    expect(puts()[0].base).toEqual(stored);
  }, 20_000);
});

describe("AlbumMembersDialog after the server refused the list", () => {
  it("a list another window filled up: says so, shows the list as it is now and keeps the tick, so the next try can work", async () => {
    const ids = Array.from({ length: 101 }, (_, i) => `p${i}`);
    team = ["u_me", ...ids];
    stored = ids.slice(0, 99).map((id) => person(id));
    await mount();
    await openDialog();
    await click(box("p100"));
    stored = [...stored.slice(1), person("p0", "editor"), person("p99")]; // another window changed a role and took the last place
    refusal = { error: "At most 100 members", code: "too_many_members" };
    await save();
    expect(toasts()).toEqual([FULL]);
    expect(box("p99").checked).toBe(true);
    expect(box("p100").checked).toBe(true);
    expect(roleOf("p0")).toBe("editor");
    expect(q("[data-album-members-full]")!.textContent).toBe(FULL);

    refusal = null;
    await click(box("p1")); // makes room
    await save();
    expect(puts()[1].base).toEqual(stored);
    expect(puts()[1].members).toEqual([...stored.filter((m) => (m as { principal_id: string }).principal_id !== "p1"), person("p100")]);
    expect(q("[data-album-members-dialog]")).toBeNull();
  }, 20_000);

  it("somebody ticked here has left: says so, takes them off, and the next try works", async () => {
    await mount();
    await openDialog();
    await click(box("dee"));
    await click(box("can"));
    team = ["u_me", "bea", "can", "eve"]; // Dee has left, Eve is new
    refusal = { error: "Not a member of this workspace", code: "not_in_workspace", user_ids: ["dee"] };
    await save();
    expect(toasts()).toEqual([GONE]);
    expect(box("dee")).toBeNull();
    expect(box("eve").checked).toBe(false);
    refusal = null;
    await save();
    expect(puts()[1]).toEqual({ workspace_id: "ws_1", members: [person("bea")], base: [person("bea"), person("can")] });
  });

  it("a server that still refuses for the row of somebody who left gets the list without them", async () => {
    team = ["u_me", "bea", "dee"]; // Can left, their row stayed
    await mount();
    await openDialog();
    await click(box("dee"));
    refusal = { error: "Not a member of this workspace", user_ids: ["can"] };
    await save();
    expect(toasts()).toEqual([GONE]);
    refusal = null;
    await save();
    expect(puts()[1]).toEqual({ workspace_id: "ws_1", members: [person("bea"), person("dee")], base: [person("bea"), person("can")] });
  });

  it("keeps what is changed while the list is read again, and what was changed before, on top of the new list", async () => {
    team.push("eve");
    stored = [person("bea"), person("can"), person("eve"), everyone("viewer")];
    await mount();
    await openDialog();
    await setRole("can", "editor");
    await setRole("eve", "editor");
    await click(theSwitch());
    const late = gate();
    holdAlbum = late.p;
    stored = [person("can"), everyone("contributor"), person("dee", "editor")]; // another window took Bea and Eve off
    refusal = { error: "At most 100 members", code: "too_many_members" };
    await save();
    refusal = null;
    await click(box("bea")); // taken off here as well, before the answer is in
    await click(box("bea")); // and thought better of
    late.open();
    await flush();
    expect(theSwitch().getAttribute("aria-checked")).toBe("false");
    expect(roleOf("can")).toBe("editor");
    expect(roleOf("dee")).toBe("editor");
    expect(box("bea").checked).toBe(false); // untouched here in the end, so the other window's word counts
    expect(box("eve").checked).toBe(false); // a new role does not bring back who was taken off
    await save();
    expect(puts()[1]).toEqual({ workspace_id: "ws_1", members: [person("can", "editor"), person("dee", "editor")], base: stored });
  });

  it("works on with what it has when the list cannot be read again", async () => {
    await mount();
    await openDialog();
    await click(box("dee"));
    failAlbum = true;
    refusal = { error: "Not a member of this workspace", code: "not_in_workspace", user_ids: ["dee"] };
    await save();
    refusal = null;
    await click(box("can"));
    await save();
    expect(puts()[1]).toMatchObject({ members: [person("bea")], base: [person("bea"), person("can")] });
  });

  it("an answer that comes after the dialog was closed changes nothing at the next opening, nor at the one after", async () => {
    await mount();
    await openDialog();
    await click(box("dee"));
    const late = gate();
    holdAlbum = late.p;
    refusal = { error: "At most 100 members", code: "too_many_members" };
    await save();
    await closeDialog();
    holdAlbum = null;
    stored = [person("bea"), person("dee", "editor")]; // another window took Can off and added Dee
    await openDialog();
    await click(box("bea"));
    const ticks = () => ["bea", "can", "dee"].map((id) => box(id).checked);
    expect(ticks()).toEqual([false, false, true]);
    late.open(); // the list from before that
    await flush();
    expect(ticks()).toEqual([false, false, true]);

    await closeDialog();
    holdAlbum = new Promise(() => {});
    await openDialog();
    expect(ticks()).toEqual([true, false, true]);
  });
});

describe("AlbumMembersDialog while a save runs", () => {
  it("every control is off and says so, the focus stays on Save, and pressing it again sends nothing", async () => {
    stored = [person("bea"), everyone("contributor")];
    await mount();
    await openDialog();
    await click(box("dee"));
    saveButton().focus();
    const answer = gate();
    holdSave = answer.p;
    failSave = true;
    await save();
    const controls = () => [...document.body.querySelectorAll<HTMLInputElement>("[data-album-members-dialog] :is(input, select, button)")].filter((c) => c !== (saveButton() as Element));
    expect(controls().length).toBeGreaterThan(5);
    expect(controls().filter((c) => !c.disabled).map((c) => c.outerHTML)).toEqual([]);
    // Not `disabled`: a button that is switched off that way loses the focus it has, and Escape and Tab with it.
    expect(saveButton().disabled).toBe(false);
    expect(saveButton().getAttribute("aria-disabled")).toBe("true");
    expect(saveButton().getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(saveButton());
    await save();
    expect(puts()).toHaveLength(1);

    answer.open();
    await flush();
    expect(controls().filter((c) => c.disabled).map((c) => c.outerHTML)).toEqual([]);
    expect(saveButton().hasAttribute("aria-disabled")).toBe(false);
    expect(saveButton().hasAttribute("aria-busy")).toBe(false);
    expect(document.activeElement).toBe(saveButton());
    failSave = false;
    await save();
    expect(puts()).toHaveLength(2);
    expect(q("[data-album-members-dialog]")).toBeNull();
  });
});
