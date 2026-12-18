import { test } from "node:test";
import assert from "node:assert/strict";
import { win32 } from "node:path";

const { join } = win32;
import { DriveProvider, conflictName, isScratchName, TRANSFER_CHUNK, type CfRequest, type CloudFiles, type PlaceholderInfo } from "./provider.ts";
import { encodeIdentity } from "./model.ts";
import type { DriveApi } from "./api.ts";

const ROOT = "C:\\Users\\a\\dosya";

function req(over: Partial<CfRequest> = {}): CfRequest {
  return { connectionKey: "1", transferKey: "2", requestKey: "3", path: ROOT, identity: "", offset: 0, length: 0, fileSize: 0, isDirectory: false, ...over };
}

function fakeCf(infos: Record<string, PlaceholderInfo> = {}) {
  const calls: Array<[string, ...unknown[]]> = [];
  const cf: CloudFiles = {
    syncRootId: (a) => `dosya!S!${a}`,
    register: async () => {},
    unregister: async () => {},
    connect: () => "1",
    disconnect: () => { calls.push(["disconnect"]); },
    transferPlaceholders: (_r, entries, ok) => { calls.push(["transferPlaceholders", entries.map((e) => e.name), ok]); return 0; },
    transferData: (_r, offset, data, ok) => { calls.push(["transferData", offset, data ? data.length : null, ok]); return 0; },
    ackDelete: (_r, ok) => { calls.push(["ackDelete", ok]); return 0; },
    ackRename: (_r, ok) => { calls.push(["ackRename", ok]); return 0; },
    createPlaceholders: (dir, entries) => { calls.push(["createPlaceholders", dir, entries.map((e) => e.name)]); return entries.map(() => 0); },
    convertToPlaceholder: (p, identity, inSync) => { calls.push(["convert", p, JSON.parse(identity), inSync]); return 0; },
    updatePlaceholder: (p, o) => { calls.push(["update", p, o]); return 0; },
    setInSync: () => 0,
    placeholderInfo: (p) => infos[p] ?? null,
    hydrate: async (p) => { calls.push(["hydrate", p]); return 0; },
    dehydrate: async (p) => { calls.push(["dehydrate", p]); return 0; },
    setPinState: () => 0,
  };
  return { cf, calls };
}

function fakeApi(over: Partial<DriveApi> = {}) {
  const calls: Array<[string, ...unknown[]]> = [];
  const rec = (name: string) => async (...a: unknown[]) => { calls.push([name, ...a]); };
  const api: DriveApi = {
    listWorkspaces: async () => [{ id: "ws", name: "Team" }, { id: "vault", name: "Vault", e2ee_mode: 2 }],
    listChildren: async () => ({ folders: [{ id: "d1", name: "Docs" }], files: [{ id: "f1", name: "a.txt", size_bytes: 3, current_version: 1, updated_at: 1 }] }),
    downloadUrl: async (f, v) => { calls.push(["downloadUrl", f, v]); return { url: `https://r2/${f}`, size: 0 }; },
    trashFile: rec("trashFile") as DriveApi["trashFile"],
    trashFolder: rec("trashFolder") as DriveApi["trashFolder"],
    renameFile: rec("renameFile") as DriveApi["renameFile"],
    renameFolder: rec("renameFolder") as DriveApi["renameFolder"],
    moveFile: rec("moveFile") as DriveApi["moveFile"],
    moveFolder: rec("moveFolder") as DriveApi["moveFolder"],
    createFolder: async (w, p, n) => { calls.push(["createFolder", w, p, n]); return "dNew"; },
    upload: async (path, w, folder, fileId, v) => { calls.push(["upload", path, w, folder, fileId, v]); return { id: fileId ?? "fNew", name: "x", size_bytes: 5, current_version: (v ?? 0) + 1, updated_at: 1 }; },
    currentUserId: async () => "u1",
    ...over,
  };
  return { api, calls };
}

const fs = { readdir: async () => [], rm: async () => {}, stat: async () => ({ size: 5, mtimeMs: 1, isDirectory: false }), tempCopy: async (_f: string, n: string) => join("C:\\tmp\\x", n) };
const log = { info() {}, warn() {} };
const dirInfo = (identity: string): PlaceholderInfo => ({ isPlaceholder: true, inSync: true, partial: false, isDirectory: true, pinned: false, unpinned: false, size: 0, identity });
const wsId = encodeIdentity({ kind: "workspace", w: "ws" });
const docsId = encodeIdentity({ kind: "folder", w: "ws", d: "d1" });
const fileId = encodeIdentity({ kind: "file", w: "ws", f: "f1", v: 3, s: 10 });

test("the root lists workspaces, a workspace lists its children", async () => {
  const { cf, calls } = fakeCf();
  const { api } = fakeApi();
  const p = new DriveProvider({ cf, api, fs, readRange: async function* () {}, root: ROOT, log });
  await p.onCallback("fetchPlaceholders", req({ path: ROOT, identity: "" }));
  await p.onCallback("fetchPlaceholders", req({ path: join(ROOT, "Team"), identity: wsId }));
  assert.deepEqual(calls, [
    ["transferPlaceholders", ["Team"], true],
    ["transferPlaceholders", ["Docs", "a.txt"], true],
  ]);
});

test("a failed listing is reported to Windows as a failure, not an empty folder", async () => {
  const { cf, calls } = fakeCf();
  const { api } = fakeApi({ listChildren: async () => { throw new Error("offline"); } });
  const p = new DriveProvider({ cf, api, fs, readRange: async function* () {}, root: ROOT, log });
  await p.onCallback("fetchPlaceholders", req({ path: join(ROOT, "Team"), identity: wsId }));
  assert.deepEqual(calls, [["transferPlaceholders", [], false]]);
  assert.equal(p.lastError, "offline");
});

test("hydration streams aligned chunks and asks for the placeholder's exact version once per URL lifetime", async () => {
  const { cf, calls } = fakeCf();
  const { api, calls: apiCalls } = fakeApi();
  const size = TRANSFER_CHUNK + 5000;
  const p = new DriveProvider({
    cf, api, fs, root: ROOT, log,
    readRange: async function* (_u, start, end) {
      for (let o = start; o < end; o += 700_000) yield new Uint8Array(Math.min(700_000, end - o));
    },
  });
  await p.onCallback("fetchData", req({ identity: fileId, offset: 0, length: size, fileSize: size }));
  await p.onCallback("fetchData", req({ identity: fileId, offset: 0, length: 10, fileSize: size }));
  assert.deepEqual(calls[0], ["transferData", 0, TRANSFER_CHUNK, true]);
  assert.deepEqual(calls[1], ["transferData", TRANSFER_CHUNK, 5000, true]);
  assert.equal(apiCalls.filter((c) => c[0] === "downloadUrl").length, 1);
  assert.deepEqual(apiCalls[0], ["downloadUrl", "f1", 3]);
});

test("a download that fails mid-way fails the transfer instead of leaving a short file", async () => {
  const { cf, calls } = fakeCf();
  const { api } = fakeApi();
  const p = new DriveProvider({
    cf, api, fs, root: ROOT, log,
    readRange: async function* () { yield new Uint8Array(4096); throw new Error("reset"); },
  });
  await p.onCallback("fetchData", req({ identity: fileId, offset: 0, length: 9000, fileSize: 9000 }));
  assert.deepEqual(calls.at(-1), ["transferData", 0, null, false]);
});

test("deletes go to the dosya trash; a workspace folder cannot be deleted from Explorer", async () => {
  const { cf, calls } = fakeCf();
  const { api, calls: apiCalls } = fakeApi();
  const p = new DriveProvider({ cf, api, fs, readRange: async function* () {}, root: ROOT, log });
  await p.onCallback("notifyDelete", req({ identity: fileId }));
  await p.onCallback("notifyDelete", req({ identity: docsId, isDirectory: true }));
  await p.onCallback("notifyDelete", req({ identity: wsId, isDirectory: true }));
  assert.deepEqual(apiCalls, [["trashFile", "f1"], ["trashFolder", "d1"]]);
  assert.deepEqual(calls, [["ackDelete", true], ["ackDelete", true], ["ackDelete", false]]);
});

test("rename in place, move with rename, and refusals for leaving the drive or the workspace", async () => {
  const team = join(ROOT, "Team");
  const docs = join(team, "Docs");
  const other = join(ROOT, "Other");
  const { cf, calls } = fakeCf({
    [team]: dirInfo(wsId),
    [docs]: dirInfo(docsId),
    [other]: dirInfo(encodeIdentity({ kind: "workspace", w: "ws2" })),
  });
  const { api, calls: apiCalls } = fakeApi();
  const p = new DriveProvider({ cf, api, fs, readRange: async function* () {}, root: ROOT, log });
  await p.onCallback("notifyRename", req({ identity: fileId, path: join(team, "a.txt"), targetPath: join(team, "b.txt") }));
  await p.onCallback("notifyRename", req({ identity: fileId, path: join(team, "a.txt"), targetPath: join(docs, "c.txt") }));
  await p.onCallback("notifyRename", req({ identity: fileId, path: join(team, "a.txt"), targetPath: "C:\\Users\\a\\Desktop\\a.txt" }));
  await p.onCallback("notifyRename", req({ identity: fileId, path: join(team, "a.txt"), targetPath: join(other, "a.txt") }));
  await p.onCallback("notifyRename", req({ identity: wsId, path: team, targetPath: join(ROOT, "Renamed") }));
  assert.deepEqual(apiCalls, [["renameFile", "f1", "b.txt"], ["moveFile", "f1", "d1", "c.txt"]]);
  assert.deepEqual(calls.map((c) => c[1]), [true, true, false, false, false]);
});

test("a new local file is uploaded into its folder and becomes an in-sync placeholder", async () => {
  const team = join(ROOT, "Team");
  const file = join(team, "new.txt");
  const { cf, calls } = fakeCf({
    [team]: dirInfo(wsId),
    [file]: { isPlaceholder: false, inSync: false, partial: false, isDirectory: false, pinned: false, unpinned: false, size: 5 },
  });
  const { api, calls: apiCalls } = fakeApi();
  const p = new DriveProvider({ cf, api, fs, readRange: async function* () {}, root: ROOT, log });
  p.start();
  await p.applyLocalChange(file);
  assert.deepEqual(apiCalls, [["upload", file, "ws", null, null, null]]);
  assert.deepEqual(calls.at(-1), ["convert", file, { w: "ws", f: "fNew", v: 1, s: 5 }, true]);
});

test("an edited file uploads as a new version of the same file, checked against the version it was", async () => {
  const docs = join(ROOT, "Team", "Docs");
  const file = join(docs, "a.txt");
  const { cf, calls } = fakeCf({
    [join(ROOT, "Team")]: dirInfo(wsId),
    [docs]: dirInfo(docsId),
    [file]: { isPlaceholder: true, inSync: false, partial: false, isDirectory: false, pinned: false, unpinned: false, size: 5, identity: fileId },
  });
  const { api, calls: apiCalls } = fakeApi();
  const p = new DriveProvider({ cf, api, fs, readRange: async function* () {}, root: ROOT, log });
  p.start();
  await p.applyLocalChange(file);
  assert.deepEqual(apiCalls, [["upload", file, "ws", "d1", "f1", 3]]);
  const upd = calls.at(-1)!;
  assert.equal(upd[0], "update");
  assert.deepEqual(JSON.parse((upd[2] as { identity: string }).identity), { w: "ws", f: "f1", v: 4, s: 5 });
});

test("an edit that lost the race is kept as a conflict copy, never overwriting the newer version", async () => {
  const team = join(ROOT, "Team");
  const file = join(team, "a.txt");
  const { cf, calls } = fakeCf({
    [team]: dirInfo(wsId),
    [file]: { isPlaceholder: true, inSync: false, partial: false, isDirectory: false, pinned: false, unpinned: false, size: 5, identity: fileId },
  });
  const uploads: unknown[][] = [];
  const { api } = fakeApi({
    upload: async (path, w, folder, id, v) => {
      uploads.push([path, id, v]);
      if (id) { const e = new Error("VERSION_CONFLICT"); e.name = "VersionConflictError"; throw e; }
      return { id: "fCopy", name: "x", size_bytes: 5, current_version: 1, updated_at: 1 };
    },
  });
  const p = new DriveProvider({ cf, api, fs, readRange: async function* () {}, root: ROOT, log, now: () => Date.UTC(2026, 11, 16, 9, 30) });
  p.start();
  await p.applyLocalChange(file);
  assert.equal(uploads.length, 2);
  assert.equal(uploads[1][1], null, "the copy is a new file");
  assert.match(String(uploads[1][0]), /a \(conflict 2026-12-16 09\.30\)\.txt$/);
  assert.ok(calls.some((c) => c[0] === "update" && (c[2] as { dehydrate?: boolean }).dehydrate === true));
});

test("Always keep on this device hydrates; Free up space dehydrates", async () => {
  const a = join(ROOT, "Team", "a.txt");
  const b = join(ROOT, "Team", "b.txt");
  const { cf, calls } = fakeCf({
    [a]: { isPlaceholder: true, inSync: true, partial: true, isDirectory: false, pinned: true, unpinned: false, size: 5, identity: fileId },
    [b]: { isPlaceholder: true, inSync: true, partial: false, isDirectory: false, pinned: false, unpinned: true, size: 5, identity: fileId },
  });
  const { api } = fakeApi();
  const p = new DriveProvider({ cf, api, fs, readRange: async function* () {}, root: ROOT, log });
  p.start();
  await p.applyLocalChange(a);
  await p.applyLocalChange(b);
  assert.deepEqual(calls.filter((c) => c[0] !== "disconnect"), [["hydrate", a], ["dehydrate", b]]);
});

test("scratch files and conflict names", () => {
  assert.ok(isScratchName("~$report.docx"));
  assert.ok(isScratchName("Thumbs.db"));
  assert.ok(!isScratchName("report.docx"));
  assert.equal(conflictName("a.tar.gz", new Date(Date.UTC(2026, 0, 2, 3, 4))), "a.tar (conflict 2026-01-02 03.04).gz");
});

test("refresh never removes a folder gone from dosya while it holds a file not yet uploaded", async () => {
  const team = join(ROOT, "Team");
  const old = join(team, "Old");
  const fresh = join(old, "new.txt");
  const { cf } = fakeCf({
    [team]: dirInfo(wsId),
    [old]: dirInfo(encodeIdentity({ kind: "folder", w: "ws", d: "dOld" })),
    [fresh]: { isPlaceholder: false, inSync: false, partial: false, isDirectory: false, pinned: false, unpinned: false, size: 5 },
  });
  const { api } = fakeApi({ listChildren: async () => ({ folders: [], files: [] }) });
  const removed: string[] = [];
  const dirFs = {
    ...fs,
    readdir: async (d: string) => (d === team ? ["Old"] : d === old ? ["new.txt"] : []),
    rm: async (p: string) => { removed.push(p); },
  };
  const p = new DriveProvider({ cf, api, fs: dirFs, readRange: async function* () {}, root: ROOT, log });
  await p.refreshDir(team);
  assert.deepEqual(removed, []);
});
