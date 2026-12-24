import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setActiveGlobalWorkspaceId } from "./active-workspace";

/**
 * What happens to an upload, a download, a listing or a member list when the
 * person moves on before it is done. The store and its real engine run here;
 * only the encryption library's calls are faked, so a test can hold any of
 * them open.
 */
const lib = vi.hoisted(() => ({
  uploads: [] as string[],
  downloads: [] as string[],
  waiting: [] as { name: string; done: () => void; fail: (message: string) => void }[],
  holdLists: false,
  lists: [] as { key: string; answer: () => void; fail: () => void }[],
  holdMembers: false,
  memberLists: [] as { space: string; answer: () => void; fail: () => void }[],
  scopes: [] as [string, string][],
  refuse: new Set<string>(),
  holdOpens: new Set<string>(),
  opens: [] as { space: string; answer: () => void; fail: () => void }[],
  holdMakes: false,
  makes: [] as { answer: () => void; fail: () => void }[],
  renamed: [] as [string, string | null][],
}));

vi.mock("@dosya-dev/e2ee-client", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  unlock: async () => ({ kek: new Uint8Array(1), identity: { ed25519: { publicKey: new Uint8Array(32) } } }),
  createWorkspace: async (_a: unknown, _s: unknown, id: string) => {
    if (lib.holdMakes) await new Promise<void>((answer, reject) => lib.makes.push({ answer, fail: () => reject(new Error("e2ee: commit request failed (500)")) }));
    return { workspaceId: id };
  },
  openWorkspace: async (_a: unknown, _s: unknown, id: string) => {
    if (lib.refuse.has(id)) throw new Error("e2ee: openWorkspace: no stored key for this workspace");
    if (lib.holdOpens.has(id)) {
      await new Promise<void>((answer, reject) => lib.opens.push({ space: id, answer, fail: () => reject(new Error("e2ee: get-head request failed (500)")) }));
    }
    return { workspaceId: id };
  },
  readWorkspaceName: async () => null,
  renameWorkspace: async (_a: unknown, _s: unknown, ws: { workspaceId: string }, name: string | null) => {
    lib.renamed.push([ws.workspaceId, name]);
  },
  listMembers: async (_a: unknown, ws: { workspaceId: string }) => {
    if (lib.holdMembers) {
      await new Promise<void>((resolve, reject) => lib.memberLists.push({ space: ws.workspaceId, answer: resolve, fail: () => reject(new Error("e2ee: list-members request failed (500)")) }));
    }
    return [{ userId: "u", email: `member-of-${ws.workspaceId}@example.com`, ed25519Pub: "k", x25519Pub: "x" }];
  },
  openHeadSnapshot: async (_a: unknown, _s: unknown, ws: { workspaceId: string }) => ({
    folder: async (folderId: string) => {
      // The other half of the top of a Space: nothing in it here.
      if (folderId === "root") return new Map();
      const key = `${ws.workspaceId}:${folderId}`;
      if (lib.holdLists) {
        await new Promise<void>((resolve, reject) => lib.lists.push({ key, answer: resolve, fail: () => reject(new Error("e2ee: get-head request failed (500)")) }));
      }
      return new Map([["f", { id: "f", name: key, kind: "file" }]]);
    },
  }),
  uploadFile: async (deps: { ws: { workspaceId: string } }, folder: string, name: string) => {
    lib.uploads.push(`${name} -> ${deps.ws.workspaceId}:${folder}`);
    await new Promise<void>((resolve, reject) => lib.waiting.push({ name, done: resolve, fail: (m) => reject(new Error(m)) }));
    return { fileId: `id-${name}` };
  },
  downloadFileTo: async (deps: { ws: { workspaceId: string } }, folder: string, entryId: string) => {
    lib.downloads.push(`${entryId} <- ${deps.ws.workspaceId}:${folder}`);
  },
}));
vi.mock("./client", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  buildE2eeClient: () => ({
    api: {
      listMyWorkspaces: async () => [],
      putWorkspaceScope: async (space: string, gw: string) => {
        if (lib.refuse.has("scope")) throw new Error("e2ee: workspace-scope request failed (500)");
        lib.scopes.push([space, gw]);
      },
      getUserKeys: async () => ({}),
    },
    transport: {},
  }),
}));

const { useVault, isSending } = await import("./store");
const { toast } = await import("sonner");
const vault = () => useVault.getState();

const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const file = (name: string) => ({ name, arrayBuffer: async () => new ArrayBuffer(1) }) as unknown as File;
/** Lets every file on its way finish, and every one that starts because of it. */
const finishUploads = async () => {
  while (lib.waiting.length > 0) {
    lib.waiting.shift()!.done();
    await flush();
  }
};
const shown = () => vault().entries.map((e) => e.name);

beforeEach(async () => {
  lib.uploads.length = 0;
  lib.downloads.length = 0;
  lib.waiting.length = 0;
  lib.lists.length = 0;
  lib.memberLists.length = 0;
  lib.scopes.length = 0;
  lib.renamed.length = 0;
  lib.opens.length = 0;
  lib.makes.length = 0;
  lib.holdMakes = false;
  lib.holdOpens.clear();
  lib.refuse.clear();
  lib.holdLists = false;
  lib.holdMembers = false;
  localStorage.clear();
  setActiveGlobalWorkspaceId("gw-1");
  useVault.setState({
    workspaces: [
      { id: "A", name: "Private", selfFounded: true, globalWorkspaceId: "gw-1", shared: false },
      { id: "T", name: "Team", selfFounded: false, globalWorkspaceId: "gw-9", shared: true },
      { id: "L", name: "Old", selfFounded: true, globalWorkspaceId: null, shared: false },
    ],
    activeWorkspaceId: null,
    entries: [],
    entriesKey: null,
    members: [],
    busy: false,
    error: null,
    folderFailed: false,
    membersFailed: false,
  });
  await vault().unlock("p");
});
afterEach(() => vault().lock());

describe("an upload stays in the Space it started in", () => {
  it("when another Space is opened before the last file", async () => {
    await vault().openWorkspace("A");
    const upload = vault().uploadFiles([file("1.jpg"), file("2.jpg"), file("3.jpg")], "fold");
    await flush();
    await vault().openWorkspace("T");
    await finishUploads();
    await upload;
    expect(lib.uploads).toEqual(["1.jpg -> A:fold", "2.jpg -> A:fold", "3.jpg -> A:fold"]);
    expect(vault().error).toBeNull();
  });

  it("when a new Space is made, or another storage workspace chosen, before the last file", async () => {
    await vault().openWorkspace("A");
    const upload = vault().uploadFiles([file("1.jpg"), file("2.jpg"), file("3.jpg")]);
    await flush();
    setActiveGlobalWorkspaceId("gw-2");
    lib.waiting.shift()!.done();
    await flush();
    await vault().createWorkspace("Brand new");
    await finishUploads();
    await upload;
    expect(lib.uploads).toEqual(["1.jpg -> A:", "2.jpg -> A:", "3.jpg -> A:"]);
  });

  it("and in none when no Space was open, also when one opens while this machine still reads the file", async () => {
    let read!: () => void;
    const slow = { name: "1.pdf", arrayBuffer: () => new Promise<ArrayBuffer>((r) => { read = () => r(new ArrayBuffer(1)); }) } as unknown as File;
    const upload = vault().uploadFiles([slow]);
    await vault().openWorkspace("T");
    read();
    await flush();
    expect(lib.uploads).toEqual([]);
    await upload;
  });

  it("when that same Space is opened again", async () => {
    await vault().openWorkspace("A");
    const upload = vault().uploadFiles([file("1.jpg"), file("2.jpg")]);
    await flush();
    await vault().openWorkspace("T");
    await vault().openWorkspace("A");
    await finishUploads();
    await upload;
    expect(lib.uploads).toEqual(["1.jpg -> A:", "2.jpg -> A:"]);
    expect(vault().error).toBeNull();
    expect(shown()).toEqual(["A:"]);
  });

  it("and the repair of a Space with no storage workspace goes to that Space, in the workspace it started in", async () => {
    await vault().openWorkspace("L");
    const upload = vault().uploadFiles([file("1.pdf")]);
    await flush();
    await vault().openWorkspace("T");
    setActiveGlobalWorkspaceId("gw-2");
    lib.waiting.shift()!.fail("e2ee: chunk-upload-url request failed (412)");
    await flush();
    await finishUploads();
    await upload;
    expect(lib.scopes).toEqual([["L", "gw-1"]]);
    expect(lib.uploads).toEqual(["1.pdf -> L:", "1.pdf -> L:"]);
    expect(vault().workspaces.map((w) => [w.id, w.globalWorkspaceId])).toEqual([["A", "gw-1"], ["T", "gw-9"], ["L", "gw-1"]]);
  });

  it("and takes and counts every file that was picked, also when the picker is emptied at once", async () => {
    const said = vi.spyOn(toast, "success");
    await vault().openWorkspace("A");
    const picked = [file("1.pdf"), file("2.pdf")];
    const upload = vault().uploadFiles(picked);
    picked.length = 0;
    await flush();
    await finishUploads();
    await upload;
    expect(lib.uploads).toEqual(["1.pdf -> A:", "2.pdf -> A:"]);
    expect(said).toHaveBeenCalledWith("Uploaded", { description: "2 files" });
    said.mockRestore();
  });

  it("and ends for good when the Vault is locked, also when it is unlocked and opened again at once", async () => {
    await vault().openWorkspace("A");
    const upload = vault().uploadFiles([file("1.jpg"), file("2.jpg"), file("3.jpg")]);
    await flush();
    vault().lock();
    await vault().unlock("p");
    await vault().openWorkspace("A");
    await finishUploads();
    await upload;
    expect(lib.uploads).toEqual(["1.jpg -> A:"]);
    expect(vault().error).toBeNull();
    expect(vault().uploading).toEqual({});
  });
});

describe("an upload that a lock cut short", () => {
  it("says how many files are missing and what to do, instead of an error code", async () => {
    const failed = vi.spyOn(toast, "error");
    const stored = vi.spyOn(toast, "success");
    await vault().openWorkspace("A");
    const upload = vault().uploadFiles([file("1.jpg"), file("2.jpg"), file("3.jpg")]);
    await flush();
    lib.waiting.shift()!.done();
    await flush();
    vault().lock();
    lib.waiting.shift()!.fail("e2ee: locked");
    await upload;
    expect(failed.mock.calls.map(([title, more]) => [title, more?.description])).toEqual([
      ["Upload failed", "The Vault was locked during the upload. 2 files were not uploaded. Unlock the Vault and add them again."],
    ]);
    expect(stored).not.toHaveBeenCalled();
    expect(vault().error).toBeNull();
    failed.mockRestore();
    stored.mockRestore();
  });

  it("counts a file as uploaded when its answer comes after the lock, and is no failure when it was the last", async () => {
    const failed = vi.spyOn(toast, "error");
    const stored = vi.spyOn(toast, "success");
    await vault().openWorkspace("A");
    const two = vault().uploadFiles([file("1.jpg"), file("2.jpg")]);
    await flush();
    vault().lock();
    lib.waiting.shift()!.done();
    await two;
    expect(failed.mock.calls.map(([, more]) => more?.description)).toEqual([
      "The Vault was locked during the upload. 1 file was not uploaded. Unlock the Vault and add it again.",
    ]);

    await vault().unlock("p");
    await vault().openWorkspace("A");
    const last = vault().uploadFiles([file("3.jpg")]);
    await flush();
    vault().lock();
    lib.waiting.shift()!.done();
    await last;
    expect(failed).toHaveBeenCalledTimes(1);
    expect(stored).toHaveBeenCalledTimes(1);
    failed.mockRestore();
    stored.mockRestore();
  });
});

describe("an upload counts as running", () => {
  const running = () => ["A", "T", "L"].filter((id) => isSending(vault(), id));

  it("until the last of its files is in, whatever is opened meanwhile, and only in its own Space", async () => {
    await vault().openWorkspace("A");
    expect(running()).toEqual([]);
    const upload = vault().uploadFiles([file("1.pdf"), file("2.pdf")], "one");
    expect(running()).toEqual(["A"]);
    await flush();
    await vault().refreshFolder("two");
    expect(running()).toEqual(["A"]);
    await vault().openWorkspace("T");
    setActiveGlobalWorkspaceId("gw-2");
    lib.waiting.shift()!.done();
    await flush();
    expect(running()).toEqual(["A"]);
    const other = vault().uploadFiles([file("3.pdf")]);
    await flush();
    expect(running()).toEqual(["A", "T"]);
    await finishUploads();
    await Promise.all([upload, other]);
    expect(running()).toEqual([]);
    expect(vault().sending).toEqual({});
  });

  it("as long as one of two into the same folder is still on its way", async () => {
    await vault().openWorkspace("A");
    const first = vault().uploadFiles([file("1.pdf")], "one");
    const second = vault().uploadFiles([file("2.pdf")], "one");
    await flush();
    lib.waiting.shift()!.done();
    await first;
    expect(running()).toEqual(["A"]);
    lib.waiting.shift()!.fail("e2ee: chunk upload failed (500)");
    await second;
    expect(running()).toEqual([]);
  });

  it("not after a lock, nor does one from before it end the count of one started after it", async () => {
    await vault().openWorkspace("A");
    const old = vault().uploadFiles([file("1.pdf"), file("2.pdf")]);
    await flush();
    const oldFile = lib.waiting.shift()!;
    vault().lock();
    expect(running()).toEqual([]);
    await vault().unlock("p");
    await vault().openWorkspace("A");
    const next = vault().uploadFiles([file("3.pdf")]);
    await flush();
    oldFile.done();
    await old;
    expect(running()).toEqual(["A"]);
    await finishUploads();
    await next;
    expect(running()).toEqual([]);
  });

  it("nor once the Vault was destroyed", async () => {
    const { api } = await import("@/lib/api-client");
    const destroy = vi.spyOn(api, "delete").mockResolvedValue({ ok: true } as never);
    await vault().openWorkspace("A");
    const upload = vault().uploadFiles([file("1.pdf"), file("2.pdf")]);
    await flush();
    expect(await vault().destroyIdentity("password")).toBe(true);
    expect(running()).toEqual([]);
    await finishUploads();
    await upload;
    expect(lib.uploads).toEqual(["1.pdf -> A:"]);
    expect(vault()).toMatchObject({ status: "locked", sending: {}, uploading: {}, busy: false, error: null });
    destroy.mockRestore();
  });

  it("nor once somebody else is signed in, whose files are none of its business", async () => {
    useVault.setState({ ownerUserId: "ada" });
    await vault().openWorkspace("A");
    const upload = vault().uploadFiles([file("1.pdf"), file("2.pdf")]);
    await flush();
    vault().bindOwner("bob");
    expect(vault()).toMatchObject({ status: "locked", sending: {}, uploading: {}, workspaces: [], activeWorkspaceId: null });
    await finishUploads();
    await upload;
    expect(lib.uploads).toEqual(["1.pdf -> A:"]);
    expect(vault()).toMatchObject({ sending: {}, uploading: {}, busy: false, error: null });
  });
});

describe("a download reads from the Space it was asked for in", () => {
  const saveTo = (open: () => Promise<{ ok: boolean; id?: string }>) =>
    vault().__setSink({ open, write: async () => {}, close: async () => ({ path: "/x" }), abort: async () => {} });

  it("also when another Space opens while the save dialog is up", async () => {
    let choose!: () => void;
    saveTo(() => new Promise((r) => { choose = () => r({ ok: true, id: "s1" }); }));
    await vault().openWorkspace("A");
    const download = vault().downloadEntry("f", "a.txt", "fold");
    await flush();
    await vault().openWorkspace("T");
    choose();
    await download;
    expect(lib.downloads).toEqual(["f <- A:fold"]);
    expect(vault().error).toBeNull();
  });

  it("and reads nothing when the Vault was locked while the save dialog was up", async () => {
    let choose!: () => void;
    saveTo(() => new Promise((r) => { choose = () => r({ ok: true, id: "s1" }); }));
    await vault().openWorkspace("A");
    const download = vault().downloadEntry("f", "a.txt");
    await flush();
    vault().lock();
    await vault().unlock("p");
    await vault().openWorkspace("T");
    choose();
    await download;
    expect(lib.downloads).toEqual([]);
  });
});

describe("what is listed belongs to the Space and folder on screen", () => {
  it("a listing that arrives after another Space was opened is dropped", async () => {
    lib.holdLists = true;
    await vault().openWorkspace("A");
    const first = vault().refreshFolder("");
    await vault().openWorkspace("T");
    const second = vault().refreshFolder("");
    await flush();
    lib.lists.find((l) => l.key === "T:")!.answer();
    await flush();
    lib.lists.find((l) => l.key === "A:")!.answer();
    await Promise.all([first, second]);
    expect(shown()).toEqual(["T:"]);
    expect(vault()).toMatchObject({ busy: false, loadingFolder: false, entriesKey: "T:" });
  });

  it("a listing that arrives after another folder was opened is dropped, and so is its failure", async () => {
    lib.holdLists = true;
    await vault().openWorkspace("A");
    const slow = vault().refreshFolder("one");
    const slower = vault().refreshFolder("two");
    const last = vault().refreshFolder("three");
    await flush();
    lib.lists.find((l) => l.key === "A:three")!.answer();
    await flush();
    lib.lists.find((l) => l.key === "A:one")!.answer();
    lib.lists.find((l) => l.key === "A:two")!.fail();
    await Promise.all([slow, slower, last]);
    expect(shown()).toEqual(["A:three"]);
    expect(vault()).toMatchObject({ error: null, folderFailed: false });
  });

  it("a member list that arrives after another Space was opened is dropped, and so is its failure", async () => {
    lib.holdMembers = true;
    await vault().openWorkspace("A");
    const first = vault().refreshMembers();
    const failing = vault().refreshMembers();
    await vault().openWorkspace("T");
    const second = vault().refreshMembers();
    await flush();
    lib.memberLists[2].answer();
    await flush();
    lib.memberLists[0].answer();
    lib.memberLists[1].fail();
    await Promise.all([first, failing, second]);
    expect(vault().members.map((m) => m.email)).toEqual(["member-of-T@example.com"]);
    expect(vault()).toMatchObject({ error: null, membersFailed: false });
  });

  it.each(["answer", "fail"] as const)("and neither shows under another Space that has not asked for its own yet (%s)", async (how) => {
    lib.holdLists = true;
    lib.holdMembers = true;
    await vault().openWorkspace("A");
    const listing = vault().refreshFolder("");
    const members = vault().refreshMembers();
    await flush();
    await vault().openWorkspace("T");
    lib.lists[0][how]();
    lib.memberLists[0][how]();
    await Promise.all([listing, members]);
    expect(vault()).toMatchObject({ activeWorkspaceId: "T", entries: [], members: [], folderFailed: false, membersFailed: false, error: null });
  });

  it("nothing that was asked for before a lock comes back after it", async () => {
    lib.holdLists = true;
    lib.holdMembers = true;
    await vault().openWorkspace("A");
    const listing = vault().refreshFolder("");
    const members = vault().refreshMembers();
    await flush();
    vault().lock();
    lib.lists[0].answer();
    lib.memberLists[0].answer();
    await Promise.all([listing, members]);
    expect(vault()).toMatchObject({ entries: [], entriesKey: null, members: [], activeWorkspaceId: null, busy: false, loadingFolder: false });
  });

  it("an upload that ends while another folder or Space is on screen leaves its listing alone", async () => {
    await vault().openWorkspace("A");
    await vault().refreshFolder("one");
    const first = vault().uploadFiles([file("1.pdf")], "one");
    await flush();
    await vault().refreshFolder("two");
    await finishUploads();
    await first;
    expect(shown()).toEqual(["A:two"]);

    const second = vault().uploadFiles([file("2.pdf")], "two");
    await flush();
    await vault().openWorkspace("T");
    await vault().refreshFolder("");
    await finishUploads();
    await second;
    expect(shown()).toEqual(["T:"]);
    expect(vault().busy).toBe(false);
  });

  it("an upload that ends while the next folder is still loading does not take its place", async () => {
    await vault().openWorkspace("A");
    await vault().refreshFolder("one");
    const upload = vault().uploadFiles([file("1.pdf")], "one");
    await flush();
    lib.holdLists = true;
    const next = vault().refreshFolder("two");
    await flush();
    lib.holdLists = false;
    await finishUploads();
    await upload;
    // The next folder is still on its way, so the screen keeps waiting for it.
    expect(vault()).toMatchObject({ busy: true, loadingFolder: true });
    lib.lists.find((l) => l.key === "A:two")!.answer();
    await next;
    expect(shown()).toEqual(["A:two"]);
    expect(vault()).toMatchObject({ busy: false, loadingFolder: false });
  });

  it("an upload that begins when its Space has left the screen leaves the screen alone", async () => {
    await vault().openWorkspace("A");
    // Files dropped here are read first, and T is open by the time that is done.
    await vault().openWorkspace("T");
    await vault().refreshFolder("");
    const upload = vault().uploadFiles([file("1.pdf")], "fold", "A");
    await flush();
    expect(vault()).toMatchObject({ activeWorkspaceId: "T", busy: false });
    await finishUploads();
    await upload;
    expect(lib.uploads).toEqual(["1.pdf -> A:fold"]);
    expect(shown()).toEqual(["T:"]);
    expect(vault()).toMatchObject({ activeWorkspaceId: "T", busy: false, error: null });
  });

  it("an upload that fails while another folder is on screen says so without an error over that folder", async () => {
    await vault().openWorkspace("A");
    await vault().refreshFolder("one");
    const upload = vault().uploadFiles([file("1.pdf")], "one");
    await flush();
    await vault().refreshFolder("two");
    lib.waiting.shift()!.fail("e2ee: chunk upload failed (500)");
    await upload;
    expect(vault()).toMatchObject({ error: null, busy: false });
    expect(vault().uploading).toEqual({});
    expect(shown()).toEqual(["A:two"]);

    const here = vault().uploadFiles([file("2.pdf")], "two");
    await flush();
    lib.waiting.shift()!.fail("e2ee: chunk upload failed (500)");
    await here;
    expect(vault()).toMatchObject({ error: "e2ee: chunk upload failed (500)", busy: false });
    expect(vault().uploading).toEqual({});
  });

  it("an upload into the folder on screen still shows its files at the end", async () => {
    await vault().openWorkspace("A");
    await vault().refreshFolder("one");
    useVault.setState({ entries: [] });
    const upload = vault().uploadFiles([file("1.pdf")], "one");
    await flush();
    await finishUploads();
    await upload;
    expect(shown()).toEqual(["A:one"]);
    expect(vault().busy).toBe(false);
    expect(vault().uploading).toEqual({});
  });

  it("another Space opens without the files and members of the one before", async () => {
    await vault().openWorkspace("A");
    await vault().refreshFolder("");
    await vault().refreshMembers();
    await vault().createWorkspace("Brand new");
    expect(vault()).toMatchObject({ entries: [], entriesKey: null, members: [] });

    await vault().openWorkspace("A");
    await vault().refreshFolder("");
    await vault().openWorkspace("T");
    expect(vault()).toMatchObject({ entries: [], entriesKey: null });
  });

  it("a Space opened again while it is open keeps its files on screen", async () => {
    await vault().openWorkspace("A");
    await vault().refreshFolder("");
    await vault().openWorkspace("A");
    expect(shown()).toEqual(["A:"]);
  });

  it("a Space that does not open leaves the files of the open one as they were", async () => {
    await vault().openWorkspace("A");
    await vault().refreshFolder("one");
    lib.refuse.add("T");
    await vault().openWorkspace("T");
    expect(shown()).toEqual(["A:one"]);
    expect(vault()).toMatchObject({ activeWorkspaceId: "A", entriesKey: "A:one", openingSpace: false, busy: false });
    expect(vault().error).not.toBeNull();
  });
});

describe("the progress card of an upload", () => {
  it("belongs to the folder the files go into, for each of two uploads at once", async () => {
    await vault().openWorkspace("A");
    const first = vault().uploadFiles([file("1.pdf"), file("2.pdf")], "one");
    await flush();
    await vault().openWorkspace("T");
    const second = vault().uploadFiles([file("3.pdf")]);
    await flush();
    expect(vault().uploading).toEqual({
      "A:one": { name: "1.pdf", index: 1, total: 2 },
      "T:": { name: "3.pdf", index: 1, total: 1 },
    });
    lib.waiting.shift()!.done();
    await flush();
    expect(vault().uploading["A:one"]).toEqual({ name: "2.pdf", index: 2, total: 2 });
    lib.waiting.shift()!.done();
    await second;
    expect(vault().uploading).toEqual({ "A:one": { name: "2.pdf", index: 2, total: 2 } });
    await finishUploads();
    await first;
    expect(vault().uploading).toEqual({});
    expect(lib.uploads).toEqual(["1.pdf -> A:one", "3.pdf -> T:", "2.pdf -> A:one"]);
  });
});

describe("the Space on screen is the last one asked for", () => {
  it("also when one asked for before it opens later", async () => {
    lib.holdOpens.add("A");
    const slow = vault().openWorkspace("A");
    await vault().openWorkspace("T");
    await flush();
    lib.opens[0].answer();
    await slow;
    await vault().refreshFolder("");
    expect(vault().activeWorkspaceId).toBe("T");
    expect(shown()).toEqual(["T:"]);
    const upload = vault().uploadFiles([file("1.pdf")]);
    await flush();
    await finishUploads();
    await upload;
    expect(lib.uploads).toEqual(["1.pdf -> T:"]);
  });

  it("and the failure of one asked for before it says nothing", async () => {
    lib.holdOpens.add("A");
    const slow = vault().openWorkspace("A");
    await vault().openWorkspace("T");
    await flush();
    lib.opens[0].fail();
    await slow;
    expect(vault()).toMatchObject({ activeWorkspaceId: "T", error: null, busy: false });
  });

  it("and one that is still opening when the Vault is locked stays closed", async () => {
    lib.holdOpens.add("A");
    const opening = vault().openWorkspace("A");
    await flush();
    vault().lock();
    lib.opens[0].answer();
    await opening;
    expect(vault()).toMatchObject({ status: "locked", activeWorkspaceId: null, busy: false, openingSpace: false, error: null });
    await vault().unlock("p");
    await vault().refreshFolder("");
    expect(vault().entries).toEqual([]);
    expect(vault().error).toBe("e2ee: no active workspace");
  });
});

describe("a new Space that is not ready yet", () => {
  /** Asks for one that is still being made when the person opens another Space, which is still being listed. */
  async function makeThenOpen() {
    lib.holdMakes = true;
    const making = vault().createWorkspace("Plans");
    await flush();
    await vault().openWorkspace("T");
    lib.holdLists = true;
    const listing = vault().refreshFolder("");
    await flush();
    return { making, listing };
  }

  it("joins the list once it is, and the Space opened meanwhile stays on screen", async () => {
    const { making, listing } = await makeThenOpen();
    lib.makes[0].answer();
    await making;
    expect(vault().workspaces.map((w) => [w.name, w.globalWorkspaceId])).toContainEqual(["Plans", "gw-1"]);
    // Its files are still on their way, so the screen keeps waiting for them.
    expect(vault()).toMatchObject({ activeWorkspaceId: "T", busy: true, loadingFolder: true });
    lib.lists[0].answer();
    await listing;
    expect(shown()).toEqual(["T:"]);
    const upload = vault().uploadFiles([file("1.pdf")]);
    await flush();
    lib.holdLists = false;
    await finishUploads();
    await upload;
    expect(lib.uploads).toEqual(["1.pdf -> T:"]);
    expect(shown()).toEqual(["T:"]);
  });

  it("says so when it cannot be made, and leaves the Space opened meanwhile alone", async () => {
    const { making, listing } = await makeThenOpen();
    lib.makes[0].fail();
    await making;
    expect(vault()).toMatchObject({ activeWorkspaceId: "T", busy: true, loadingFolder: true, error: "e2ee: commit request failed (500)" });
    lib.lists[0].answer();
    await listing;
    expect(shown()).toEqual(["T:"]);
    expect(vault().workspaces.map((w) => w.name)).not.toContain("Plans");
  });

  it.each(["answer", "fail"] as const)("opens nothing and says nothing once the Vault is locked (%s)", async (how) => {
    lib.holdMakes = true;
    const making = vault().createWorkspace("Plans");
    await flush();
    vault().lock();
    lib.makes[0][how]();
    await making;
    expect(vault()).toMatchObject({ status: "locked", activeWorkspaceId: null, busy: false, openingSpace: false, error: null });
    expect(vault().workspaces.some((w) => w.name === "Plans")).toBe(how === "answer");
    // Nor is its key kept: no Space is open after the next unlock.
    await vault().unlock("p");
    await expect(vault().engine.listFolder("")).rejects.toThrow("e2ee: no active workspace");
  });
});

describe("a new Space that could not be attached to the storage workspace", () => {
  it("is kept and open, in no storage workspace, until an upload attaches it", async () => {
    lib.refuse.add("scope");
    await vault().createWorkspace("Plans");
    const made = vault().workspaces.find((w) => w.name === "Plans")!;
    expect(made).toMatchObject({ selfFounded: true, shared: false, globalWorkspaceId: null, stub: false });
    expect(vault()).toMatchObject({ activeWorkspaceId: made.id, busy: false });
    expect(vault().error).not.toBeNull();
    lib.refuse.clear();
    const upload = vault().uploadFiles([file("1.pdf")]);
    await flush();
    lib.waiting.shift()!.fail("e2ee: chunk-upload-url request failed (412)");
    await flush();
    await finishUploads();
    await upload;
    expect(lib.scopes).toEqual([[made.id, "gw-1"]]);
    expect(vault().workspaces.find((w) => w.id === made.id)!.globalWorkspaceId).toBe("gw-1");
  });
});

describe("renaming a Space that does not open", () => {
  it("leaves the name of the Space that is open alone", async () => {
    await vault().openWorkspace("A");
    await flush();
    lib.renamed.length = 0;
    lib.refuse.add("T");
    await vault().renameWorkspace("T", "New name");
    expect(lib.renamed).toEqual([]);
    expect(vault().workspaces.find((w) => w.id === "T")!.name).toBe("Team");
    expect(vault().error).not.toBeNull();
    expect(vault().busy).toBe(false);
  });
});

describe("a file that cannot be uploaded", () => {
  it("does not keep back the ones after it, and is named", async () => {
    const failed = vi.spyOn(toast, "error");
    const stored = vi.spyOn(toast, "success");
    await vault().openWorkspace("A");
    const gone = { name: "gone.pdf", arrayBuffer: async () => { throw new Error("NotReadable"); } } as unknown as File;
    const upload = vault().uploadFiles([file("1.pdf"), gone, file("2.pdf"), file("3.pdf")]);
    await flush();
    lib.waiting.shift()!.done();
    await flush();
    lib.waiting.shift()!.fail("e2ee: chunk upload failed (500)");
    await flush();
    await finishUploads();
    await upload;
    expect(lib.uploads).toEqual(["1.pdf -> A:", "2.pdf -> A:", "3.pdf -> A:"]);
    expect(stored.mock.calls.map(([, more]) => more?.description)).toEqual(["2 files"]);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(failed.mock.calls[0][0]).toBe("2 files could not be uploaded");
    expect(failed.mock.calls[0][1]?.description).toContain("gone.pdf, 2.pdf");
    // What did arrive is on screen, and so is the failure.
    expect(shown()).toEqual(["A:"]);
    expect(vault().error).not.toBeNull();
    expect(vault().busy).toBe(false);
    expect(vault().sending).toEqual({});
    failed.mockRestore(); stored.mockRestore();
  });
});
