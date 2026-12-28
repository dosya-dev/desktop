import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { SyncIndex } from "./index-db.ts";

// Final review 2026-11-28: every schema the desktop app has shipped must open
// on the current code with every row and index intact, a crash between two
// migration steps must leave a file the next open finishes, and a file the
// current code wrote must still work under the older builds' statements.
//
// The fixtures are the tables as each version created them, copied from the
// code history of index-db.ts (bec389a71c schema 2, ae03ec017e 3, fb7499cc58
// 4, 9f07c29e52 5, 68212414ca 6, 5bdbe4e102 7, 13f7a10956 8). The table
// definitions never changed after they were introduced; only indexes and
// added columns did, which is exactly what these fixtures vary.

const V2 = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE pair_meta (
  pair_id TEXT PRIMARY KEY,
  last_remote_poll_at INTEGER NOT NULL DEFAULT 0,
  last_full_sync_at INTEGER NOT NULL DEFAULT 0,
  root_folder_created INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE files (
  pair_id TEXT NOT NULL, remote_id TEXT NOT NULL, rel_path TEXT NOT NULL, path_key TEXT NOT NULL,
  remote_name TEXT NOT NULL, remote_folder_id TEXT, remote_size INTEGER NOT NULL,
  remote_updated_at INTEGER NOT NULL, remote_version INTEGER NOT NULL, local_size INTEGER NOT NULL,
  local_mtime_ms REAL NOT NULL, content_hash TEXT, synced_at INTEGER NOT NULL,
  PRIMARY KEY (pair_id, remote_id)
);
CREATE INDEX files_by_path ON files(pair_id, path_key);
CREATE TABLE folders (
  pair_id TEXT NOT NULL, rel_path TEXT NOT NULL, remote_id TEXT NOT NULL, remote_name TEXT NOT NULL,
  remote_parent_id TEXT, synced_at INTEGER NOT NULL, PRIMARY KEY (pair_id, rel_path)
);
CREATE TABLE file_errors (
  pair_id TEXT NOT NULL, rel_path TEXT NOT NULL, error TEXT NOT NULL,
  retry_count INTEGER NOT NULL DEFAULT 0, last_attempt_at INTEGER NOT NULL,
  permanent INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (pair_id, rel_path)
);
CREATE TABLE ops (
  id INTEGER PRIMARY KEY AUTOINCREMENT, pair_id TEXT NOT NULL, kind TEXT NOT NULL,
  payload TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX ops_pending ON ops(pair_id, state, id);
CREATE TABLE blocks (
  pair_id TEXT NOT NULL, remote_id TEXT NOT NULL, idx INTEGER NOT NULL, offset INTEGER NOT NULL,
  size INTEGER NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (pair_id, remote_id, idx)
);
CREATE INDEX blocks_by_hash ON blocks(pair_id, hash);
INSERT INTO meta VALUES ('schema_version', '2');
`;

const V3 = `
ALTER TABLE ops ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
CREATE INDEX files_by_size ON files(pair_id, local_size);
CREATE INDEX files_by_content ON files(pair_id, content_hash, local_size);
CREATE INDEX ops_by_state_updated ON ops(pair_id, state, updated_at);
UPDATE meta SET value = '3' WHERE key = 'schema_version';
`;

const V4 = `
CREATE TABLE remote_files (
  pair_id TEXT NOT NULL, remote_id TEXT NOT NULL, folder_id TEXT, name TEXT NOT NULL,
  name_nfc TEXT NOT NULL, name_key TEXT NOT NULL, rel_path TEXT, path_key TEXT,
  size INTEGER, updated_at INTEGER, version INTEGER, extra TEXT,
  fp_a INTEGER NOT NULL, fp_b INTEGER NOT NULL, gen INTEGER NOT NULL,
  PRIMARY KEY (pair_id, remote_id)
);
CREATE INDEX remote_files_by_path ON remote_files(pair_id, path_key);
CREATE INDEX remote_files_by_folder ON remote_files(pair_id, folder_id);
CREATE INDEX remote_files_unresolved ON remote_files(pair_id) WHERE rel_path IS NULL;
CREATE TABLE remote_folders (
  pair_id TEXT NOT NULL, remote_id TEXT NOT NULL, parent_id TEXT, name TEXT NOT NULL,
  file_count INTEGER NOT NULL, rel_path TEXT, path_key TEXT,
  fp_a INTEGER NOT NULL, fp_b INTEGER NOT NULL, ord INTEGER NOT NULL,
  PRIMARY KEY (pair_id, remote_id)
);
CREATE INDEX remote_folders_by_path ON remote_folders(pair_id, path_key);
CREATE TABLE remote_changes (
  pair_id TEXT NOT NULL, kind TEXT NOT NULL, remote_id TEXT NOT NULL, old_path TEXT,
  seq INTEGER NOT NULL, PRIMARY KEY (pair_id, kind, remote_id)
);
CREATE INDEX remote_changes_by_seq ON remote_changes(pair_id, seq);
UPDATE meta SET value = '4' WHERE key = 'schema_version';
`;

const V5 = `
CREATE INDEX remote_files_by_pair ON remote_files(pair_id);
UPDATE meta SET value = '5' WHERE key = 'schema_version';
`;

const V6 = `
ALTER TABLE files ADD COLUMN scan_gen INTEGER NOT NULL DEFAULT 0;
CREATE INDEX files_by_size_gen ON files(pair_id, local_size, scan_gen) WHERE content_hash IS NOT NULL;
UPDATE meta SET value = '6' WHERE key = 'schema_version';
`;

const V7 = `
CREATE TABLE held_deletions (
  pair_id TEXT NOT NULL, kind TEXT NOT NULL, remote_id TEXT NOT NULL,
  rel_path TEXT NOT NULL, path_key TEXT NOT NULL,
  PRIMARY KEY (pair_id, kind, remote_id, path_key)
);
UPDATE meta SET value = '7' WHERE key = 'schema_version';
`;

const V8 = `
DROP INDEX files_by_size_gen;
CREATE INDEX files_by_size_gen ON files(pair_id, local_size) WHERE content_hash IS NOT NULL;
UPDATE meta SET value = '8' WHERE key = 'schema_version';
`;

const STEPS: [number, string][] = [[2, V2], [3, V3], [4, V4], [5, V5], [6, V6], [7, V7], [8, V8]];

/** Rows in every table that exists at version `v` (adopted, real and 1970 files). */
function seed(db: DatabaseSync, v: number): void {
  const files = "pair_id, remote_id, rel_path, path_key, remote_name, remote_folder_id, remote_size, remote_updated_at, remote_version, local_size, local_mtime_ms, content_hash, synced_at";
  db.exec(`
    INSERT INTO pair_meta VALUES ('p', 5, 6, 1);
    INSERT INTO files (${files}) VALUES ('p', 'real', 'Dir/a.txt', 'dir/a.txt', 'a.txt', 'fo', 10, 100, 1, 10, 1234.5, 'h1', 9);
    INSERT INTO files (${files}) VALUES ('p', 'adopted', 'b.txt', 'b.txt', 'b.txt', NULL, 20, 100, 1, 20, 0, NULL, 9);
    INSERT INTO folders VALUES ('p', 'Dir', 'fo', 'Dir', NULL, 9);
    INSERT INTO file_errors VALUES ('p', 'Dir/a.txt', 'Upload failed: x', 2, 77, 0);
    INSERT INTO ops (pair_id, kind, payload, state, created_at, updated_at) VALUES ('p', 'upload', '{}', 'pending', 1, 1);
    INSERT INTO blocks VALUES ('p', 'real', 0, 0, 10, 'bh');
  `);
  if (v >= 4) {
    db.exec(`
      INSERT INTO remote_files VALUES ('p', 'real', 'fo', 'a.txt', 'a.txt', 'a.txt', 'Dir/a.txt', 'dir/a.txt', 10, 100, 1, NULL, 1, 2, 1);
      INSERT INTO remote_folders VALUES ('p', 'fo', NULL, 'Dir', 1, 'Dir', 'dir', 3, 4, 0);
      INSERT INTO remote_changes VALUES ('p', 'file', 'real', NULL, 1);
    `);
  }
  if (v >= 7) db.exec("INSERT INTO held_deletions VALUES ('p', 'file', 'real', 'Dir/a.txt', 'dir/a.txt')");
}

const TABLES = ["meta", "pair_meta", "files", "folders", "file_errors", "ops", "blocks", "remote_files", "remote_folders", "remote_changes", "held_deletions"];

function counts(db: DatabaseSync): Record<string, number> {
  const have = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name));
  const out: Record<string, number> = {};
  for (const t of TABLES) if (have.has(t)) out[t] = Number((db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n);
  return out;
}

/** Every index and column, normalised, so two files can be compared. */
function shape(path: string): { indexes: Record<string, string>; columns: Record<string, string[]> } {
  const db = new DatabaseSync(path);
  try {
    const indexes: Record<string, string> = {};
    for (const r of db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL").all() as { name: string; sql: string }[]) {
      indexes[r.name] = r.sql.replace(/\s+/g, " ").replace(/ IF NOT EXISTS/i, "").trim();
    }
    const columns: Record<string, string[]> = {};
    for (const t of TABLES) {
      const cols = (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name).sort();
      if (cols.length) columns[t] = cols;
    }
    return { indexes, columns };
  } finally {
    db.close();
  }
}

async function withDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-mig-"));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

/** A file at version `v`, seeded, built step by step as the app did. */
function buildAt(path: string, v: number): DatabaseSync {
  const db = new DatabaseSync(path);
  for (const [n, sql] of STEPS) if (n <= v) db.exec(sql);
  seed(db, v);
  return db;
}

async function freshShape(dir: string) {
  const p = join(dir, "fresh.db");
  SyncIndex.open(p).close();
  return shape(p);
}

for (const v of [2, 3, 4, 5, 6, 7, 8]) {
  test(`a schema ${v} index upgrades to the current schema with every row and index`, async () => {
    await withDir(async (dir) => {
      const want = await freshShape(dir);
      const path = join(dir, `v${v}.db`);
      const raw = buildAt(path, v);
      const before = counts(raw);
      raw.close();

      const idx = SyncIndex.open(path);
      assert.equal(idx.getMeta("schema_version"), "11");
      // Rows read back as the current code expects: the legacy mtime-0 row
      // is adopted (no onDisk), the legacy error has no kind.
      assert.equal(idx.getFileById("p", "real")?.localMtimeMs, 1234.5);
      const adopted = idx.getFileById("p", "adopted")!;
      assert.equal(adopted.localMtimeMs, 0);
      assert.equal(adopted.onDisk, undefined);
      const err = idx.getError("p", "Dir/a.txt")!;
      assert.equal(err.error, "Upload failed: x");
      assert.equal(err.kind, undefined);
      idx.close();

      const after = new DatabaseSync(path);
      const now = counts(after);
      assert.equal((after.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
      after.close();
      for (const [t, n] of Object.entries(before)) assert.equal(now[t], n, `${t} rows`);
      assert.deepEqual(shape(path), want);

      // And again: every step is idempotent on a current file.
      SyncIndex.open(path).close();
      assert.deepEqual(shape(path), want);
    });
  });
}

// A crash can land between any two autocommitted statements of the
// migration. Each case leaves a file part way through and checks the next
// open finishes it.
const CRASHES: [string, number, string][] = [
  ["after schema 8 dropped files_by_size_gen, before it was recreated", 7, "DROP INDEX files_by_size_gen;"],
  ["after schema 6 added scan_gen, before its index and version", 5, "ALTER TABLE files ADD COLUMN scan_gen INTEGER NOT NULL DEFAULT 0;"],
  ["after schema 3 added ops.attempts, before its indexes", 2, "ALTER TABLE ops ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;"],
  ["after schema 4 created remote_files only", 3, V4.split("CREATE INDEX remote_files_by_path")[0]],
  ["after schema 9 added disk_mtime_ms, before the error columns and version", 8, "ALTER TABLE files ADD COLUMN disk_mtime_ms REAL;"],
  ["after schema 9 added file_errors.kind, before kind_at", 8,
    "ALTER TABLE files ADD COLUMN disk_mtime_ms REAL; ALTER TABLE file_errors ADD COLUMN kind TEXT;"],
  ["after every schema 9 column, before the version bump", 8,
    "ALTER TABLE files ADD COLUMN disk_mtime_ms REAL; ALTER TABLE file_errors ADD COLUMN kind TEXT; ALTER TABLE file_errors ADD COLUMN kind_at INTEGER;"],
  ["after schema 10 added listed_mtime_s, before listed_sha256", 8,
    "ALTER TABLE files ADD COLUMN disk_mtime_ms REAL; ALTER TABLE file_errors ADD COLUMN kind TEXT; ALTER TABLE file_errors ADD COLUMN kind_at INTEGER; ALTER TABLE files ADD COLUMN listed_mtime_s INTEGER;"],
  ["after schema 11 added local_ctime_ms, before the version bump", 8,
    "ALTER TABLE files ADD COLUMN disk_mtime_ms REAL; ALTER TABLE file_errors ADD COLUMN kind TEXT; ALTER TABLE file_errors ADD COLUMN kind_at INTEGER; ALTER TABLE files ADD COLUMN listed_mtime_s INTEGER; ALTER TABLE files ADD COLUMN listed_sha256 TEXT; ALTER TABLE files ADD COLUMN local_ctime_ms REAL; UPDATE meta SET value = '10' WHERE key = 'schema_version';"],
];

for (const [name, v, partial] of CRASHES) {
  test(`a crash ${name}: the next open completes the upgrade`, async () => {
    await withDir(async (dir) => {
      const want = await freshShape(dir);
      const path = join(dir, "crash.db");
      const raw = buildAt(path, v);
      raw.exec(partial);
      const before = counts(raw);
      raw.close();
      const idx = SyncIndex.open(path);
      assert.equal(idx.getMeta("schema_version"), "11");
      assert.equal(idx.getFileById("p", "real")?.remoteId, "real");
      idx.close();
      assert.deepEqual(shape(path), want);
      const after = new DatabaseSync(path);
      const now = counts(after);
      after.close();
      for (const [t, n] of Object.entries(before)) assert.equal(now[t], n, `${t} rows`);
    });
  });
}

// The schema 5 build (8667960833) and every later one name their columns in
// every write and read rows with SELECT *, so a file this code wrote must
// accept their statements as they are. These are copied verbatim from that
// build. Coming back, the new columns must not lie about what the old build
// did in between.
const OLD_FILE_UPSERT = `INSERT INTO files (
    pair_id, remote_id, rel_path, path_key, remote_name, remote_folder_id,
    remote_size, remote_updated_at, remote_version, local_size, local_mtime_ms,
    content_hash, synced_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(pair_id, remote_id) DO UPDATE SET
    rel_path = excluded.rel_path, path_key = excluded.path_key, remote_name = excluded.remote_name,
    remote_folder_id = excluded.remote_folder_id, remote_size = excluded.remote_size,
    remote_updated_at = excluded.remote_updated_at, remote_version = excluded.remote_version,
    local_size = excluded.local_size, local_mtime_ms = excluded.local_mtime_ms,
    content_hash = excluded.content_hash, synced_at = excluded.synced_at`;
const OLD_ERROR_UPSERT = `INSERT INTO file_errors (pair_id, rel_path, error, retry_count, last_attempt_at, permanent)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(pair_id, rel_path) DO UPDATE SET
    error = excluded.error, retry_count = excluded.retry_count,
    last_attempt_at = excluded.last_attempt_at, permanent = excluded.permanent`;
// The schema 5 build's whole migrateSchema, run on open.
const OLD_MIGRATE = `
  CREATE INDEX IF NOT EXISTS files_by_size ON files(pair_id, local_size);
  CREATE INDEX IF NOT EXISTS files_by_content ON files(pair_id, content_hash, local_size);
  CREATE INDEX IF NOT EXISTS ops_by_state_updated ON ops(pair_id, state, updated_at);
  CREATE INDEX IF NOT EXISTS remote_files_by_pair ON remote_files(pair_id);
  CREATE INDEX IF NOT EXISTS files_by_size_gen ON files(pair_id, local_size, scan_gen) WHERE content_hash IS NOT NULL;
`;

test("a current index still works under the older builds, and their writes read back safely", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "down.db");
    const idx = SyncIndex.open(path);
    const base = {
      remoteName: "x", remoteFolderId: null, remoteSizeBytes: 10, remoteUpdatedAt: 1, remoteVersion: 1,
      localSizeBytes: 10, syncedAt: 1,
    };
    idx.upsertFile("p", { ...base, remoteId: "adopted", localPath: "adopted.txt", localMtimeMs: 0, listed: { mtimeSeconds: 7, sha256: null } });
    idx.upsertFile("p", { ...base, remoteId: "real", localPath: "real.txt", localMtimeMs: 5000, onDisk: true });
    idx.upsertFile("p", { ...base, remoteId: "y1970", localPath: "y1970.txt", localMtimeMs: 0, onDisk: true });
    idx.upsertError("p", { filePath: "e.txt", error: "Upload failed: x", retryCount: 1, lastAttemptAt: 100, permanent: false, kind: "upload" });
    idx.close();

    // The older build opens it, runs its migration and writes.
    const old = new DatabaseSync(path);
    old.exec(OLD_MIGRATE);
    const metaV = (old.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value;
    if (Number(metaV) < 5) old.exec("UPDATE meta SET value = '5' WHERE key = 'schema_version'");
    const up = old.prepare(OLD_FILE_UPSERT);
    // It downloads the adopted file (a real mtime) ...
    up.run("p", "adopted", "adopted.txt", "adopted.txt", "x", null, 10, 1, 1, 10, 7000, null, 2);
    // ... re-adopts the real file from a listing (its sentinel 0) ...
    up.run("p", "real", "real.txt", "real.txt", "x", null, 10, 1, 1, 10, 0, null, 2);
    // ... and tracks a new file it adopted.
    up.run("p", "new", "new.txt", "new.txt", "x", null, 10, 1, 1, 10, 0, null, 2);
    // It rewrites the error row with a download failure of its own.
    old.prepare(OLD_ERROR_UPSERT).run("p", "e.txt", "Download failed: HTTP 500", 2, 200, 0);
    assert.equal((old.prepare("SELECT count(*) AS n FROM files WHERE pair_id = 'p'").get() as { n: number }).n, 4);
    assert.ok(old.prepare("SELECT * FROM files WHERE pair_id = ?").all("p").length === 4);
    old.close();

    const back = SyncIndex.open(path);
    try {
      assert.equal(back.getMeta("schema_version"), "11");
      // Downloaded by the old build: a real mtime, on disk.
      assert.equal(back.getFileById("p", "adopted")?.localMtimeMs, 7000);
      assert.equal(back.getFileById("p", "adopted")?.listed, undefined);
      // Re-adopted by the old build: adopted again, never a real 1970 file.
      assert.equal(back.getFileById("p", "real")?.onDisk, undefined);
      assert.equal(back.getFileById("p", "new")?.onDisk, undefined);
      // Untouched: still the real 1970 file this code recorded.
      assert.equal(back.getFileById("p", "y1970")?.onDisk, true);
      // The old build's rewrite is not mistaken for this code's "upload".
      const e = back.getError("p", "e.txt")!;
      assert.equal(e.error, "Download failed: HTTP 500");
      assert.equal(e.kind, undefined);
    } finally {
      back.close();
    }
  });
});

test("an error kind round-trips, and a 1970 file's onDisk survives a reopen", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "rt.db");
    let idx = SyncIndex.open(path);
    idx.upsertError("p", { filePath: "a", error: "Download failed: HTTP 502", retryCount: 1, lastAttemptAt: 5, permanent: false, kind: "download" });
    idx.upsertFile("p", {
      remoteId: "r", remoteName: "a", remoteFolderId: null, remoteSizeBytes: 1, remoteUpdatedAt: 1, remoteVersion: 1,
      localPath: "a", localSizeBytes: 1, localMtimeMs: 0, onDisk: true, syncedAt: 1,
    });
    idx.close();
    idx = SyncIndex.open(path);
    try {
      assert.equal(idx.getError("p", "a")?.kind, "download");
      assert.equal(idx.getFileById("p", "r")?.onDisk, true);
      // A nonzero mtime needs no flag, so the record stays exactly as written.
      idx.upsertFile("p", { ...idx.getFileById("p", "r")!, localMtimeMs: 42, onDisk: undefined });
      assert.deepEqual(Object.keys(idx.getFileById("p", "r")!).includes("onDisk"), false);
    } finally {
      idx.close();
    }
  });
});
