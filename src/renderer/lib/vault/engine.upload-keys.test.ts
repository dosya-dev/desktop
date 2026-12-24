// @vitest-environment node
// libsodium refuses the byte arrays of jsdom's TextEncoder, so this file runs without a DOM.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { decryptFileManifest, decryptFolderIndex, fromB64, generateIdentityBundle, randomBytes, toHex } from "@dosya-dev/e2ee-core";
import * as client from "@dosya-dev/e2ee-client";
import type { ApiClient, CommitBody, HeadResponse, RotateBody, Session, Workspace } from "@dosya-dev/e2ee-client";

/**
 * Which key a file is sealed with when the Vault is locked, or a member is
 * removed, while the file is on its way. Real encryption against an in-memory
 * server; only `unlock` is faked, because it needs the passphrase service.
 */
type Member = { userId: string; email: string; ed25519Pub: string; x25519Pub: string };
type Grant = { wkVersion: number; sealed: string; granterEd25519Pub: string | null };

function fakeServer() {
  const heads: { version: number; signedRoot: string; rootHash: string }[] = [];
  const folders = new Map<string, HeadResponse["folderIndexes"][number]>();
  const log: { seq: number; entryBlob: string }[] = [];
  const directory = new Map<string, Member>();
  const members = new Map<string, Member>();
  const grants = new Map<string, Grant>();
  const chunks = new Map<string, Uint8Array>();
  const holds: { method: string; answered: boolean; reached: () => void; go: Promise<void> }[] = [];
  /** The steps of a write that reached the server, in order. */
  const calls: string[] = [];

  /** The next call of `method` waits: before it does anything, or (`answered`) with its work done and only the answer missing. */
  function hold(method: string, answered = false) {
    let reached!: () => void;
    let release!: () => void;
    let lose!: () => void;
    const arrived = new Promise<void>((r) => { reached = r; });
    const go = new Promise<void>((resolve, reject) => { release = resolve; lose = () => reject(new Error("Failed to fetch")); });
    holds.push({ method, answered, reached, go });
    return { arrived, release, lose };
  }
  async function gate<T>(method: string, work: () => T): Promise<T> {
    calls.push(method);
    const at = holds.findIndex((h) => h.method === method);
    if (at < 0) return work();
    const [h] = holds.splice(at, 1);
    if (h.answered) {
      const out = work();
      h.reached();
      await h.go;
      return out;
    }
    h.reached();
    await h.go;
    return work();
  }

  const top = () => heads[heads.length - 1];
  const place = (body: { signedRoot: string; rootHash: string }) => {
    const version = (top()?.version ?? 0) + 1;
    heads.push({ version, signedRoot: body.signedRoot, rootHash: body.rootHash });
    return { version };
  };
  const byId = (userId: string) => [...directory.values()].find((m) => m.userId === userId)!;

  function apiFor(userId: string): ApiClient {
    return {
      getHead: () => gate("getHead", () => (top() ? { ...top(), folderIndexes: [...folders.values()] } : null)),
      getMembershipLog: async () => [...log],
      commit: (body: CommitBody) => gate("commit", () => {
        const current = top()?.version ?? null;
        if (body.expectedPrev !== current) return { conflict: { currentVersion: current as number } };
        for (const f of body.changedFolderIndexes ?? []) folders.set(f.folderId, f);
        for (const e of body.membershipEntries ?? []) log.push(e);
        return place(body);
      }),
      async putWorkspaceGrant(_ws: string, wkVersion: number, sealed: string, granter?: string) {
        grants.set(userId, { wkVersion, sealed, granterEd25519Pub: granter ?? null });
        members.set(userId, byId(userId));
      },
      getWorkspaceGrant: async () => grants.get(userId) ?? null,
      lookupUserPubkey: async (email: string) => directory.get(email) ?? null,
      async grantMember(_ws: string, grantee: string, wkVersion: number, sealed: string, granter: string, entry: { seq: number; entryBlob: string }) {
        grants.set(grantee, { wkVersion, sealed, granterEd25519Pub: granter });
        members.set(grantee, byId(grantee));
        log.push(entry);
      },
      listMembers: async () => [...members.values()].map((m) => ({ ...m, grant: grants.get(m.userId) ?? null })),
      rotate: (body: RotateBody) => gate("rotate", () => {
        if (body.expectedPrev !== top().version) return { conflict: { currentVersion: top().version } };
        for (const f of body.changedFolderIndexes) folders.set(f.folderId, f);
        for (const g of body.grants) grants.set(g.memberUserId, { wkVersion: g.wkVersion, sealed: g.sealed, granterEd25519Pub: g.granterEd25519Pub });
        grants.delete(body.removedUserId);
        members.delete(body.removedUserId);
        log.push(body.membershipEntry);
        return place(body);
      }),
      chunkUploadUrl: (space: string, chunk: string) => gate("chunkUploadUrl", () => `https://r2.test/${space}/${chunk}`),
      chunkDownloadUrl: async (space: string, chunk: string) => `https://r2.test/${space}/${chunk}`,
    } as unknown as ApiClient;
  }

  return {
    hold,
    calls,
    apiFor,
    register: (m: Member) => directory.set(m.email, m),
    transport: {
      putChunk: (url: string, bytes: Uint8Array) => gate("putChunk", () => { chunks.set(url, bytes); }),
      getChunk: async (url: string) => chunks.get(url)!,
    },
    version: () => top().version,
    folder: (id: string) => folders.get(id),
    folderIds: () => [...folders.keys()],
  };
}

const wired = vi.hoisted(() => {
  const kept = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => { kept.set(k, v); },
    removeItem: (k: string) => { kept.delete(k); },
    clear: () => kept.clear(),
  };
  // As much of a browser as the engine and libsodium look for when they load.
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: localStorage });
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage, crypto: globalThis.crypto } });
  return { api: null as unknown, transport: null as unknown, session: null as unknown };
});
vi.mock("@/lib/api-client", () => ({ api: {}, apiBase: () => "http://api.test" }));
vi.mock("@dosya-dev/e2ee-client", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  // Every unlock hands out a session of its own, as the real one does.
  unlock: async () => ({ ...(wired.session as object) }),
}));
vi.mock("./client", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  buildE2eeClient: () => ({ api: wired.api, transport: wired.transport }),
}));

const { defaultEngine } = await import("./engine");

const newSession = async (): Promise<Session> => ({ kek: await randomBytes(32), identity: await generateIdentityBundle() });
const memberOf = (userId: string, s: Session): Member => ({
  userId,
  email: `${userId}@example.com`,
  ed25519Pub: toHex(s.identity.ed25519.publicKey),
  x25519Pub: toHex(s.identity.x25519.publicKey),
});

const spaceId = "space-1";
let server: ReturnType<typeof fakeServer>;
let engine: ReturnType<typeof defaultEngine>;
let owner: Session;
let bob: Session;
/** What Bob keeps after he is removed: the Space as he last opened it. */
let bobSpace: Workspace;

beforeEach(async () => {
  localStorage.clear();
  server = fakeServer();
  owner = await newSession();
  bob = await newSession();
  server.register(memberOf("owner", owner));
  server.register(memberOf("bob", bob));
  Object.assign(wired, { api: server.apiFor("owner"), transport: server.transport, session: owner });
  engine = defaultEngine();
  await engine.unlock("p");
  await engine.createWorkspace(spaceId, "Work");
  await engine.inviteMember("bob@example.com");
  bobSpace = await client.openWorkspace(server.apiFor("bob"), bob, spaceId);
}, 60_000);

const reopen = () => engine.openWorkspace(spaceId, true);
/** The files one after the other into the Space, as the store sends them. */
async function upload(...names: string[]) {
  for (const name of names) await engine.uploadFile("", name, new TextEncoder().encode(name), spaceId);
}
/** What became of an upload: `done`, or why it was refused. */
const outcome = (p: Promise<void>) => p.then(() => "done", (e: Error) => e.message);
const removeBob = () => engine.revokeMember("bob", memberOf("bob", bob).ed25519Pub);
async function removeBobElsewhere() {
  const api = server.apiFor("owner");
  const other = await client.openWorkspace(api, owner, spaceId, { selfFounded: true });
  await client.revokeAccess(api, owner, other, { userId: "bob", ed25519Pub: memberOf("bob", bob).ed25519Pub });
}

/** The names and texts a member who opens the Space from scratch finds. */
async function readAsOwner(folderId = "") {
  const api = server.apiFor("owner");
  const ws = await client.openWorkspace(api, owner, spaceId, { selfFounded: true });
  const deps = { api, transport: server.transport, session: owner, ws };
  const out: string[] = [];
  for (const e of (await client.listFolder(api, owner, ws, folderId)).values()) {
    if (e.kind === "file") out.push(`${e.name}: ${new TextDecoder().decode(await client.downloadFile(deps, folderId, e.id))}`);
  }
  return out.sort();
}

/** What Bob's old key still opens, were the server to hand him everything. */
async function openedByBob(folderId = "") {
  const opened: string[] = [];
  const index = server.folder(folderId)!;
  await decryptFolderIndex(fromB64(index.ciphertext), bobSpace.wk, 1, spaceId, folderId, index.indexVersion, bobSpace.wkVersion).then(() => opened.push("listing"), () => {});
  const api = server.apiFor("owner");
  const ws = await client.openWorkspace(api, owner, spaceId, { selfFounded: true });
  const entries = await client.listFolder(api, owner, ws, folderId).catch(() => new Map<string, never>());
  for (const e of entries.values() as Iterable<{ name: string; kind: string; meta: { record: string } }>) {
    if (e.kind !== "file") continue;
    const r = JSON.parse(e.meta.record) as { manifestCiphertext: string; version: number; fileId: string };
    await decryptFileManifest(fromB64(r.manifestCiphertext), bobSpace.wk, 1, spaceId, r.fileId, r.version, folderId, bobSpace.wkVersion).then(() => opened.push(e.name), () => {});
  }
  return opened;
}

describe("locking the Vault while a file is on its way", { timeout: 60_000 }, () => {
  it("stops that file too: nothing is written after the lock, not even once the Vault is unlocked again", async () => {
    const before = server.version();
    const put = server.hold("putChunk");
    const sending = outcome(upload("1.txt"));
    await put.arrived;
    engine.lock();
    await engine.unlock("p");
    await reopen();
    put.release();
    expect(await sending).toBe("e2ee: locked");
    expect(server.version()).toBe(before);
    expect(server.folder("")).toBeUndefined();
  });

  it.each(["nothing", "chunkUploadUrl", "putChunk", "getHead"])("ends it where it is: no further step reaches the server (%s on its way)", async (step) => {
    const held = step === "nothing" ? null : server.hold(step, true);
    const sending = outcome(upload("1.txt"));
    await held?.arrived;
    engine.lock();
    server.calls.length = 0;
    held?.release();
    expect(await sending).toBe("e2ee: locked");
    expect(server.calls).toEqual([]);
  });

  it("and a new name on its way", async () => {
    const before = server.version();
    const head = server.hold("getHead", true);
    const renaming = outcome(engine.renameWorkspace("Other"));
    await head.arrived;
    engine.lock();
    server.calls.length = 0;
    head.release();
    expect(await renaming).toBe("e2ee: locked");
    expect(server.calls).toEqual([]);
    expect(server.version()).toBe(before);
  });

  it("and the Space it went to is closed for uploads until it is opened again", async () => {
    engine.lock();
    await engine.unlock("p");
    expect(await outcome(upload("1.txt"))).toBe("e2ee: no active workspace");
    await reopen();
    expect(await outcome(upload("1.txt"))).toBe("done");
    expect(await readAsOwner()).toEqual(["1.txt: 1.txt"]);
  });
});

describe("removing a member while an upload runs", { timeout: 60_000 }, () => {
  it("the file on its way and the ones after it are sealed for the members who are left", async () => {
    const put = server.hold("putChunk");
    const sending = outcome(upload("1.txt", "2.txt"));
    await put.arrived;
    await removeBob();
    put.release();
    expect(await sending).toBe("done");
    expect(await readAsOwner()).toEqual(["1.txt: 1.txt", "2.txt: 2.txt"]);
    expect(await openedByBob()).toEqual([]);
  });

  it("also when the Space was opened again in between", async () => {
    const put = server.hold("putChunk");
    const sending = outcome(upload("1.txt", "2.txt"));
    await put.arrived;
    await reopen();
    await removeBob();
    put.release();
    expect(await sending).toBe("done");
    expect(await readAsOwner()).toEqual(["1.txt: 1.txt", "2.txt: 2.txt"]);
    expect(await openedByBob()).toEqual([]);
  });

  it("also when the file was sealed just before the removal", async () => {
    const put = server.hold("putChunk");
    const sending = outcome(upload("1.txt"));
    await put.arrived;
    const head = server.hold("getHead");
    put.release();
    await head.arrived; // sealed, and about to be added to the folder
    const removal = removeBob();
    head.release();
    await removal;
    expect(await sending).toBe("done");
    expect(await readAsOwner()).toEqual(["1.txt: 1.txt"]);
    expect(await openedByBob()).toEqual([]);
  });

  it.each(["once", "twice"])("also when the server has removed the member and its answer is still on the way (asked %s)", async (often) => {
    const rotated = server.hold("rotate", true);
    const removal = removeBob();
    await rotated.arrived;
    const again = often === "twice" ? removeBob() : undefined;
    const sending = outcome(upload("1.txt"));
    // Give the upload every chance to finish before the answer is in.
    await Promise.race([sending, new Promise((r) => setTimeout(r, 1500))]);
    rotated.release();
    await Promise.all([removal, again]);
    expect(await sending).toBe("done");
    expect(await readAsOwner()).toEqual(["1.txt: 1.txt"]);
    expect(await openedByBob()).toEqual([]);
  });

  it("and also when that answer never arrives: the new key is looked up", async () => {
    const rotated = server.hold("rotate", true);
    const removal = outcome(removeBob());
    await rotated.arrived;
    const sending = outcome(upload("1.txt"));
    rotated.lose();
    expect(await removal).toBe("Failed to fetch");
    expect(await sending).toBe("done");
    expect(await readAsOwner()).toEqual(["1.txt: 1.txt"]);
    expect(await openedByBob()).toEqual([]);
  });

  it.each(["a file", "a file into an empty folder", "a new name"])("and so is every change after the member was removed on another device (%s)", async (what) => {
    await upload("0.txt");
    await removeBobElsewhere();
    const bytes = new Uint8Array([2]);
    const change: Record<string, () => Promise<void>> = {
      "a file": () => engine.uploadFile("", "1.txt", bytes, spaceId),
      "a file into an empty folder": () => engine.uploadFile("f1", "1.txt", bytes, spaceId),
      "a new name": () => engine.renameWorkspace("Renamed"),
    };
    const before = server.version();
    expect(await outcome(change[what]())).toBe("done");
    expect(server.version()).toBe(before + 1);
    for (const folderId of server.folderIds()) {
      expect([folderId, await openedByBob(folderId)]).toEqual([folderId, []]);
      if (folderId !== "root") await readAsOwner(folderId);
    }
    // And the Space goes on as before: the next member can be removed as well.
    expect(await engine.readWorkspaceName()).toBe(what === "a new name" ? "Renamed" : "Work");
    expect(await outcome(engine.inviteMember("bob@example.com"))).toBe("done");
    expect(await outcome(removeBob())).toBe("done");
  });

  it("and opening the Space again during the removal does not bring the old key back", async () => {
    const rotate = server.hold("rotate");
    const removal = removeBob();
    await rotate.arrived;
    // Everything this opening reads is from before the removal, and it is done after it.
    const log = await (wired.api as ApiClient).getMembershipLog(spaceId);
    let late!: () => void;
    vi.spyOn(wired.api as ApiClient, "getMembershipLog").mockImplementationOnce(() => new Promise((r) => { late = () => r(log); }));
    const reopened = reopen();
    await vi.waitFor(() => expect(late).toBeTypeOf("function"));
    rotate.release();
    await removal;
    late();
    await reopened;
    expect(await outcome(upload("1.txt"))).toBe("done");
    expect(await readAsOwner()).toEqual(["1.txt: 1.txt"]);
    expect(await openedByBob()).toEqual([]);
  });
});

describe("opening the Space again while an upload runs", { timeout: 60_000 }, () => {
  it("neither that upload nor a second one gets in the way of the other", async () => {
    const put = server.hold("putChunk");
    const first = outcome(upload("1.txt", "2.txt"));
    await put.arrived;
    await reopen();
    expect(await outcome(upload("3.txt", "4.txt", "5.txt"))).toBe("done");
    put.release();
    expect(await first).toBe("done");
    expect((await engine.listFolder("")).map((e) => e.name).sort()).toEqual(["1.txt", "2.txt", "3.txt", "4.txt", "5.txt"]);
    expect(await readAsOwner()).toHaveLength(5);
  });

  it("and the file on its way is not sealed again for it: the key is the same", async () => {
    const put = server.hold("putChunk");
    const sending = outcome(upload("1.txt"));
    await put.arrived;
    await reopen();
    server.calls.length = 0;
    put.release();
    expect(await sending).toBe("done");
    expect(server.calls).toEqual(["getHead", "commit"]);
  });
});

describe("the top of a Space, where the phone keeps its files in a folder of another name", { timeout: 60_000 }, () => {
  /** As the phone app writes: into the folder called `root`. */
  async function fromPhone(name: string, text = name) {
    const api = server.apiFor("owner");
    const ws = await client.openWorkspace(api, owner, spaceId, { selfFounded: true });
    await client.uploadFile({ api, transport: server.transport, session: owner, ws }, "root", name, new TextEncoder().encode(text));
    return ws;
  }
  async function readBack(e: { id: string; folderId?: string }) {
    let text = "";
    await engine.downloadFileToSink(e.folderId ?? "", e.id, async (plain) => { text += new TextDecoder().decode(plain); });
    return text;
  }

  it("shows the files of both, once each, and opens every one of them", async () => {
    await fromPhone("phone.txt");
    await upload("desktop.txt");
    const entries = await engine.listFolder("");
    expect(entries.map((e) => e.name).sort()).toEqual(["desktop.txt", "phone.txt"]);
    for (const e of entries) expect(await readBack(e)).toBe(e.name);
    expect(await readAsOwner("")).toEqual(["desktop.txt: desktop.txt"]);
  });

  it("tells two files of one name apart, also after a member was removed on another device", async () => {
    await fromPhone("same.txt", "the phone one");
    await upload("same.txt");
    await removeBobElsewhere();
    const texts: string[] = [];
    for (const e of await engine.listFolder("")) texts.push(await readBack(e));
    expect(texts.sort()).toEqual(["same.txt", "the phone one"]);
  });

  it("keeps the album's own folder hidden, and other folders to themselves", async () => {
    const ws = await fromPhone("phone.txt");
    const folder = (id: string, name: string) => ({ type: "put" as const, entry: { id, name, kind: "folder" as const, contentRef: "", meta: {}, writerId: "self", timestamp: 1 } });
    await client.commitFolderOps(server.apiFor("owner"), owner, ws, "root", [folder("album-sys", ".album"), folder("f-1", ".album")]);
    expect((await engine.listFolder("")).map((e) => e.id).filter((id) => id === "album-sys" || id === "f-1")).toEqual(["f-1"]);
    expect(await engine.listFolder("f-1")).toEqual([]);
  });
});
