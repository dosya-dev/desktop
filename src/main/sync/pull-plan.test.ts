// @vitest-environment node
//
// vitest, not node:test: pull-plan.ts and remote-store.ts use bundler-style
// (extensionless) imports, like the other sync modules in vitest.config.ts.
//
// H6: the pull modes moved from the in-memory snapshot to the SQLite store.
// The pull pass acts on three sets: the listed files whose base row is
// missing or out of step, the case-colliding groups, and the base rows the
// listing lost. Over random histories (full listings and deltas, unknown
// parents, case twins, ignored names, rows at another path), the store must
// give exactly what the pass computed from the in-memory snapshot before (the
// reference below is that code, lifted out of SyncEngine.handleRemoteChanges,
// with the paths it did not compare then).
import { afterEach, beforeEach, expect, test } from "vitest";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { SyncIndex } from "./index-db";
import { MapRemoteListing, SqliteRemoteStore, type RemoteListing } from "./remote-store";
import { buildRemotePaths } from "./remote-paths";
import { findCaseCollisions, FOLDS_CASE } from "./case-collisions";
import { normalizeRel } from "./paths";
import { pullCollisions, pullDelta, pullNotListed, pullNotListedCount, pullNotListedPages, pullOutOfStep, type PullBase } from "./pull-plan";
import { pathKey } from "./paths";
import type { RemoteFileInfo, RemoteFolderInfo, SyncFileRecord } from "./types";

let dir: string;
let db: SyncIndex;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dosya-pull-plan-"));
  db = SyncIndex.open(join(dir, "index.db"));
});
afterEach(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

const ROOT = "root";
function rng(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 0x100000000; };
}
const pick = <T,>(r: () => number, xs: T[]): T => xs[Math.floor(r() * xs.length)];
const FOLDER_NAMES = ["Docs", "docs", "Photos", ".git", "café", "café", "a"];
const FILE_NAMES = ["a.txt", "A.txt", "b.txt", "notes.md", "résumé.pdf", "résumé.pdf", "c.bin"];
const isIgnored = (rel: string) => rel.split("/").includes(".git");

function fileInfo(id: string, r: () => number, nFolders: number): RemoteFileInfo {
  const roll = r();
  const folder = roll < 0.3 ? null : roll < 0.35 ? "gone" : `f${Math.floor(r() * Math.max(1, nFolders))}`;
  return {
    id, name: pick(r, FILE_NAMES), folder_id: folder, size_bytes: Math.floor(r() * 3), updated_at: 100 + Math.floor(r() * 3),
    current_version: 1, mime_type: "text/plain", extension: null, region: "eu",
  } as RemoteFileInfo;
}

function randomFolders(r: () => number, n: number): RemoteFolderInfo[] {
  const out: RemoteFolderInfo[] = [];
  for (let i = 0; i < n; i++) {
    const roll = r();
    const parent = roll < 0.35 ? ROOT : roll < 0.4 ? "missing" : i > 0 ? `f${Math.floor(r() * i)}` : ROOT;
    out.push({ id: `f${i}`, name: pick(r, FOLDER_NAMES), parent_id: parent, file_count: 0 });
  }
  return out;
}

/** The pass's own selection before the store, kept as the reference. */
function reference(snapshot: { files: Map<string, RemoteFileInfo>; folders: Map<string, RemoteFolderInfo> }, base: Map<string, SyncFileRecord>) {
  const { filePathMap, unknownParent } = buildRemotePaths(snapshot.files, snapshot.folders, ROOT, normalizeRel);
  const listedAt = new Map(filePathMap);
  const ignoredIds = new Set<string>();
  for (const [id, rel] of filePathMap) if (isIgnored(rel)) { filePathMap.delete(id); ignoredIds.add(id); }
  const collisions = findCaseCollisions([...filePathMap].map(([remoteId, relPath]) => ({ remoteId, relPath })), FOLDS_CASE);
  const unknownIds = new Set(unknownParent.map((f) => f.id));
  const outOfStep: string[] = [];
  for (const [id, file] of snapshot.files) {
    const existing = base.get(id);
    const path = listedAt.get(id);
    if (!existing || file.updated_at !== existing.remoteUpdatedAt || file.size_bytes !== existing.remoteSizeBytes
      || (path !== undefined && pathKey(path) !== pathKey(existing.localPath))) outOfStep.push(id);
  }
  const notListed = [...base.values()].filter((b) => !snapshot.files.has(b.remoteId)).map((b) => b.remoteId);
  return {
    collisions: norm([...collisions.values()]),
    outOfStep,
    paths: outOfStep.map((id) => (unknownIds.has(id) ? null : filePathMap.get(id) ?? (ignoredIds.has(id) ? "ignored" : null))),
    notListed: notListed.sort(),
  };
}

const norm = (groups: { remoteId: string; relPath: string }[][]) =>
  groups.map((g) => g.map((m) => `${m.remoteId}@${m.relPath}`).sort().join(",")).sort();

function viaListing(listing: RemoteListing, base: PullBase) {
  const out = [...pullOutOfStep(listing, base)];
  return {
    collisions: norm(pullCollisions(listing, isIgnored, FOLDS_CASE)),
    outOfStep: out.map((f) => f.id),
    paths: out.map((f) => (f.relPath === null ? null : isIgnored(f.relPath) ? "ignored" : f.relPath)),
    notListed: pullNotListed(listing, base).map((b) => b.remoteId).sort(),
  };
}

test("store-backed pull selection equals the in-memory pass on random histories", () => {
  let checked = 0;
  let acted = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const r = rng(seed);
    const pairId = `p${seed}`;
    const store = new SqliteRemoteStore(db, pairId, ROOT);
    const mem = { files: new Map<string, RemoteFileInfo>(), folders: new Map<string, RemoteFolderInfo>() };
    let nextId = 0;
    let nFolders = 0;
    for (let step = 0; step < 8; step++) {
      if (step === 0 || r() < 0.25) {
        // A full listing replaces everything.
        nFolders = 3 + Math.floor(r() * 6);
        const folders = randomFolders(r, nFolders);
        const files: RemoteFileInfo[] = [];
        const keep = [...mem.files.values()].filter(() => r() < 0.6);
        for (const f of keep) files.push(r() < 0.3 ? { ...f, updated_at: f.updated_at + 1 } : f);
        for (let i = 0, n = 5 + Math.floor(r() * 15); i < n; i++) files.push(fileInfo(`r${nextId++}`, r, nFolders));
        store.beginFull();
        store.fullFolders(folders);
        for (let i = 0; i < files.length; i += 4) store.fullFilesPage(files.slice(i, i + 4));
        store.endFull();
        mem.files = new Map(files.map((f) => [f.id, f]));
        mem.folders = new Map(folders.map((d) => [d.id, d]));
      } else {
        // A delta, merged as the poller merges it.
        const files: RemoteFileInfo[] = [];
        for (let i = 0, n = Math.floor(r() * 4); i < n; i++) files.push(fileInfo(`r${nextId++}`, r, nFolders));
        for (const f of mem.files.values()) if (r() < 0.15) files.push({ ...f, updated_at: f.updated_at + 1, name: r() < 0.3 ? pick(r, FILE_NAMES) : f.name });
        const deletedFiles = [...mem.files.keys()].filter(() => r() < 0.1);
        const deletedFolders = [...mem.folders.keys()].filter(() => r() < 0.1);
        const folders = r() < 0.3 ? [{ id: `f${Math.floor(r() * nFolders)}`, name: pick(r, FOLDER_NAMES), parent_id: ROOT, file_count: 0 }] : [];
        store.applyDelta({ files, deletedFiles, deletedFolders, folders });
        for (const f of files) mem.files.set(f.id, f);
        for (const id of deletedFiles) mem.files.delete(id);
        for (const id of deletedFolders) mem.folders.delete(id);
        for (const d of folders) mem.folders.set(d.id, d);
      }
      // A base that is partly in step, partly stale, partly at another path, partly gone remotely.
      const { filePathMap } = buildRemotePaths(mem.files, mem.folders, ROOT, normalizeRel);
      db.transaction(() => {
        for (const f of mem.files.values()) {
          if (r() < 0.5) continue;
          db.upsertFile(pairId, {
            remoteId: f.id, remoteName: f.name, remoteFolderId: f.folder_id, remoteSizeBytes: r() < 0.8 ? f.size_bytes : f.size_bytes + 9,
            remoteUpdatedAt: r() < 0.8 ? f.updated_at : 1, remoteVersion: 1, localPath: r() < 0.8 ? filePathMap.get(f.id) ?? `x/${f.id}` : `x/${f.id}`,
            localSizeBytes: 1, localMtimeMs: 1, syncedAt: 1,
          });
        }
        if (r() < 0.5) {
          const id = `orphan${step}`;
          db.upsertFile(pairId, { remoteId: id, remoteName: id, remoteFolderId: null, remoteSizeBytes: 1, remoteUpdatedAt: 1, remoteVersion: 1, localPath: id, localSizeBytes: 1, localMtimeMs: 1, syncedAt: 1 });
        }
      });
      const baseMap = new Map([...db.iterFiles(pairId)].map((b) => [b.remoteId, b]));
      const base: PullBase = { getFileById: (id) => db.getFileById(pairId, id), iterFiles: () => db.iterFiles(pairId) };
      const want = reference(mem, baseMap);
      expect(viaListing(store, base), `seed ${seed} step ${step} (store)`).toEqual(want);
      expect(viaListing(new MapRemoteListing(mem, ROOT), base), `seed ${seed} step ${step} (map)`).toEqual(want);
      checked++;
      acted += want.outOfStep.length + want.notListed.length + want.collisions.length;
    }
  }
  expect(checked).toBe(480);
  expect(acted).toBeGreaterThan(1000);
}, 60_000); // 60 random histories through two implementations: past the 5 s default on a loaded machine

test("the out-of-step pages read the base as it is when each page is read", () => {
  const store = new SqliteRemoteStore(db, "pg", ROOT);
  const files = Array.from({ length: 25 }, (_, i) => ({
    id: `r${i}`, name: `f${i}`, folder_id: null, size_bytes: 1, updated_at: 5, current_version: 1,
    mime_type: "text/plain", extension: null, region: "eu",
  } as RemoteFileInfo));
  store.beginFull();
  store.fullFolders([]);
  store.fullFilesPage(files);
  store.endFull();
  const seen: string[] = [];
  for (const f of store.filesOutOfStep(10)) {
    seen.push(f.id);
    // Bring a later file in step while iterating (a download landing).
    if (f.id === "r3") {
      db.upsertFile("pg", { remoteId: "r20", remoteName: "f20", remoteFolderId: null, remoteSizeBytes: 1, remoteUpdatedAt: 5, remoteVersion: 1, localPath: "f20", localSizeBytes: 1, localMtimeMs: 1, syncedAt: 1 });
    }
  }
  expect(seen).toEqual(files.map((f) => f.id).filter((id) => id !== "r20"));
});

// Resource review C: a pull pass after a converged one plans from the change
// set. When the base was in step before the delta, that must select exactly
// what the full join selects (out-of-step, lost rows, and the collision
// groups at the files it would download).
test("a delta pass selects what the full selection selects after a converged pass", () => {
  let checked = 0;
  let acted = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const r = rng(seed * 31);
    const pairId = `d${seed}`;
    const store = new SqliteRemoteStore(db, pairId, ROOT);
    const nFolders = 3 + Math.floor(r() * 5);
    const folders = randomFolders(r, nFolders);
    const files = Array.from({ length: 10 + Math.floor(r() * 20) }, (_, i) => fileInfo(`r${i}`, r, nFolders));
    store.beginFull();
    store.fullFolders(folders);
    store.fullFilesPage(files);
    store.endFull();
    store.consumeChanges();
    // Converged: every listed file has an in-step base row.
    const paths = new Map([...store.iterFiles()].map((f) => [f.id, f.relPath ?? `x/${f.id}`] as const));
    db.transaction(() => {
      for (const f of files) {
        db.upsertFile(pairId, { remoteId: f.id, remoteName: f.name, remoteFolderId: f.folder_id, remoteSizeBytes: f.size_bytes,
          remoteUpdatedAt: f.updated_at, remoteVersion: 1, localPath: paths.get(f.id)!, localSizeBytes: 1, localMtimeMs: 1, syncedAt: 1 });
      }
    });
    let next = files.length;
    const live = new Map(files.map((f) => [f.id, f]));
    const delta = { files: [] as RemoteFileInfo[], deletedFiles: [] as string[], deletedFolders: [] as string[], folders: [] as RemoteFolderInfo[] };
    for (let i = 0, n = 1 + Math.floor(r() * 4); i < n; i++) delta.files.push(fileInfo(`r${next++}`, r, nFolders));
    // A rename may keep the date: it came within the same second.
    for (const f of live.values()) if (r() < 0.2) delta.files.push({ ...f, updated_at: f.updated_at + (r() < 0.7 ? 1 : 0), name: r() < 0.4 ? pick(r, FILE_NAMES) : f.name });
    delta.deletedFiles = [...live.keys()].filter(() => r() < 0.1);
    store.applyDelta(delta);
    const base: PullBase = { getFileById: (id) => db.getFileById(pairId, id), iterFiles: () => db.iterFiles(pairId) };
    const ids = store.changes(10_000).filter((c) => c.kind === "file").map((c) => c.remoteId);
    const d = pullDelta(store, (x) => db.getFilesByIds(pairId, x), ids, isIgnored, pathKey);
    const fullOut = [...pullOutOfStep(store, base)].map((f) => f.id).sort();
    expect(d.outOfStep.map((f) => f.id).sort(), `seed ${seed} out of step`).toEqual(fullOut);
    expect(d.notListed.map((b) => b.remoteId).sort(), `seed ${seed} lost`).toEqual(pullNotListed(store, base).map((b) => b.remoteId).sort());
    expect(pullNotListedCount(store, base)).toBe(d.notListed.length);
    expect([...pullNotListedPages(store, base, 2)].flat().map((b) => b.remoteId).sort()).toEqual(d.notListed.map((b) => b.remoteId).sort());
    // Collision groups that hold an out-of-step file are the same groups.
    const outIds = new Set(fullOut);
    const fullGroups = norm(pullCollisions(store, isIgnored, FOLDS_CASE).filter((g) => g.some((m) => outIds.has(m.remoteId))));
    expect(norm(d.collisions.filter((g) => g.some((m) => outIds.has(m.remoteId)))), `seed ${seed} collisions`).toEqual(fullGroups);
    checked++;
    acted += fullOut.length + d.notListed.length;
  }
  expect(checked).toBe(60);
  expect(acted).toBeGreaterThan(60);
});
