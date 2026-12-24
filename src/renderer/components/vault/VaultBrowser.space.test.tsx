import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { toast } from "sonner";
import { MAX_DROPPED_FILES } from "@/lib/dropped-entries";
import { VaultBrowser } from "./VaultBrowser";
import { VaultMembers } from "./VaultMembers";
import { useVault, type E2eeEngine, type EncryptedEntry } from "@/lib/vault/store";
import { setActiveGlobalWorkspaceId } from "@/lib/vault/active-workspace";

/**
 * Which Space and folder the Vault page shows, and where it uploads to, when
 * the person switches the storage workspace, leaves the page and comes back,
 * or opens something else before the last answer is in. The real store runs
 * here, on an engine that keeps its own open Space as the real one does.
 */
const storage = vi.hoisted(() => ({ active: "gw-1" }));
vi.mock("@/lib/workspace-context", () => ({ useWorkspace: () => ({ active: { id: storage.active, name: "Main" } }) }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { id: "user_1", email: "me@dosya.dev" } }) }));
vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-client")>();
  return { ...actual, apiBase: () => "http://api.test" };
});

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// jsdom has no matchMedia; the Space menu reads the window width with it.
if (!window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

const FILES: Record<string, EncryptedEntry[]> = {
  "A:": [{ id: "holiday", name: "Holiday", kind: "folder" }, { id: "a1", name: "root-of-A.txt", kind: "file" }],
  "A:holiday": [{ id: "a2", name: "beach.txt", kind: "file" }],
  "E:": [{ id: "one", name: "One", kind: "folder" }, { id: "two", name: "Two", kind: "folder" }],
  "E:one": [],
  "E:two": [],
};

let open: string | null;
let uploads: string[];
let refuse: Set<string>;
/** Calls that wait, and those now waiting: `list A:`, `members A`, `open T`, `upload 1.pdf`. */
let hold: Set<string>;
let waiting: Map<string, { answer: () => void; fail: () => void }>;

async function step(what: string) {
  if (hold.delete(what)) {
    await new Promise<void>((resolve, reject) => waiting.set(what, { answer: resolve, fail: () => reject(new Error(`${what} failed`)) }));
  }
  if (refuse.has(what)) throw new Error(`${what} refused`);
}

function engine(): E2eeEngine {
  return {
    hasIdentity: async () => true,
    setup: async () => ({ recoveryKeyHex: "" }),
    unlock: async () => {},
    unlockWithRecoveryKey: async () => {},
    destroyIdentity: async () => {},
    lock: () => { open = null; },
    createWorkspace: async (id) => { open = id; },
    readWorkspaceName: async () => null,
    readWorkspaceNameById: async () => null,
    renameWorkspace: async () => {},
    setWorkspaceScope: () => step("attach"),
    openWorkspace: async (id) => {
      await step(`open ${id}`);
      open = id;
    },
    listFolder: async (folderId) => {
      const key = `${open}:${folderId}`;
      await step(`list ${key}`);
      return FILES[key] ?? [{ id: "x", name: `root-of-${key.split(":")[0]}.txt`, kind: "file" }];
    },
    uploadFile: async (folderId, name, _bytes, spaceId = open ?? undefined) => {
      uploads.push(`${name} -> ${spaceId}:${folderId}`);
      await step(`upload ${name}`);
    },
    downloadFileToSink: async () => {},
    listMembers: async () => {
      const space = open;
      await step(`members ${space}`);
      return [{ userId: "u", email: `member-of-${space}@example.com`, ed25519Pub: "k", x25519Pub: "x" }];
    },
    inviteMember: async () => {},
    revokeMember: async () => {},
    listMyWorkspaces: async () => [],
  };
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });
const render = () => act(async () => { root!.render(<VaultBrowser renderMembers={(p) => <VaultMembers {...p} />} />); });

async function visit() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await render();
  await flush();
}
function leave() {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = null;
  host = null;
}
/** Another storage workspace becomes the active one. The page stays where it is. */
async function switchTo(gw: string) {
  storage.active = gw;
  setActiveGlobalWorkspaceId(gw);
  await render();
  await flush();
}

const q = (id: string) => document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
async function press(id: string) {
  expect(q(id), id).not.toBeNull();
  await act(async () => { q(id)!.click(); });
  await flush();
}
const openSpace = (id: string) => press(`vault-space-${id}`);
const openFolder = (id: string) => press(`vault-entry-${id}`);
const answer = async (what: string, how: "answer" | "fail" = "answer") => {
  expect([...waiting.keys()]).toContain(what);
  waiting.get(what)![how]();
  await flush();
};

/** The names on the cards, in order. */
const cards = () => [...host!.querySelectorAll('[data-testid^="vault-entry-"]')].map((c) => c.querySelector("p")!.textContent);
const path = () => [...q("vault-crumb-root")!.parentElement!.querySelectorAll("button")].map((b) => b.textContent);
const picked = (name: string) => ({ name, arrayBuffer: async () => new ArrayBuffer(1) }) as unknown as File;
async function pick(...names: string[]) {
  const input = q("vault-upload-input") as HTMLInputElement;
  Object.defineProperty(input, "files", { configurable: true, value: names.map(picked) });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await flush();
}

beforeEach(async () => {
  open = null;
  uploads = [];
  refuse = new Set();
  hold = new Set();
  waiting = new Map();
  localStorage.clear();
  storage.active = "gw-1";
  setActiveGlobalWorkspaceId("gw-1");
  useVault.getState().__setEngine(engine());
  useVault.getState().lock();
  useVault.setState({
    workspaces: [
      { id: "A", name: "Private", selfFounded: true, globalWorkspaceId: "gw-1", shared: false },
      { id: "T", name: "Team", selfFounded: false, globalWorkspaceId: "gw-1", shared: true },
      { id: "L", name: "Old", selfFounded: true, globalWorkspaceId: null, shared: false },
      { id: "E", name: "Tidy", selfFounded: true, globalWorkspaceId: "gw-1", shared: false },
    ],
    folderFailed: false,
    membersFailed: false,
    spacesFailed: false,
  });
  await useVault.getState().unlock("p");
  await visit();
});
afterEach(leave);

describe("VaultBrowser: another storage workspace", () => {
  it("shows no Space of the one before, and has nothing to upload into", async () => {
    await openSpace("A");
    expect(cards()).toEqual(["Holiday", "root-of-A.txt"]);
    await switchTo("gw-2");
    expect(q("vault-empty-space")).not.toBeNull();
    expect(cards()).toEqual([]);
    expect(q("vault-upload-input")).toBeNull();
    expect(q("vault-drop-target")).toBeNull();
  });

  it("and shows that Space again, in the folder it was in, once its own workspace is back", async () => {
    await openSpace("A");
    await openFolder("holiday");
    await switchTo("gw-2");
    await switchTo("gw-1");
    expect(path()).toEqual(["Private", "Holiday"]);
    expect(cards()).toEqual(["beach.txt"]);
    await pick("new.pdf");
    expect(uploads).toEqual(["new.pdf -> A:holiday"]);
  });

  it("never takes the path of one Space into another", async () => {
    await openSpace("A");
    await openFolder("holiday");
    await switchTo("gw-2");
    await openSpace("T");
    expect(path()).toEqual(["Team"]);
    expect(cards()).toEqual(["root-of-T.txt"]);
    await pick("new.pdf");
    expect(uploads).toEqual(["new.pdf -> T:"]);
  });

  it("keeps a Space shared with me, and one that is in no storage workspace, open in all of them", async () => {
    for (const id of ["T", "L"]) {
      await openSpace(id);
      await switchTo("gw-2");
      expect(cards()).toEqual([`root-of-${id}.txt`]);
      await pick(`for-${id}.pdf`);
      await switchTo("gw-1");
      expect(cards()).toEqual([`root-of-${id}.txt`]);
    }
    expect(uploads).toEqual(["for-T.pdf -> T:", "for-L.pdf -> L:"]);
  });
});

describe("VaultBrowser: the folder on screen", () => {
  it("is the one the path says after leaving the page inside a folder and coming back", async () => {
    await openSpace("A");
    await openFolder("holiday");
    expect(cards()).toEqual(["beach.txt"]);
    leave();
    await visit();
    expect(path()).toEqual(["Private"]);
    expect(cards()).toEqual(["Holiday", "root-of-A.txt"]);
    await pick("new.pdf");
    expect(uploads).toEqual(["new.pdf -> A:"]);
  });

  it("is that one too when the folder left behind was still loading", async () => {
    await openSpace("A");
    hold.add("list A:holiday");
    await openFolder("holiday");
    leave();
    await visit();
    await answer("list A:holiday");
    expect(path()).toEqual(["Private"]);
    expect(cards()).toEqual(["Holiday", "root-of-A.txt"]);
  });

  it("keeps its path and its files when another Space does not open", async () => {
    await openSpace("A");
    await openFolder("holiday");
    hold.add("open T");
    await openSpace("T");
    // Nothing of the one before while it opens.
    expect(q("vault-busy")).not.toBeNull();
    expect(cards()).toEqual([]);
    await answer("open T", "fail");
    expect(host!.textContent).toContain("open T failed");
    expect(path()).toEqual(["Private", "Holiday"]);
    expect(cards()).toEqual(["beach.txt"]);
    await pick("new.pdf");
    expect(uploads).toEqual(["new.pdf -> A:holiday"]);
  });

  it("is not replaced by the failure of a folder or member list asked for in another Space", async () => {
    hold.add("list A:");
    await openSpace("A");
    await openSpace("T");
    expect(cards()).toEqual(["root-of-T.txt"]);
    await answer("list A:", "fail");
    expect(host!.textContent).not.toContain("list A: failed");
    expect(cards()).toEqual(["root-of-T.txt"]);

    hold.add("members A");
    await openSpace("A");
    await openSpace("T");
    await answer("members A", "fail");
    await press("vault-members");
    expect(q("vault-members-error")).toBeNull();
    expect(q("vault-members-modal")!.textContent).toContain("member-of-T@example.com");
  });

  it("keeps showing its files when it cannot be listed again after an upload", async () => {
    await openSpace("A");
    refuse.add("list A:");
    await pick("new.pdf");
    expect(uploads).toEqual(["new.pdf -> A:"]);
    expect(host!.textContent).toContain("list A: refused");
    expect(cards()).toEqual(["Holiday", "root-of-A.txt"]);
  });
});

describe("VaultBrowser: an upload", () => {
  it("shows its card in the folder it goes into, and nowhere else", async () => {
    await openSpace("A");
    await openFolder("holiday");
    hold.add("upload new.pdf");
    await pick("new.pdf", "second.pdf");
    expect(q("vault-uploading")!.textContent).toContain("new.pdf");

    await press("vault-crumb-root");
    expect(q("vault-uploading")).toBeNull();
    expect(cards()).toEqual(["Holiday", "root-of-A.txt"]);
    await openSpace("T");
    expect(q("vault-uploading")).toBeNull();
    expect(cards()).toEqual(["root-of-T.txt"]);

    await openSpace("A");
    await openFolder("holiday");
    expect(q("vault-uploading")!.textContent).toContain("new.pdf");
    await answer("upload new.pdf");
    expect(q("vault-uploading")).toBeNull();
    expect(uploads).toEqual(["new.pdf -> A:holiday", "second.pdf -> A:holiday"]);
  });

  it("of dropped files goes into the Space they were dropped on, also when another one is opened while they are read", async () => {
    await openSpace("A");
    await openFolder("holiday");
    let read!: () => void;
    const slow = { name: "dropped.pdf", isFile: true, isDirectory: false, file: (done: (f: File) => void) => { read = () => done(picked("dropped.pdf")); } };
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: { files: [], items: [{ kind: "file", webkitGetAsEntry: () => slow }] } });
    await act(async () => { q("vault-drop-target")!.dispatchEvent(drop); });
    await openSpace("T");
    read();
    await flush();
    expect(uploads).toEqual(["dropped.pdf -> A:holiday"]);
    // And the Space on screen is left as it was: listed, and ready.
    expect(cards()).toEqual(["root-of-T.txt"]);
  });

  it("of a folder and more files than one drop takes: the files that go up are the loose ones, and the rest is counted", async () => {
    const said = vi.spyOn(toast, "error");
    await openSpace("A");
    const loose = Array.from({ length: MAX_DROPPED_FILES + 2 }, (_, i) => ({ name: `${i}.txt`, isFile: true, isDirectory: false, file: (done: (f: File) => void) => done(picked(`${i}.txt`)) }));
    const gone = { name: "gone.txt", isFile: true, isDirectory: false, file: (_done: unknown, fail: (e: Error) => void) => fail(new Error("NotReadable")) };
    const trip = { name: "Trip", isFile: false, isDirectory: true, createReader: () => { throw new Error("walked"); } };
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: { files: [], items: [trip, gone, ...loose].map((e) => ({ kind: "file", webkitGetAsEntry: () => e })) } });
    await act(async () => { q("vault-drop-target")!.dispatchEvent(drop); });
    await flush();
    expect(said.mock.calls.map(([title, more]) => [title, more?.description])).toEqual([
      ["1 file left out", "gone.txt"],
      ["Too many files in one go", "Only the first 2,000 files were queued - 2 left out."],
    ]);
    expect(uploads[0]).toBe("0.txt -> A:");
    said.mockRestore();
  });
});

describe("VaultBrowser: an upload that is still running", () => {
  const button = () => q("vault-upload") as HTMLButtonElement;
  const shows = () => ({ says: button().textContent!.trim(), disabled: button().disabled });
  const RUNNING = { says: "Uploading", disabled: true };
  const READY = { says: "Upload", disabled: false };
  const drop = async (name: string) => {
    const dropped = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(dropped, "dataTransfer", { value: { files: [picked(name)], items: [] } });
    await act(async () => { q("vault-drop-target")!.dispatchEvent(dropped); });
    await flush();
  };

  it("shows as running after leaving the page and coming back, with the files that are there already", async () => {
    await openSpace("A");
    expect(shows()).toEqual(READY);
    hold.add("upload new.pdf");
    await pick("new.pdf");
    expect(shows()).toEqual(RUNNING);
    leave();
    await visit();
    expect(cards()).toEqual(["Holiday", "root-of-A.txt"]);
    expect(q("vault-uploading")!.textContent).toContain("new.pdf");
    expect(shows()).toEqual(RUNNING);
    await answer("upload new.pdf");
    expect(uploads).toEqual(["new.pdf -> A:"]);
    expect(shows()).toEqual(READY);
  });

  it("and in every folder of its Space, wherever it goes to: nothing starts a second one", async () => {
    await openSpace("A");
    await openFolder("holiday");
    hold.add("upload new.pdf");
    await pick("new.pdf");
    leave();
    await visit();
    // At the top of the Space now, one above where the file goes.
    expect(shows()).toEqual(RUNNING);
    await drop("dropped.pdf");
    expect(uploads).toEqual(["new.pdf -> A:holiday"]);
    await openFolder("holiday");
    expect(cards()).toEqual(["beach.txt"]);
    expect(shows()).toEqual(RUNNING);
    await answer("upload new.pdf");
    expect(shows()).toEqual(READY);
    await drop("dropped.pdf");
    expect(uploads).toEqual(["new.pdf -> A:holiday", "dropped.pdf -> A:holiday"]);
  });

  it("does not stand in the way of an upload into another Space", async () => {
    await openSpace("A");
    hold.add("upload for-A.pdf");
    await pick("for-A.pdf");
    await openSpace("T");
    expect(shows()).toEqual(READY);
    await pick("for-T.pdf");
    expect(uploads).toEqual(["for-A.pdf -> A:", "for-T.pdf -> T:"]);
    await openSpace("A");
    expect(shows()).toEqual(RUNNING);
    await answer("upload for-A.pdf");
    expect(shows()).toEqual(READY);
  });

  it("nor does it end with a switch of the storage workspace", async () => {
    await openSpace("A");
    hold.add("upload new.pdf");
    await pick("new.pdf");
    await switchTo("gw-2");
    await switchTo("gw-1");
    expect(shows()).toEqual(RUNNING);
    await answer("upload new.pdf");
    expect(shows()).toEqual(READY);
  });

  it("is over when it fails, also on another page", async () => {
    await openSpace("A");
    hold.add("upload new.pdf");
    await pick("new.pdf");
    leave();
    await visit();
    await answer("upload new.pdf", "fail");
    expect(shows()).toEqual(READY);
  });

  it("is over when the Vault is locked, and the one started after that is not taken for it", async () => {
    await openSpace("A");
    hold.add("upload old.pdf");
    await pick("old.pdf");
    leave();
    useVault.getState().lock();
    await useVault.getState().unlock("p");
    await visit();
    await openSpace("A");
    expect(shows()).toEqual(READY);
    hold.add("upload new.pdf");
    await pick("new.pdf");
    await answer("upload old.pdf", "fail");
    expect(shows()).toEqual(RUNNING);
    await answer("upload new.pdf");
    expect(shows()).toEqual(READY);
  });

  it("keeps the button of an empty folder closed too, also in a folder it does not go into", async () => {
    await openSpace("E");
    await openFolder("one");
    expect((q("vault-empty-upload") as HTMLButtonElement).disabled).toBe(false);
    hold.add("upload new.pdf");
    await pick("new.pdf");
    leave();
    await visit();
    await openFolder("one");
    // Not empty: the file on its way is there.
    expect(q("vault-empty-folder")).toBeNull();
    await press("vault-crumb-root");
    await openFolder("two");
    expect((q("vault-empty-upload") as HTMLButtonElement).disabled).toBe(true);
    await answer("upload new.pdf");
    expect((q("vault-empty-upload") as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("VaultBrowser: a new Space", () => {
  async function make(name: string) {
    await press("vault-new-space");
    const input = document.querySelector<HTMLInputElement>("#vault-new-space-name")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, name);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press("vault-new-space-create");
  }

  it("opens at its own root, with its own members", async () => {
    await openSpace("A");
    await openFolder("holiday");
    await make("Plans");
    const id = useVault.getState().activeWorkspaceId!;
    expect(q("vault-new-space-modal")).toBeNull();
    expect(path()).toEqual(["Plans"]);
    expect(cards()).toEqual([`root-of-${id}.txt`]);
    await pick("new.pdf");
    expect(uploads).toEqual([`new.pdf -> ${id}:`]);
    await press("vault-members");
    expect(q("vault-members-modal")!.textContent).toContain(`member-of-${id}@example.com`);
    expect(q("vault-members-modal")!.textContent).not.toContain("member-of-A@example.com");
  });

  it("is the one on screen, and is made only once, when it could not be attached to the storage workspace", async () => {
    await openSpace("A");
    refuse.add("attach");
    await make("Plans");
    const made = useVault.getState().workspaces.filter((w) => w.name === "Plans");
    // In no storage workspace yet: the first upload attaches it.
    expect(made).toEqual([{ id: open, name: "Plans", selfFounded: true, shared: false, globalWorkspaceId: null, stub: false }]);
    expect(q("vault-new-space-modal")).toBeNull();
    expect(useVault.getState().activeWorkspaceId).toBe(open);
    expect(cards()).toEqual([`root-of-${open}.txt`]);
    await pick("new.pdf");
    expect(uploads).toEqual([`new.pdf -> ${open}:`]);
  });
});
