// @vitest-environment node
//
// vitest, not node:test: remote-store.ts and remote-side.ts use bundler-style
// (extensionless) imports, like the other sync modules in vitest.config.ts.
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { DatabaseSync } from "node:sqlite";
import { SyncIndex } from "./index-db";
import { MapRemoteListing, SqliteRemoteStore, type RemoteListing } from "./remote-store";
import { buildRemoteSide, remoteIgnoreTest } from "./remote-side";
import { resolveRemotePaths } from "./remote-paths";
import { findCaseCollisions, FOLDS_CASE } from "./case-collisions";
import { isRemotePathIgnored, REMOTE_FOLDS_CASE } from "./ignore-rules";
import { normalizeRel, pathKey } from "./paths";
import { fingerprintOf, fingerprintString } from "./remote-fingerprint";
import { plan, type BaseView, type LocalView, type PlanOp, type RemoteFile, type RemoteView } from "./planner";
import type { RemoteFileInfo, RemoteFolderInfo, SyncFileRecord, SyncFolderRecord, SyncPair } from "./types";

/**
 * The remote listing moved from the poller's memory to SQLite. These tests
 * hold the two to the same answers:
 *  - the store's fingerprint equals the in-memory snapshot's, through full
 *    listings and deltas, so change detection fires exactly as before;
 *  - a plan made from the store equals a plan made from the in-memory
 *    snapshot, AND equals a plan made by the pre-store derivation (the
 *    resolveRemotePaths + maps code the reconciler used to run, kept below
 *    as the reference), over randomized trees with unknown parents, cycles,
 *    ignored names and case collisions.
 */

let dir: string;
let db: SyncIndex;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dosya-remote-store-"));
  db = SyncIndex.open(join(dir, "index.db"));
});
afterEach(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

const ROOT = "root";
const pair = {
  id: "p", localPath: "/sync", remoteFolderId: ROOT, excludedPatterns: ["node_modules", "*.log"],
} as unknown as SyncPair;

// ── deterministic randomness ─────────────────────────────────────────
function rng(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    return x / 0x100000000;
  };
}
const pick = <T,>(r: () => number, xs: T[]): T => xs[Math.floor(r() * xs.length)];

const FOLDER_NAMES = ["Docs", "docs", "Photos", "node_modules", ".git", "café", "café", "a", "B"];
const FILE_NAMES = ["a.txt", "A.txt", "b.txt", "notes.md", "x.log", "~$lock.docx", "résumé.pdf", "résumé.pdf", "c.bin"];

function randomListing(r: () => number, nFolders: number, nFiles: number) {
  const folders = new Map<string, RemoteFolderInfo>();
  for (let i = 0; i < nFolders; i++) {
    const roll = r();
    const parent = roll < 0.3 ? ROOT : roll < 0.35 ? "missing" : roll < 0.38 ? `f${nFolders - 1}` : i > 0 ? `f${Math.floor(r() * i)}` : ROOT;
    folders.set(`f${i}`, { id: `f${i}`, name: pick(r, FOLDER_NAMES), parent_id: parent, file_count: 0 });
  }
  const files = new Map<string, RemoteFileInfo>();
  for (let i = 0; i < nFiles; i++) {
    const roll = r();
    const folder = roll < 0.25 ? null : roll < 0.3 ? "gone" : `f${Math.floor(r() * Math.max(1, nFolders))}`;
    files.set(`r${i}`, fileInfo(`r${i}`, pick(r, FILE_NAMES), folder, r));
  }
  return { files, folders };
}

function fileInfo(id: string, name: string, folder: string | null, r: () => number): RemoteFileInfo {
  return {
    id, name, folder_id: folder, size_bytes: Math.floor(r() * 4), updated_at: 100 + Math.floor(r() * 3),
    current_version: 1 + Math.floor(r() * 2), mime_type: "text/plain", extension: null, region: "eu",
    ...(r() < 0.5 ? { source_modified_at: 5 } : {}),
  };
}

function memBase(files: SyncFileRecord[], folders: SyncFolderRecord[]): BaseView {
  return {
    fileByPath: (key) => files.filter((f) => pathKey(f.localPath) === key).at(-1),
    fileById: (id) => files.find((f) => f.remoteId === id),
    files: () => files,
    folderByPath: (key) => folders.find((f) => pathKey(f.localPath) === key),
    folders: () => folders,
  };
}

function randomBase(r: () => number, listing: { files: Map<string, RemoteFileInfo> }): SyncFileRecord[] {
  const out: SyncFileRecord[] = [];
  const paths = ["Docs/a.txt", "a.txt", "notes.md", "Photos/b.txt", "kept/c.bin", "docs/A.txt"];
  for (const [id, info] of listing.files) {
    if (r() < 0.4) continue;
    out.push(record(id, r() < 0.5 ? pick(r, paths) : info.name, info, r));
  }
  for (let i = 0; i < 3; i++) out.push(record(`gone${i}`, pick(r, paths), null, r));
  return out;
}

function record(remoteId: string, localPath: string, info: RemoteFileInfo | null, r: () => number): SyncFileRecord {
  return {
    remoteId, remoteName: localPath.split("/").pop()!, remoteFolderId: null,
    remoteSizeBytes: info?.size_bytes ?? 1, remoteUpdatedAt: info?.updated_at ?? 100, remoteVersion: info?.current_version ?? 1,
    localPath, localSizeBytes: Math.floor(r() * 4), localMtimeMs: r() < 0.2 ? 0 : 1000 + Math.floor(r() * 2), syncedAt: 1,
  };
}

function randomLocal(r: () => number, base: SyncFileRecord[]): LocalView {
  const files = new Map<string, { relPath: string; sizeBytes: number; mtimeMs: number }>();
  for (const b of base) {
    if (r() < 0.3) continue;
    files.set(pathKey(b.localPath), { relPath: b.localPath, sizeBytes: r() < 0.7 ? b.localSizeBytes : 9, mtimeMs: r() < 0.7 ? b.localMtimeMs : 2000 });
  }
  for (const p of ["new.txt", "Docs/new.txt", "x.log"]) if (r() < 0.5) files.set(pathKey(p), { relPath: p, sizeBytes: 1, mtimeMs: 3000 });
  return { files, folders: new Set(["docs", "photos"].filter(() => r() < 0.5)) };
}

// ── the pre-store derivation, as reconciler.ts ran it before ─────────
function legacyRemote(listing: { files: Map<string, RemoteFileInfo>; folders: Map<string, RemoteFolderInfo> }, base: BaseView) {
  const { filePathMap, folderPathMap, unresolved } = resolveRemotePaths({
    files: listing.files, folders: listing.folders, rootFolderId: ROOT, baseById: base.fileById, normalize: normalizeRel,
  });
  for (const [id, relPath] of folderPathMap) {
    if (isRemotePathIgnored(relPath, true, pair.excludedPatterns, pair.localPath, REMOTE_FOLDS_CASE)) folderPathMap.delete(id);
  }
  for (const [id, relPath] of filePathMap) {
    if (isRemotePathIgnored(relPath, false, pair.excludedPatterns, pair.localPath, REMOTE_FOLDS_CASE)) filePathMap.delete(id);
  }
  const collisions = findCaseCollisions([...filePathMap].map(([remoteId, relPath]) => ({ remoteId, relPath })), FOLDS_CASE);
  for (const group of collisions.values()) for (const m of group) filePathMap.delete(m.remoteId);
  const pathToRemoteFolder = new Map<string, string>();
  for (const [id, path] of folderPathMap) pathToRemoteFolder.set(path, id);
  const files: RemoteFile[] = [];
  for (const [id, info] of listing.files) {
    const relPath = filePathMap.get(id);
    if (!relPath) continue;
    files.push({ remoteId: id, relPath, name: info.name, folderId: info.folder_id, sizeBytes: info.size_bytes, updatedAt: info.updated_at, version: info.current_version });
  }
  const view: RemoteView = {
    filesByPath: new Map(files.map((f) => [pathKey(f.relPath), f])),
    filesById: new Map(files.map((f) => [f.remoteId, f])),
    foldersByPath: new Map([...pathToRemoteFolder].map(([relPath, id]) => [pathKey(relPath), { remoteId: id, relPath, name: relPath.split("/").pop() ?? relPath, parentId: null }])),
  };
  return { view, unresolved, collisions: [...collisions.values()] };
}

function ingestFull(store: SqliteRemoteStore, listing: { files: Map<string, RemoteFileInfo>; folders: Map<string, RemoteFolderInfo> }, pageSize = 7) {
  store.beginFull();
  store.fullFolders([...listing.folders.values()]);
  const all = [...listing.files.values()];
  for (let i = 0; i < all.length; i += pageSize) store.fullFilesPage(all.slice(i, i + pageSize));
  store.endFull();
}

const norm = (ops: PlanOp[]) => ops.map((o) => JSON.stringify(o));
const sortedGroups = (g: { remoteId: string }[][]) => g.map((x) => x.map((m) => m.remoteId).sort().join(",")).sort();

function planWith(remote: RemoteView | ReturnType<typeof buildRemoteSide>["lookup"], local: LocalView, base: BaseView, strategy: "keep-both" | "last-write-wins") {
  return plan({ local, remote, base, conflictStrategy: strategy, keyOf: pathKey });
}

describe("remote listing: store vs memory vs the pre-store derivation", () => {
  test("300 random trees plan identically from all three", () => {
    // The generator must actually reach the hard cases, or agreement is cheap.
    const seen = { collisions: 0, unresolved: 0, ops: 0, deletes: 0, conflicts: 0 };
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed);
      const listing = randomListing(r, 1 + Math.floor(r() * 8), Math.floor(r() * 25));
      const baseRows = randomBase(r, listing);
      const base = memBase(baseRows, []);
      const local = randomLocal(r, baseRows);
      const strategy = r() < 0.5 ? "keep-both" : "last-write-wins";

      const legacy = legacyRemote(listing, base);
      const fromMap = buildRemoteSide(pair, new MapRemoteListing(listing, ROOT), base);
      const store = new SqliteRemoteStore(db, `p${seed}`, ROOT);
      ingestFull(store, listing);
      const fromStore = buildRemoteSide(pair, store, base);

      const want = norm(planWith(legacy.view, local, base, strategy));
      expect(norm(planWith(fromMap.lookup, local, base, strategy)), `seed ${seed} map`).toEqual(want);
      expect(norm(planWith(fromStore.lookup, local, base, strategy)), `seed ${seed} store`).toEqual(want);
      for (const side of [fromMap, fromStore]) {
        expect(side.unresolved.map((f) => f.id), `seed ${seed} unresolved`).toEqual(legacy.unresolved.map((f) => f.id));
        expect(sortedGroups(side.collisions), `seed ${seed} collisions`).toEqual(sortedGroups(legacy.collisions));
      }
      expect(store.fingerprint(), `seed ${seed} fingerprint`).toBe(fingerprintString(fingerprintOf(listing), listing));
      seen.collisions += legacy.collisions.length;
      seen.unresolved += legacy.unresolved.length;
      seen.ops += want.length;
      seen.deletes += want.filter((o) => o.includes('"delete-')).length;
      seen.conflicts += want.filter((o) => o.includes('"conflict"')).length;
    }
    for (const [k, n] of Object.entries(seen)) expect(n, k).toBeGreaterThan(20);
  });

  test("deltas and full listings keep the store equal to the in-memory merge", () => {
    for (let seed = 1; seed <= 60; seed++) {
      const r = rng(seed * 7919);
      const mem = randomListing(r, 6, 20);
      const store = new SqliteRemoteStore(db, `d${seed}`, ROOT);
      ingestFull(store, mem);
      for (let step = 0; step < 6; step++) {
        if (r() < 0.2) {
          // A fresh full listing: authoritative for files and folders alike.
          const next = randomListing(r, 6, 20);
          mem.files = next.files;
          mem.folders = next.folders;
          ingestFull(store, mem, 3);
        } else {
          // The in-memory delta merge, in the poller's order.
          const files = [...Array(Math.floor(r() * 4))].map(() => fileInfo(`r${Math.floor(r() * 25)}`, pick(r, FILE_NAMES), r() < 0.3 ? null : `f${Math.floor(r() * 7)}`, r));
          const deletedFiles = [...Array(Math.floor(r() * 3))].map(() => `r${Math.floor(r() * 25)}`);
          const deletedFolders = r() < 0.3 ? [`f${Math.floor(r() * 6)}`] : [];
          const folders = r() < 0.5 ? [...mem.folders.values()].map((d) => (r() < 0.2 ? { ...d, name: pick(r, FOLDER_NAMES) } : d)) : [];
          if (r() < 0.3) folders.push({ id: `f${6 + Math.floor(r() * 2)}`, name: pick(r, FOLDER_NAMES), parent_id: ROOT, file_count: 0 });
          for (const f of files) mem.files.set(f.id, f);
          for (const id of deletedFiles) mem.files.delete(id);
          for (const id of deletedFolders) mem.folders.delete(id);
          for (const d of folders) mem.folders.set(d.id, d);
          store.applyDelta({ files, deletedFiles, deletedFolders, folders });
        }
        expect(store.fingerprint(), `seed ${seed} step ${step}`).toBe(fingerprintString(fingerprintOf(mem), mem));
        const base = memBase([], []);
        const want = new MapRemoteListing(mem, ROOT);
        expect(listedTable(store), `seed ${seed} step ${step} rows`).toEqual(listedTable(want));
        expect([...store.folderPaths()].sort(), `seed ${seed} step ${step} folders`).toEqual([...want.folderPaths()].sort());
        void base;
      }
    }
  });
});

function listedTable(l: RemoteListing): string[] {
  return [...l.iterFiles()].map((f) => `${f.info.id}|${f.relPath}|${JSON.stringify(sortKeys(f.info))}`).sort();
}
function sortKeys(o: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(o).sort()) {
    const v = (o as Record<string, unknown>)[k];
    out[k] = k === "folder_id" && v === undefined ? null : v;
  }
  return out;
}

describe("SqliteRemoteStore", () => {
  const f = (id: string, name: string, folder: string | null, updated = 100): RemoteFileInfo => ({
    id, name, folder_id: folder, size_bytes: 1, updated_at: updated, current_version: 1, mime_type: "x", extension: null, region: "eu",
  });

  test("a full listing sweeps what it did not see, and records what changed", () => {
    const store = new SqliteRemoteStore(db, "p", ROOT);
    ingestFull(store, { files: new Map([["a", f("a", "a.txt", null)], ["b", f("b", "b.txt", "d1")]]), folders: new Map([["d1", { id: "d1", name: "Docs", parent_id: ROOT, file_count: 1 }]]) });
    expect(store.allDirty()).toBe(true); // the first listing ever
    store.consumeChanges();
    expect(store.allDirty()).toBe(false);
    ingestFull(store, { files: new Map([["b", f("b", "b.txt", "d1", 200)], ["c", f("c", "c.txt", null)]]), folders: new Map([["d1", { id: "d1", name: "Docs", parent_id: ROOT, file_count: 1 }]]) });
    expect(store.hasFile("a")).toBe(false);
    expect(store.getListed("b")?.relPath).toBe("Docs/b.txt");
    expect(store.changes(100).map((c) => `${c.kind}:${c.remoteId}`).sort()).toEqual(["file:a", "file:b", "file:c"]);
  });

  test("a folder rename moves its files' paths and is recorded with the old path", () => {
    const store = new SqliteRemoteStore(db, "p", ROOT);
    ingestFull(store, { files: new Map([["b", f("b", "b.txt", "d2")]]), folders: new Map([["d1", { id: "d1", name: "Docs", parent_id: ROOT, file_count: 0 }], ["d2", { id: "d2", name: "In", parent_id: "d1", file_count: 1 }]]) });
    store.consumeChanges();
    store.applyDelta({ files: [], deletedFiles: [], deletedFolders: [], folders: [{ id: "d1", name: "Papers", parent_id: ROOT, file_count: 0 }, { id: "d2", name: "In", parent_id: "d1", file_count: 1 }] });
    expect(store.getListed("b")?.relPath).toBe("Papers/In/b.txt");
    expect(store.filesAtKey(pathKey("Papers/In/b.txt")).map((x) => x.info.id)).toEqual(["b"]);
    const changes = store.changes(10).map((c) => `${c.kind}:${c.remoteId}:${c.oldPath}`).sort();
    expect(changes).toEqual(["folder:d1:Docs", "folder:d2:Docs/In"]);
  });

  test("an unchanged delta folder list writes nothing", () => {
    const store = new SqliteRemoteStore(db, "p", ROOT);
    const folders = [{ id: "d1", name: "Docs", parent_id: ROOT, file_count: 0 }];
    ingestFull(store, { files: new Map(), folders: new Map(folders.map((d) => [d.id, d])) });
    store.consumeChanges();
    store.applyDelta({ files: [], deletedFiles: [], deletedFolders: [], folders });
    expect(store.changeCount()).toBe(0);
  });

  test("a full listing that fails part way keeps a superset and sweeps nothing", () => {
    const store = new SqliteRemoteStore(db, "p", ROOT);
    ingestFull(store, { files: new Map([["a", f("a", "a.txt", null)], ["b", f("b", "b.txt", null)]]), folders: new Map() });
    store.beginFull();
    store.fullFolders([]);
    store.fullFilesPage([f("b", "b.txt", null, 300)]);
    store.abortFull();
    expect(store.hasFile("a")).toBe(true);
    expect(store.getFile("b")?.updated_at).toBe(300);
  });

  test("a new store over the same database finds the listing, fingerprint included", () => {
    const listing = { files: new Map([["a", f("a", "a.txt", "d1")]]), folders: new Map([["d1", { id: "d1", name: "Docs", parent_id: ROOT, file_count: 1 }]]) };
    const first = new SqliteRemoteStore(db, "p", ROOT);
    ingestFull(first, listing);
    const second = new SqliteRemoteStore(db, "p", ROOT);
    expect(second.fingerprint()).toBe(first.fingerprint());
    expect(second.getListed("a")?.relPath).toBe("Docs/a.txt");
  });

  test("deletePair and pruneRemoteListings clear the listing", () => {
    const store = new SqliteRemoteStore(db, "p", ROOT);
    ingestFull(store, { files: new Map([["a", f("a", "a.txt", null)]]), folders: new Map() });
    const other = new SqliteRemoteStore(db, "q", ROOT);
    ingestFull(other, { files: new Map([["a", f("a", "a.txt", null)]]), folders: new Map() });
    db.pruneRemoteListings(["q"]);
    expect(db.countRemoteFiles("p")).toBe(0);
    expect(db.countRemoteFiles("q")).toBe(1);
    db.deletePair("q");
    expect(db.countRemoteFiles("q")).toBe(0);
  });
});

describe("SqliteRemoteStore: review round 1", () => {
  const f = (i: number, v = 1): RemoteFileInfo => ({
    id: `r${i}`, name: `f${i}.txt`, folder_id: null, size_bytes: 10 + v, updated_at: 1000 + v, current_version: v,
    mime_type: "x", extension: "txt", region: "eu",
  });

  test("a delta that lands while the first full reconcile runs survives it as a change", () => {
    const store = new SqliteRemoteStore(db, "p", ROOT);
    store.beginFull(); store.fullFolders([]); store.fullFilesPage([f(1), f(2)]); store.endFull();
    expect(store.allDirty()).toBe(true);
    expect(store.changeCount()).toBe(0); // the first listing itself marks nothing
    // runReconcile (full) captures its point, then executes for a while...
    const seq = store.maxChangeSeq();
    const wasAllDirty = store.allDirty();
    // ...while the poller merges an edit, an add and a delete.
    store.applyDelta({ files: [f(2, 2), f(3)], deletedFiles: ["r1"], deletedFolders: [], folders: [] });
    store.consumeChanges(seq, wasAllDirty);
    expect(store.allDirty()).toBe(false);
    expect(store.changes(10).map((c) => c.remoteId).sort()).toEqual(["r1", "r2", "r3"]);
  });

  test("a transaction that rolls back leaves memory equal to the tables", () => {
    const store = new SqliteRemoteStore(db, "p", ROOT);
    store.beginFull(); store.fullFolders([]); store.fullFilesPage([f(1), f(2)]); store.endFull(); store.consumeChanges();
    const bad = { id: null, name: "x" } as unknown as RemoteFileInfo;
    expect(() => store.applyDelta({
      files: [f(3), f(1, 2), bad], deletedFiles: [], deletedFolders: [],
      folders: [{ id: "d9", name: "New", parent_id: ROOT, file_count: 0 }],
    })).toThrow();
    const fresh = new SqliteRemoteStore(db, "p", ROOT);
    expect(store.fileCount()).toBe(2);
    expect(store.fileCount()).toBe(fresh.fileCount());
    expect(store.fingerprint()).toBe(fresh.fingerprint());
    expect(store.folders.size).toBe(0);
    expect(store.changeCount()).toBe(0);
    // And the store keeps working: the next delta applies and is counted.
    store.applyDelta({ files: [f(3)], deletedFiles: [], deletedFolders: [], folders: [] });
    expect(store.fileCount()).toBe(3);
    expect(store.fingerprint()).toBe(new SqliteRemoteStore(db, "p", ROOT).fingerprint());
  });

  test("a pair whose remote root changed starts from an empty listing", () => {
    const old = new SqliteRemoteStore(db, "p", "oldRoot");
    old.beginFull();
    old.fullFolders([{ id: "d1", name: "Docs", parent_id: "oldRoot", file_count: 1 }]);
    old.fullFilesPage([{ ...f(1), folder_id: "oldRoot" }, { ...f(2), folder_id: "d1" }]);
    old.endFull();
    old.consumeChanges();
    // Same root: the listing is kept.
    expect(new SqliteRemoteStore(db, "p", "oldRoot").fileCount()).toBe(2);
    // The pair now syncs another server folder.
    const moved = new SqliteRemoteStore(db, "p", "newRoot");
    expect(moved.fileCount()).toBe(0);
    expect(moved.folders.size).toBe(0);
    expect(moved.getListed("r1")).toBeUndefined();
    expect(moved.filesAtKey(pathKey("f1.txt"))).toEqual([]);
    // Its first listing is a first listing again.
    moved.beginFull(); moved.fullFolders([]); moved.fullFilesPage([{ ...f(5), folder_id: "newRoot" }]); moved.endFull();
    expect(moved.allDirty()).toBe(true);
  });
});

describe("SqliteRemoteStore: folders that are left out because they are locked", () => {
  const folders: RemoteFolderInfo[] = [
    { id: "d1", name: "Docs", parent_id: ROOT, file_count: 0 }, { id: "d2", name: "In", parent_id: "d1", file_count: 0 },
  ];
  const locked = new Set(["d1"]);
  const reopened = (root = ROOT) => new SqliteRemoteStore(db, "p", root);
  const nothing = { files: [], deletedFiles: [], deletedFolders: [] };
  const listed = (store: SqliteRemoteStore, list: RemoteFolderInfo[], withheld?: ReadonlySet<string>): void => {
    store.beginFull(); store.fullFolders(list); store.endFull(withheld);
  };

  test("are remembered from the first answer that leaves them out until a full listing has them", () => {
    const store = reopened();
    listed(store, folders);
    store.applyDelta({ ...nothing, folders: [], foldersComplete: true, withheld: locked });
    expect([store.isWithheld("d2"), reopened().isWithheld("d2")]).toEqual([true, true]);
    listed(store, [], locked);
    expect([store.isWithheld("d2"), reopened().isWithheld("d2")]).toEqual([true, true]);

    store.beginFull();
    store.fullFolders(folders);
    store.abortFull();
    expect(store.isWithheld("d2")).toBe(true);
    listed(store, folders, new Set());
    expect([store.isWithheld("d2"), reopened().isWithheld("d2")]).toEqual([false, false]);
  });

  test("a write that fails forgets nothing and remembers nothing", () => {
    const store = reopened();
    listed(store, folders);
    const bad = { id: null, name: "x" } as unknown as RemoteFileInfo;
    expect(() => store.applyDelta({ ...nothing, files: [bad], folders: [], foldersComplete: true, withheld: locked })).toThrow();
    expect(store.isWithheld("d2")).toBe(false);
    // The next answer says it again.
    store.applyDelta({ ...nothing, folders: [], foldersComplete: true, withheld: locked });
    expect(store.isWithheld("d2")).toBe(true);
  });

  test("another server folder starts without them", () => {
    const store = reopened();
    listed(store, folders);
    listed(store, [], locked);
    expect(reopened("other").isWithheld("d2")).toBe(false);
    const again = reopened();
    listed(again, folders);
    listed(again, [], locked);
    again.discard();
    expect(again.isWithheld("d2")).toBe(false);
  });
});

describe("schema 5: remote_files_by_pair", () => {
  test("iterating a pair's listing in rowid order needs no temp b-tree, on a new or an upgraded file", () => {
    const plan = (raw: DatabaseSync) => (raw.prepare("EXPLAIN QUERY PLAN SELECT * FROM remote_files WHERE pair_id = ? ORDER BY rowid").all("p") as { detail: string }[])
      .map((r) => r.detail).join(" | ");
    const raw = new DatabaseSync(join(dir, "index.db"));
    expect(plan(raw)).toContain("remote_files_by_pair");
    expect(plan(raw)).not.toContain("TEMP B-TREE");
    // An existing file without the index gets it on the next open.
    raw.exec("DROP INDEX remote_files_by_pair");
    raw.close();
    db.close();
    db = SyncIndex.open(join(dir, "index.db"));
    const again = new DatabaseSync(join(dir, "index.db"));
    expect(plan(again)).toContain("remote_files_by_pair");
    expect(plan(again)).not.toContain("TEMP B-TREE");
    again.close();
    expect(db.getMeta("schema_version")).toBe("10");
  });
});

describe("SyncIndex storage hygiene", () => {
  test("replaceRemoteFolders writes only folders that changed, and the WAL is capped", () => {
    const row = (id: string, name: string) => ({ remoteId: id, parentId: ROOT, name, fileCount: 0, relPath: name, pathKey: pathKey(name), fpA: 1, fpB: 2 });
    expect(db.replaceRemoteFolders("p", [row("a", "A"), row("b", "B"), row("c", "C")])).toBe(3);
    expect(db.replaceRemoteFolders("p", [row("a", "A"), row("b", "B"), row("c", "C")])).toBe(0);
    expect(db.replaceRemoteFolders("p", [row("a", "A"), row("b", "Bee")])).toBe(2); // one renamed, one gone
    expect(db.listRemoteFolders("p").map((f) => `${f.remoteId}:${f.name}`)).toEqual(["a:A", "b:Bee"]);
    // journal_size_limit is per connection: read through the index's own.
    expect(db.journalSizeLimit()).toBe(67108864);
  });

  test("listing writes commit with synchronous=NORMAL and leave the connection at FULL, even on failure", () => {
    expect(db.synchronousLevel()).toBe(2);
    const seen: number[] = [];
    db.cacheTransaction(() => { seen.push(db.synchronousLevel()); });
    expect(seen).toEqual([1]);
    expect(db.synchronousLevel()).toBe(2);
    expect(() => db.cacheTransaction(() => { throw new Error("boom"); })).toThrow("boom");
    expect(db.synchronousLevel()).toBe(2);
    // Nested in a base-row transaction it keeps that transaction's FULL.
    db.transaction(() => db.cacheTransaction(() => { seen.push(db.synchronousLevel()); }));
    expect(seen).toEqual([1, 2]);
  });
});

describe("schema 4 migration", () => {
  test("an older build's schema opens alongside the remote tables and a newer open migrates in place", () => {
    const path = join(dir, "old.db");
    // What a schema-3 build creates and touches: no remote tables.
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('schema_version', '3');`);
    old.close();
    const upgraded = SyncIndex.open(path);
    expect(upgraded.getMeta("schema_version")).toBe("10");
    upgraded.close();
    // Downgrade: the older build's own statements still run (it never names
    // the remote tables) and leave them untouched for the next upgrade.
    const again = new DatabaseSync(path);
    again.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    const v = again.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string };
    expect(Number(v.value) < 3).toBe(false); // an older build leaves 4 alone
    const tables = again.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'remote_%'").all();
    expect(tables.length).toBe(3);
    // Schema 7's held_deletions: an older build never names it either.
    expect(again.prepare("SELECT name FROM sqlite_master WHERE name = 'held_deletions'").all().length).toBe(1);
    again.close();
  });
});

describe("remoteIgnoreTest", () => {
  test("matches excludes case-folded on every OS, since the sync volume may fold case (bounty 2026-12-04)", () => {
    const ignored = remoteIgnoreTest({ excludedPatterns: ["node_modules", "__pycache__"], localPath: "/mnt/nas/proj" } as SyncPair);
    expect(ignored("NODE_MODULES/leftpad/index.js", false)).toBe(true);
    expect(ignored("NODE_MODULES", true)).toBe(true);
    expect(ignored("lib/__PYCACHE__/m.pyc", false)).toBe(true);
    expect(ignored("src/index.js", false)).toBe(false);
  });
});
