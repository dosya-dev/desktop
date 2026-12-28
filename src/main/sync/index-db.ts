import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { SyncErrorKind, SyncFileError, SyncFileRecord, SyncFolderRecord } from "./types";

/**
 * The sync index: the durable "base tree" - what both sides looked like after
 * the last successful sync - plus the error ledger and (from later phases) the
 * op queue and block lists.
 *
 * This replaces one JSON blob per pair that was rewritten in full every 500
 * file operations, holding three to four copies of a multi-hundred-MB object
 * in memory each time. That design is what made a 500K-file sync fatal
 * (2026-08-20 stress test).
 *
 * THIS IS THE ONLY FILE IN THE CODEBASE THAT SPEAKS SQL. Keep it that way:
 * it is what makes a future swap of the driver (node:sqlite → better-sqlite3
 * or anything else) a one-file change behind an unchanged interface.
 *
 * node:sqlite quirks this module absorbs so callers never see them:
 *  - booleans and `undefined` CANNOT be bound (they throw); everything is
 *    mapped to 0/1 and NULL here, and mapped back on read.
 *  - an absent contentHash round-trips as an ABSENT key, not `undefined`, so
 *    records still deep-compare against the engine's in-memory shape.
 *
 * No electron imports: the caller supplies the path, which is what lets the
 * unit tests (and, later, the utility process) open one anywhere.
 */

const SCHEMA = `
PRAGMA journal_mode = WAL;
-- FULL, not NORMAL: in WAL mode NORMAL survives a process crash but not a
-- power loss, and a lost base-row write means the next cycle treats a
-- half-landed download as an unsynced local edit or, worse, a synced one.
-- Writes are already batched; FULL costs one fsync per transaction.
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;
-- The WAL is truncated back to 64 MB at each checkpoint instead of staying
-- at its high-water mark (a first listing of a big tree can grow it to GBs).
PRAGMA journal_size_limit = 67108864;

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS pair_meta (
  pair_id TEXT PRIMARY KEY,
  last_remote_poll_at INTEGER NOT NULL DEFAULT 0,
  last_full_sync_at INTEGER NOT NULL DEFAULT 0,
  root_folder_created INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS files (
  pair_id TEXT NOT NULL,
  remote_id TEXT NOT NULL,
  rel_path TEXT NOT NULL,           -- case/NFC-preserving, forward slashes
  path_key TEXT NOT NULL,           -- pathKey(rel_path): NFC + case-folded
  remote_name TEXT NOT NULL,
  remote_folder_id TEXT,
  remote_size INTEGER NOT NULL,
  remote_updated_at INTEGER NOT NULL,
  remote_version INTEGER NOT NULL,
  local_size INTEGER NOT NULL,
  local_mtime_ms REAL NOT NULL,     -- REAL: mtimeMs carries sub-ms precision
  local_ctime_ms REAL,              -- schema 11: change time at the last stat, NULL when unknown (types.ts, localCtimeMs)
  content_hash TEXT,
  synced_at INTEGER NOT NULL,
  PRIMARY KEY (pair_id, remote_id)
);
-- Deliberately NOT unique. The server can hold "Foo.txt" and "foo.txt" as two
-- files; a case-insensitive local filesystem cannot. A UNIQUE index would
-- either throw inside a write-through call (breaking sync where it currently
-- limps) or silently drop the loser's base row, which makes the two files
-- re-download over each other forever. Both rows are kept, lookups resolve to
-- the most recently synced one (mirroring the old in-memory PathIndex, where
-- the last writer won), and surfacing the collision as a real conflict is the
-- planner's job in Phase 2.
CREATE INDEX IF NOT EXISTS files_by_path ON files(pair_id, path_key);

CREATE TABLE IF NOT EXISTS folders (
  pair_id TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  remote_id TEXT NOT NULL,
  remote_name TEXT NOT NULL,
  remote_parent_id TEXT,
  synced_at INTEGER NOT NULL,
  PRIMARY KEY (pair_id, rel_path)
);

CREATE TABLE IF NOT EXISTS file_errors (
  pair_id TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  error TEXT NOT NULL,
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_attempt_at INTEGER NOT NULL,
  permanent INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (pair_id, rel_path)
);

-- Created now, used from Phase 3 (persistent op queue) and Phase 4 (blocks).
CREATE TABLE IF NOT EXISTS ops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pair_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,            -- JSON
  state TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
-- id included so "pop oldest N pending" stays a pure index walk at 500K rows
CREATE INDEX IF NOT EXISTS ops_pending ON ops(pair_id, state, id);

CREATE TABLE IF NOT EXISTS blocks (
  pair_id TEXT NOT NULL,
  remote_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  offset INTEGER NOT NULL,
  size INTEGER NOT NULL,
  hash TEXT NOT NULL,
  PRIMARY KEY (pair_id, remote_id, idx)
);
CREATE INDEX IF NOT EXISTS blocks_by_hash ON blocks(pair_id, hash);

-- Schema 8 (2026-12-28, audit S5): the multipart upload a try of a file opened
-- and did not finish. The next try of the same bytes asks the server which
-- parts it holds and sends the rest. Downgrade safe: an older app never names
-- the table and simply sends every part again, as it always did.
CREATE TABLE IF NOT EXISTS upload_sessions (
  pair_id TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  session_id TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime_ms REAL NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (pair_id, rel_path)
);
`;

/** Tables holding per-pair rows - deletePair clears every one of them. */
const PAIR_TABLES = ["files", "folders", "file_errors", "pair_meta", "ops", "blocks", "remote_files", "remote_folders", "remote_changes", "held_deletions", "upload_sessions"] as const;

/**
 * Schema 7 (2026-11-28): the exact set a held mass deletion asked about.
 *
 * Written once when the hold is created, read at confirm, cleared on any
 * decision. Confirm deletes only rows listed here that are still tracked and
 * still missing from disk, so the set can shrink but never grow. kind is
 * 'file' (remote_id set) or 'folder' (remote_id ''). Downgrade safe: an
 * older app never names the table; a newer one clears a pair's rows when
 * the pair starts, since a hold never outlives the process that made it.
 */
const HELD_SCHEMA = `
CREATE TABLE IF NOT EXISTS held_deletions (
  pair_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  remote_id TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  path_key TEXT NOT NULL,
  PRIMARY KEY (pair_id, kind, remote_id, path_key)
);
`;

export interface HeldDeletionRow {
  kind: "file" | "folder";
  remoteId: string;
  relPath: string;
  pathKey: string;
}

/**
 * Schema 4 (2026-11-27): the two-way remote listing, kept on disk instead of
 * in the poller's memory (about 400 bytes a file, plus the maps every
 * reconcile used to build on top of it).
 *
 * A CACHE, not durable state: every row can be rebuilt from one full listing,
 * which the poller takes at every start anyway. That is also what makes a
 * downgrade safe - an older app never reads or writes these tables (its
 * CREATE TABLE IF NOT EXISTS list does not name them), and when a newer app
 * comes back its first full listing overwrites and sweeps whatever it finds.
 *
 *  - remote_files: one row per listed file. rel_path / path_key are the
 *    resolved location (NFC names joined under the folder chain; path_key
 *    folds case where the disk does), NULL while the folder chain is
 *    unknown. fp_a / fp_b are the row's share of the poller's order-free
 *    fingerprint. gen marks the full listing that last saw the row, so a
 *    finished full listing can sweep what it did not see. rowid order is
 *    first-seen order, which is what the in-memory Map iterated in.
 *  - remote_folders: the folder listing, same idea. The engine keeps folders
 *    in memory too (they are few); the table is what lets the next start
 *    find them and recompute their files' paths.
 *  - remote_changes: which listed ids changed since the last reconcile
 *    consumed them, for planning only what moved (old_path for a folder
 *    whose path changed, since its files moved with it).
 */
const REMOTE_SCHEMA = `
CREATE TABLE IF NOT EXISTS remote_files (
  pair_id TEXT NOT NULL,
  remote_id TEXT NOT NULL,
  folder_id TEXT,
  name TEXT NOT NULL,
  name_nfc TEXT NOT NULL,
  name_key TEXT NOT NULL,
  rel_path TEXT,
  path_key TEXT,
  size INTEGER,
  updated_at INTEGER,
  version INTEGER,
  extra TEXT,
  fp_a INTEGER NOT NULL,
  fp_b INTEGER NOT NULL,
  gen INTEGER NOT NULL,
  PRIMARY KEY (pair_id, remote_id)
);
CREATE INDEX IF NOT EXISTS remote_files_by_path ON remote_files(pair_id, path_key);
CREATE INDEX IF NOT EXISTS remote_files_by_folder ON remote_files(pair_id, folder_id);
CREATE INDEX IF NOT EXISTS remote_files_unresolved ON remote_files(pair_id) WHERE rel_path IS NULL;
-- Schema 5: a pair's rows in rowid (listing) order without a sort. The
-- primary key leads with pair_id but orders by remote_id, so iterating a
-- pair "ORDER BY rowid" built a temp b-tree of every row (~385 MB at 1M
-- files with temp_store=MEMORY). An index on pair_id carries the rowid.
CREATE INDEX IF NOT EXISTS remote_files_by_pair ON remote_files(pair_id);
CREATE TABLE IF NOT EXISTS remote_folders (
  pair_id TEXT NOT NULL,
  remote_id TEXT NOT NULL,
  parent_id TEXT,
  name TEXT NOT NULL,
  file_count INTEGER NOT NULL,
  rel_path TEXT,
  path_key TEXT,
  fp_a INTEGER NOT NULL,
  fp_b INTEGER NOT NULL,
  ord INTEGER NOT NULL,
  PRIMARY KEY (pair_id, remote_id)
);
CREATE INDEX IF NOT EXISTS remote_folders_by_path ON remote_folders(pair_id, path_key);
CREATE TABLE IF NOT EXISTS remote_changes (
  pair_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  remote_id TEXT NOT NULL,
  old_path TEXT,
  seq INTEGER NOT NULL,
  PRIMARY KEY (pair_id, kind, remote_id)
);
CREATE INDEX IF NOT EXISTS remote_changes_by_seq ON remote_changes(pair_id, seq);
`;

/**
 * A listed remote file as the store keeps it. The fields every query needs
 * are columns; the rest of the server's object (mime type, region, source
 * mtime, anything added later) rides along verbatim in `extra`, so a row
 * turns back into exactly the object the server sent. A numeric column is
 * NULL when the server left the field out.
 */
export interface RemoteFileRow {
  remoteId: string;
  folderId: string | null;
  name: string;
  nameNfc: string;
  nameKey: string;
  relPath: string | null;
  pathKey: string | null;
  size: number | null;
  updatedAt: number | null;
  version: number | null;
  /** JSON object of every other field, or null when there are none. */
  extra: string | null;
  fpA: number;
  fpB: number;
}

export interface RemoteFolderRow {
  remoteId: string;
  parentId: string | null;
  name: string;
  fileCount: number;
  relPath: string | null;
  fpA: number;
  fpB: number;
}

export interface RemoteChange {
  kind: "file" | "folder";
  remoteId: string;
  oldPath: string | null;
  seq: number;
}

const CASE_INSENSITIVE = process.platform === "darwin" || process.platform === "win32";

/**
 * The lookup key for a relative path: NFC-normalized, and case-folded on
 * filesystems that treat "Foo.txt" and "foo.txt" as one file.
 *
 * Deliberately owned by this module rather than imported from paths.ts, for
 * two reasons. Architecturally: these keys are WRITTEN TO DISK in path_key.
 * If the shared pathKey() ever changed, every persisted key would silently
 * become unreachable - a change that needs a reindex migration, not a quiet
 * behavior shift, and the index is what has to know that. Practically: a
 * module that `node --test` loads directly cannot have value imports from
 * siblings (Node's strip-only TypeScript mode does not resolve extensionless
 * or .js specifiers to .ts files), so the index has to be a leaf to stay
 * testable at all.
 *
 * index-db.test.ts asserts this agrees with paths.ts's pathKey on a table of
 * inputs, so the two cannot diverge unnoticed - and if someone changes the
 * shared one on purpose, that red test is the reminder that a reindex is due.
 */
/** Arrays for a json_each IN list, in statements of at most `size` values. */
function* chunked<T>(xs: readonly T[], size = 10_000): Iterable<T[]> {
  for (let i = 0; i < xs.length; i += size) yield xs.slice(i, i + size);
}

export function indexPathKey(relPath: string): string {
  const nfc = relPath.normalize("NFC");
  return CASE_INSENSITIVE ? nfc.toLowerCase() : nfc;
}

type Row = Record<string, any>;

export interface FileBlock {
  idx: number;
  offset: number;
  size: number;
  /** Strong content hash of this chunk - its identity for dedup. */
  hash: string;
}

export type OpState = "pending" | "running" | "done" | "failed";

export interface QueuedOp {
  id: number;
  pairId: string;
  kind: string;
  /** The stored PlanOp. Callers cast it back to PlanOp. */
  payload: unknown;
  state: OpState;
  attempts: number;
}

export interface PairMeta {
  lastRemotePollAt: number;
  lastFullSyncAt: number;
  rootFolderCreated: boolean;
}

const EMPTY_PAIR_META: PairMeta = { lastRemotePollAt: 0, lastFullSyncAt: 0, rootFolderCreated: false };

export class SyncIndex {
  private stmts = new Map<string, StatementSync>();
  private txDepth = 0;
  // Declared explicitly rather than as a constructor parameter property:
  // `node --test` strips types without transforming, and parameter
  // properties are unsupported there.
  private db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.db = db;
  }

  static open(dbPath: string): SyncIndex {
    const db = new DatabaseSync(dbPath);
    db.exec(SCHEMA);
    const index = new SyncIndex(db);
    index.migrateSchema();
    return index;
  }

  /**
   * Additive, idempotent schema changes for databases that already exist on a
   * user's disk. CREATE TABLE IF NOT EXISTS above only helps a fresh file, so
   * anything added to an existing table has to be applied here - and has to be
   * safe to run on every single open.
   */
  private migrateSchema(): void {
    const opColumns = this.db.prepare("PRAGMA table_info(ops)").all() as Row[];
    if (!opColumns.some((c) => c.name === "attempts")) {
      this.db.exec("ALTER TABLE ops ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
    }
    // Schema 3 (2026-11-27): lookups that used to scan every row of a pair.
    //  - files_by_size: rename detection asks "which tracked files are this
    //    size?" for every untracked file in a scan window.
    //  - files_by_content: the planner's (hash, size) match for a rename,
    //    which used to walk the whole base tree once per candidate.
    //  - ops_by_state_updated: progress counts done ops touched since the
    //    run began, after every batch; without it that rescanned a week of
    //    completed rows.
    // IF NOT EXISTS keeps this idempotent on every open.
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS files_by_size ON files(pair_id, local_size);
      CREATE INDEX IF NOT EXISTS files_by_content ON files(pair_id, content_hash, local_size);
      CREATE INDEX IF NOT EXISTS ops_by_state_updated ON ops(pair_id, state, updated_at);
    `);
    // Schema 4: the remote listing tables (see REMOTE_SCHEMA).
    this.db.exec(REMOTE_SCHEMA);
    // Schema 5: remote_files_by_pair (in REMOTE_SCHEMA, so the exec above
    // created it on an existing file too).
    // Schema 6 (2026-11-28): files.scan_gen, the push scan's walk generation
    // (see stampScanGen). Additive with a default, so an older app's INSERTs
    // still work and simply leave 0 ("not seen by any walk"); its reads never
    // name the column. Coming back, a newer app bumps the pair's generation
    // past every value on disk before it trusts a stamp, so whatever an older
    // app left behind only ever reads as "not seen this walk", which costs a
    // stat at the end of the walk, never a wrong move.
    const fileColumns = this.db.prepare("PRAGMA table_info(files)").all() as Row[];
    if (!fileColumns.some((c) => c.name === "scan_gen")) {
      this.db.exec("ALTER TABLE files ADD COLUMN scan_gen INTEGER NOT NULL DEFAULT 0");
    }
    // Partial: only hashed rows can prove a rename. Schema 8 dropped
    // scan_gen from it: every walk restamps every row, and an index on the
    // stamp turned each stamp into an index rewrite too. The unseen filter
    // reads the few rows per size (at most RENAME_MAX_ROWS_PER_SIZE) instead.
    // Same name, so a schema-6 build's INDEXED BY still finds a usable index.
    const sizeIdx = this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'files_by_size_gen'").get() as Row | undefined;
    if (sizeIdx && /scan_gen/.test(String(sizeIdx.sql))) this.db.exec("DROP INDEX files_by_size_gen");
    this.db.exec("CREATE INDEX IF NOT EXISTS files_by_size_gen ON files(pair_id, local_size) WHERE content_hash IS NOT NULL");
    // Schema 7: held_deletions (see HELD_SCHEMA).
    this.db.exec(HELD_SCHEMA);
    // Schema 9 (2026-11-28), three nullable columns, each added on its own
    // and checked by name, so a crash between any two steps leaves a file
    // the next open finishes. An older app never names them; its INSERTs
    // leave NULL and its ON CONFLICT updates leave them as they were.
    //  - files.disk_mtime_ms: the mtime this app last confirmed by a real
    //    stat, NULL for a row adopted from the server listing. Only read
    //    when local_mtime_ms is 0 (see fileFromRow): 0 here as well is a
    //    real 1970 file; NULL (or a stale nonzero value an older app left
    //    when it re-adopted the row) keeps the old meaning, adopted.
    //  - file_errors.kind / kind_at: what failed, and the last_attempt_at it
    //    was written with. An older app rewriting the row changes
    //    last_attempt_at but not kind, so a kind whose kind_at no longer
    //    matches is ignored (see errorFromRow) rather than trusted.
    const fileCols9 = this.db.prepare("PRAGMA table_info(files)").all() as Row[];
    if (!fileCols9.some((c) => c.name === "disk_mtime_ms")) {
      this.db.exec("ALTER TABLE files ADD COLUMN disk_mtime_ms REAL");
    }
    const errorCols = this.db.prepare("PRAGMA table_info(file_errors)").all() as Row[];
    if (!errorCols.some((c) => c.name === "kind")) this.db.exec("ALTER TABLE file_errors ADD COLUMN kind TEXT");
    if (!errorCols.some((c) => c.name === "kind_at")) this.db.exec("ALTER TABLE file_errors ADD COLUMN kind_at INTEGER");
    // Schema 10, two nullable columns for an adopted row: the date (whole
    // seconds) and the SHA-256 the server's list gave its file (types.ts,
    // listed). Added and checked by name like the ones above, and never read
    // once local_mtime_ms is a real date, whichever version wrote that.
    if (!fileCols9.some((c) => c.name === "listed_mtime_s")) this.db.exec("ALTER TABLE files ADD COLUMN listed_mtime_s INTEGER");
    if (!fileCols9.some((c) => c.name === "listed_sha256")) this.db.exec("ALTER TABLE files ADD COLUMN listed_sha256 TEXT");
    // Schema 11 (2026-12-28), one nullable column: the file's change time at
    // the last real stat (types.ts, localCtimeMs; audit F6). NULL means
    // unknown, and a row an older app rewrites keeps whatever was there,
    // which at worst costs one hash of that file on the next scan.
    if (!fileCols9.some((c) => c.name === "local_ctime_ms")) this.db.exec("ALTER TABLE files ADD COLUMN local_ctime_ms REAL");
    if (Number(this.getMeta("schema_version") ?? "0") < 11) this.setMeta("schema_version", "11");
  }

  /**
   * Memory the connection may hold, from the resource budget. Applied at
   * open by the engine and again whenever the budget moves; SQLite takes all
   * three on a live connection. The defaults (2 MB page cache, mmap off,
   * temp tables on disk) are what an unconfigured connection gets, so these
   * only ever express a deliberate choice.
   *
   *  - cache_size is negative: SQLite reads a negative value as KiB rather
   *    than pages, so the ceiling does not depend on page_size.
   *  - mmap_size 0 turns memory mapping off (critical pressure).
   *  - temp_store MEMORY keeps sorter spill for the index's own small
   *    temporary b-trees off the disk; the page cache bounds the rest.
   */
  applyResourceLimits(limits: { cacheKiB: number; mmapBytes: number }): void {
    const cache = Math.max(256, Math.floor(Number.isFinite(limits.cacheKiB) ? limits.cacheKiB : 2048));
    const mmap = Math.max(0, Math.floor(Number.isFinite(limits.mmapBytes) ? limits.mmapBytes : 0));
    // Integers only (validated above): PRAGMA values cannot be bound.
    this.db.exec(`PRAGMA cache_size = -${cache}; PRAGMA mmap_size = ${mmap}; PRAGMA temp_store = MEMORY;`);
  }

  /** The limits SQLite actually holds now, for tests and diagnostics. */
  resourceLimits(): { cacheKiB: number; mmapBytes: number; tempStore: number } {
    const cache = Number((this.db.prepare("PRAGMA cache_size").get() as Row).cache_size);
    const mmap = Number((this.db.prepare("PRAGMA mmap_size").get() as Row).mmap_size);
    const temp = Number((this.db.prepare("PRAGMA temp_store").get() as Row).temp_store);
    return { cacheKiB: cache < 0 ? -cache : cache, mmapBytes: mmap, tempStore: temp };
  }

  /**
   * Run a transaction whose writes are a cache (the remote listing) with
   * synchronous=NORMAL, then go back to FULL. In WAL mode NORMAL skips the
   * fsync at commit; the next FULL commit (any base-row write) fsyncs the
   * WAL and with it everything before, so nothing written after this can be
   * durable while this is not. What a power cut may lose is rebuilt by the
   * first full listing after start. Inside an outer transaction it simply
   * joins it, with the outer transaction's setting.
   */
  cacheTransaction<T>(fn: () => T): T {
    return this.redoableTransaction(fn);
  }

  /**
   * Run a transaction whose writes the next scan re-derives if a power cut
   * loses them, with synchronous=NORMAL (no fsync at commit), then go back
   * to FULL. The base row of a file that was just uploaded is one: the
   * server has the bytes, and a scan that finds the file with no row hashes
   * it and adopts the copy on the server (F7: one fsync per uploaded file
   * used to be the cost of a cycle of small edits). In WAL mode the next
   * FULL commit (the pair's end-of-run meta write at the latest) fsyncs the
   * WAL and with it everything before, so nothing written after this can be
   * durable while this is not. A download's row must not go through here: a
   * lost one makes the next cycle read a landed download as a local edit.
   * Inside an outer transaction it simply joins it, with the outer
   * transaction's setting.
   */
  redoableTransaction<T>(fn: () => T): T {
    if (this.txDepth > 0) return this.transaction(fn);
    this.db.exec("PRAGMA synchronous = NORMAL");
    try {
      return this.transaction(fn);
    } finally {
      this.db.exec("PRAGMA synchronous = FULL");
    }
  }

  /** The connection's synchronous level (0 OFF, 1 NORMAL, 2 FULL). */
  synchronousLevel(): number {
    return Number((this.db.prepare("PRAGMA synchronous").get() as Row).synchronous);
  }

  /** The connection's WAL size cap in bytes (journal_size_limit). */
  journalSizeLimit(): number {
    return Number((this.db.prepare("PRAGMA journal_size_limit").get() as Row).journal_size_limit);
  }

  close(): void {
    this.stmts.clear();
    this.db.close();
  }

  /** Prepared-statement cache. Statements are reused for the connection's life. */
  private s(sql: string): StatementSync {
    let st = this.stmts.get(sql);
    if (!st) {
      st = this.db.prepare(sql);
      this.stmts.set(sql, st);
    }
    return st;
  }

  /**
   * Run `fn` inside one transaction. Nested calls JOIN the outer transaction
   * rather than failing (SQLite has no nested BEGIN) - write-through call
   * sites nest freely, and an inner throw still rolls the whole thing back.
   */
  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.txDepth++;
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch { /* connection already unwound */ }
      throw err;
    } finally {
      this.txDepth--;
    }
  }

  // ── meta ──────────────────────────────────────────────────────────

  getMeta(key: string): string | undefined {
    const row = this.s("SELECT value FROM meta WHERE key = ?").get(key) as Row | undefined;
    return row ? String(row.value) : undefined;
  }

  setMeta(key: string, value: string): void {
    this.s(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(key, value);
  }

  deleteMeta(key: string): void {
    this.s("DELETE FROM meta WHERE key = ?").run(key);
  }

  // ── files ─────────────────────────────────────────────────────────

  private static fileFromRow(r: Row): SyncFileRecord {
    const record: SyncFileRecord = {
      remoteId: String(r.remote_id),
      remoteName: String(r.remote_name),
      remoteFolderId: r.remote_folder_id == null ? null : String(r.remote_folder_id),
      remoteSizeBytes: Number(r.remote_size),
      remoteUpdatedAt: Number(r.remote_updated_at),
      remoteVersion: Number(r.remote_version),
      localPath: String(r.rel_path),
      localSizeBytes: Number(r.local_size),
      localMtimeMs: Number(r.local_mtime_ms),
      syncedAt: Number(r.synced_at),
    };
    // Absent, not undefined - see the header note on deep-comparability.
    if (r.content_hash != null) record.contentHash = String(r.content_hash);
    if (r.local_ctime_ms != null) record.localCtimeMs = Number(r.local_ctime_ms);
    // Only a 0 mtime needs telling apart (types.ts, onDisk): a real stat of
    // a 1970 file wrote 0 to both columns; an adopted row has NULL here.
    if (record.localMtimeMs === 0 && r.disk_mtime_ms != null && Number(r.disk_mtime_ms) === 0) record.onDisk = true;
    else if (record.localMtimeMs === 0 && (r.listed_mtime_s != null || r.listed_sha256 != null)) {
      record.listed = {
        mtimeSeconds: r.listed_mtime_s == null ? null : Number(r.listed_mtime_s),
        sha256: r.listed_sha256 == null ? null : String(r.listed_sha256),
      };
    }
    return record;
  }

  getFileById(pairId: string, remoteId: string): SyncFileRecord | undefined {
    const row = this.s("SELECT * FROM files WHERE pair_id = ? AND remote_id = ?").get(pairId, remoteId) as Row | undefined;
    return row ? SyncIndex.fileFromRow(row) : undefined;
  }

  /**
   * Look a file up by its relative path. Case/NFC variants collapse to one
   * key; when two remote files share a key (see the files_by_path note in the
   * schema) the most recently synced one wins, which is what the in-memory
   * PathIndex did.
   */
  getFileByPath(pairId: string, relPath: string): SyncFileRecord | undefined {
    const row = this.s(
      "SELECT * FROM files WHERE pair_id = ? AND path_key = ? ORDER BY synced_at DESC, remote_id DESC LIMIT 1",
    ).get(pairId, indexPathKey(relPath)) as Row | undefined;
    return row ? SyncIndex.fileFromRow(row) : undefined;
  }

  /** Every row at a path (case/NFC variants included), newest first. */
  listFilesAtPath(pairId: string, relPath: string): SyncFileRecord[] {
    const rows = this.s(
      "SELECT * FROM files WHERE pair_id = ? AND path_key = ? ORDER BY synced_at DESC, remote_id DESC",
    ).all(pairId, indexPathKey(relPath)) as Row[];
    return rows.map((r) => SyncIndex.fileFromRow(r));
  }

  upsertFile(pairId: string, record: SyncFileRecord): void {
    // A nonzero mtime is always a real stat; 0 is one only when the caller
    // says so. Anything else is adopted, never confirmed on disk: NULL.
    const adopted = record.localMtimeMs === 0 && record.onDisk !== true;
    this.s(`INSERT INTO files (
        pair_id, remote_id, rel_path, path_key, remote_name, remote_folder_id,
        remote_size, remote_updated_at, remote_version, local_size, local_mtime_ms,
        content_hash, synced_at, disk_mtime_ms, listed_mtime_s, listed_sha256, local_ctime_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(pair_id, remote_id) DO UPDATE SET
        rel_path = excluded.rel_path,
        path_key = excluded.path_key,
        remote_name = excluded.remote_name,
        remote_folder_id = excluded.remote_folder_id,
        remote_size = excluded.remote_size,
        remote_updated_at = excluded.remote_updated_at,
        remote_version = excluded.remote_version,
        local_size = excluded.local_size,
        local_mtime_ms = excluded.local_mtime_ms,
        content_hash = excluded.content_hash,
        synced_at = excluded.synced_at,
        disk_mtime_ms = excluded.disk_mtime_ms,
        listed_mtime_s = excluded.listed_mtime_s,
        listed_sha256 = excluded.listed_sha256,
        local_ctime_ms = excluded.local_ctime_ms`,
    ).run(
      pairId,
      record.remoteId,
      record.localPath,
      indexPathKey(record.localPath),
      record.remoteName,
      record.remoteFolderId ?? null,
      record.remoteSizeBytes,
      record.remoteUpdatedAt,
      record.remoteVersion,
      record.localSizeBytes,
      record.localMtimeMs,
      record.contentHash ?? null,
      record.syncedAt,
      adopted ? null : record.localMtimeMs,
      adopted ? record.listed?.mtimeSeconds ?? null : null,
      adopted ? record.listed?.sha256 ?? null : null,
      record.localCtimeMs ?? null,
    );
  }

  deleteFileById(pairId: string, remoteId: string): void {
    this.s("DELETE FROM files WHERE pair_id = ? AND remote_id = ?").run(pairId, remoteId);
  }

  /**
   * Forget every row that was only read from the server's listing and never
   * confirmed on this disk (see fileFromRow). Returns how many there were.
   */
  deleteUnconfirmedFiles(pairId: string): number {
    const { changes } = this.s(
      "DELETE FROM files WHERE pair_id = ? AND local_mtime_ms = 0 AND (disk_mtime_ms IS NULL OR disk_mtime_ms <> 0)",
    ).run(pairId);
    return Number(changes);
  }

  countFiles(pairId: string): number {
    const row = this.s("SELECT COUNT(*) AS n FROM files WHERE pair_id = ?").get(pairId) as Row;
    return Number(row.n);
  }

  /**
   * Tracked files strictly under a folder, as a range scan on path_key
   * (files_by_path): every key that starts with "<dir>/" sorts at or after
   * "<dir>/" and before "<dir>0", '0' being the character after '/'. A
   * folder delete used to materialize the pair's whole index to find these.
   */
  listFilesUnder(pairId: string, dirRelPath: string): SyncFileRecord[] {
    const key = indexPathKey(dirRelPath);
    const rows = this.s(
      "SELECT * FROM files WHERE pair_id = ? AND path_key >= ? AND path_key < ?",
    ).all(pairId, `${key}/`, `${key}0`) as Row[];
    return rows.map((r) => SyncIndex.fileFromRow(r));
  }

  /** Whether any base row is below `dirRelPath`. */
  hasFilesUnder(pairId: string, dirRelPath: string): boolean {
    const key = indexPathKey(dirRelPath);
    return this.s("SELECT 1 FROM files WHERE pair_id = ? AND path_key >= ? AND path_key < ? LIMIT 1").get(pairId, `${key}/`, `${key}0`) !== undefined;
  }

  /**
   * Every base row whose path_key is one of `keys`, one statement per chunk
   * (json_each), grouped as listFilesAtPath orders them: newest first.
   */
  listFilesAtPathKeys(pairId: string, keys: readonly string[]): SyncFileRecord[] {
    const out: SyncFileRecord[] = [];
    for (const chunk of chunked(keys)) {
      const rows = this.s(
        "SELECT * FROM files WHERE pair_id = ? AND path_key IN (SELECT value FROM json_each(?)) ORDER BY path_key, synced_at DESC, remote_id DESC",
      ).all(pairId, JSON.stringify(chunk)) as Row[];
      for (const r of rows) out.push(SyncIndex.fileFromRow(r));
    }
    return out;
  }

  /** The base rows of these remote ids (absent ids are simply missing). */
  getFilesByIds(pairId: string, remoteIds: readonly string[]): SyncFileRecord[] {
    const out: SyncFileRecord[] = [];
    for (const chunk of chunked(remoteIds)) {
      const rows = this.s(
        "SELECT * FROM files WHERE pair_id = ? AND remote_id IN (SELECT value FROM json_each(?))",
      ).all(pairId, JSON.stringify(chunk)) as Row[];
      for (const r of rows) out.push(SyncIndex.fileFromRow(r));
    }
    return out;
  }

  /** Tracked file paths under a folder ("" = every one of the pair), streamed. */
  *iterRelPathsUnder(pairId: string, dirRelPath: string): IterableIterator<string> {
    const st = dirRelPath === ""
      ? this.db.prepare("SELECT rel_path FROM files WHERE pair_id = ?")
      : this.db.prepare("SELECT rel_path FROM files WHERE pair_id = ? AND path_key >= ? AND path_key < ?");
    const key = indexPathKey(dirRelPath);
    const rows = dirRelPath === "" ? st.iterate(pairId) : st.iterate(pairId, `${key}/`, `${key}0`);
    for (const row of rows) yield String((row as Row).rel_path);
  }

  *iterFiles(pairId: string): IterableIterator<SyncFileRecord> {
    // Fresh statement per iterator: a cached one can't serve two live
    // iterations, and hydration may run per pair in quick succession.
    const st = this.db.prepare("SELECT * FROM files WHERE pair_id = ?");
    for (const row of st.iterate(pairId)) yield SyncIndex.fileFromRow(row as Row);
  }

  // ── folders ───────────────────────────────────────────────────────

  private static folderFromRow(r: Row): SyncFolderRecord {
    return {
      remoteId: String(r.remote_id),
      remoteName: String(r.remote_name),
      remoteParentId: r.remote_parent_id == null ? null : String(r.remote_parent_id),
      localPath: String(r.rel_path),
      syncedAt: Number(r.synced_at),
    };
  }

  getFolder(pairId: string, relPath: string): SyncFolderRecord | undefined {
    const row = this.s("SELECT * FROM folders WHERE pair_id = ? AND rel_path = ?").get(pairId, relPath) as Row | undefined;
    return row ? SyncIndex.folderFromRow(row) : undefined;
  }

  upsertFolder(pairId: string, record: SyncFolderRecord): void {
    this.s(`INSERT INTO folders (pair_id, rel_path, remote_id, remote_name, remote_parent_id, synced_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(pair_id, rel_path) DO UPDATE SET
        remote_id = excluded.remote_id,
        remote_name = excluded.remote_name,
        remote_parent_id = excluded.remote_parent_id,
        synced_at = excluded.synced_at`,
    ).run(pairId, record.localPath, record.remoteId, record.remoteName, record.remoteParentId ?? null, record.syncedAt);
  }

  deleteFolder(pairId: string, relPath: string): void {
    this.s("DELETE FROM folders WHERE pair_id = ? AND rel_path = ?").run(pairId, relPath);
  }

  /** Tracked folder paths strictly under a folder; a range scan on the primary key. */
  listFoldersUnder(pairId: string, dirRelPath: string): string[] {
    const rows = this.s(
      "SELECT rel_path FROM folders WHERE pair_id = ? AND rel_path >= ? AND rel_path < ?",
    ).all(pairId, `${dirRelPath}/`, `${dirRelPath}0`) as Row[];
    return rows.map((r) => String(r.rel_path));
  }

  *iterFolders(pairId: string): IterableIterator<SyncFolderRecord> {
    const st = this.db.prepare("SELECT * FROM folders WHERE pair_id = ?");
    for (const row of st.iterate(pairId)) yield SyncIndex.folderFromRow(row as Row);
  }

  // ── file errors ───────────────────────────────────────────────────

  private static errorFromRow(r: Row): SyncFileError {
    return {
      filePath: String(r.rel_path),
      error: String(r.error),
      retryCount: Number(r.retry_count),
      lastAttemptAt: Number(r.last_attempt_at),
      // Back to a real boolean: the retry ladder compares with === true.
      permanent: Number(r.permanent) === 1,
      // Absent unless written by this app for this very attempt (schema 9).
      ...(r.kind != null && r.kind_at != null && Number(r.kind_at) === Number(r.last_attempt_at)
        ? { kind: String(r.kind) as SyncErrorKind }
        : {}),
    };
  }

  getError(pairId: string, relPath: string): SyncFileError | undefined {
    const row = this.s("SELECT * FROM file_errors WHERE pair_id = ? AND rel_path = ?").get(pairId, relPath) as Row | undefined;
    return row ? SyncIndex.errorFromRow(row) : undefined;
  }

  upsertError(pairId: string, err: SyncFileError): void {
    this.s(`INSERT INTO file_errors (pair_id, rel_path, error, retry_count, last_attempt_at, permanent, kind, kind_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(pair_id, rel_path) DO UPDATE SET
        error = excluded.error,
        retry_count = excluded.retry_count,
        last_attempt_at = excluded.last_attempt_at,
        permanent = excluded.permanent,
        kind = excluded.kind,
        kind_at = excluded.kind_at`,
    ).run(
      pairId, err.filePath, err.error, err.retryCount, err.lastAttemptAt, err.permanent ? 1 : 0,
      err.kind ?? null, err.kind ? err.lastAttemptAt : null,
    );
  }

  clearError(pairId: string, relPath: string): void {
    this.s("DELETE FROM file_errors WHERE pair_id = ? AND rel_path = ?").run(pairId, relPath);
  }

  *iterErrors(pairId: string): IterableIterator<SyncFileError> {
    const st = this.db.prepare("SELECT * FROM file_errors WHERE pair_id = ?");
    for (const row of st.iterate(pairId)) yield SyncIndex.errorFromRow(row as Row);
  }

  /** Drop errors last attempted before `olderThanMs`. Returns rows removed. */
  pruneErrors(pairId: string, olderThanMs: number): number {
    const res = this.s("DELETE FROM file_errors WHERE pair_id = ? AND last_attempt_at < ?").run(pairId, olderThanMs);
    return Number(res.changes);
  }

  /** The TRUE number of failed files for a pair (the UI list is capped). */
  countErrors(pairId: string): number {
    const row = this.s("SELECT COUNT(*) AS n FROM file_errors WHERE pair_id = ?").get(pairId) as Row;
    return Number(row.n);
  }

  /** Newest attempt first, at most `limit` rows - what the Sync page shows. */
  listErrors(pairId: string, limit: number): SyncFileError[] {
    const rows = this.s(
      "SELECT * FROM file_errors WHERE pair_id = ? ORDER BY last_attempt_at DESC, rel_path ASC LIMIT ?",
    ).all(pairId, limit) as Row[];
    return rows.map((r) => SyncIndex.errorFromRow(r));
  }

  /**
   * Put every failed file back on the retry ladder, permanent ones included.
   * The rows stay (so the UI keeps showing them until they succeed and the
   * executor clears them); only the counters that make the executors skip a
   * file are reset. Returns rows touched.
   */
  resetErrorsForRetry(pairId: string): number {
    const res = this.s("UPDATE file_errors SET retry_count = 0, permanent = 0 WHERE pair_id = ?").run(pairId);
    return Number(res.changes);
  }

  /** Drop the whole ledger for a pair ("Clear" on the Sync page). Returns rows removed. */
  clearErrors(pairId: string): number {
    const res = this.s("DELETE FROM file_errors WHERE pair_id = ?").run(pairId);
    return Number(res.changes);
  }

  // ── pair meta ─────────────────────────────────────────────────────

  getPairMeta(pairId: string): PairMeta {
    const row = this.s("SELECT * FROM pair_meta WHERE pair_id = ?").get(pairId) as Row | undefined;
    if (!row) return { ...EMPTY_PAIR_META };
    return {
      lastRemotePollAt: Number(row.last_remote_poll_at),
      lastFullSyncAt: Number(row.last_full_sync_at),
      rootFolderCreated: Number(row.root_folder_created) === 1,
    };
  }

  setPairMeta(pairId: string, meta: Partial<PairMeta>): void {
    const next = { ...this.getPairMeta(pairId), ...meta };
    this.s(`INSERT INTO pair_meta (pair_id, last_remote_poll_at, last_full_sync_at, root_folder_created)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(pair_id) DO UPDATE SET
        last_remote_poll_at = excluded.last_remote_poll_at,
        last_full_sync_at = excluded.last_full_sync_at,
        root_folder_created = excluded.root_folder_created`,
    ).run(pairId, next.lastRemotePollAt, next.lastFullSyncAt, next.rootFolderCreated ? 1 : 0);
  }

  // ── ops queue ─────────────────────────────────────────────────────
  //
  // Planned work is persisted rather than held in an array, so a crash or a
  // quit resumes where it stopped instead of re-walking the tree to reach the
  // same conclusions. The state machine is deliberately tiny:
  //
  //   pending --pop--> running --complete--> done --sweep--> (gone)
  //                       |
  //                       +--fail(transient)--> pending (attempts + 1)
  //                       +--fail(permanent)--> failed (kept for the user)

  private static opFromRow(r: Row): QueuedOp {
    let payload: unknown = null;
    try { payload = JSON.parse(String(r.payload)); } catch { payload = null; }
    return {
      id: Number(r.id),
      pairId: String(r.pair_id),
      kind: String(r.kind),
      payload,
      state: String(r.state) as OpState,
      attempts: Number(r.attempts ?? 0),
    };
  }

  /** Append work. Returns how many rows were written. */
  enqueueOps(pairId: string, ops: { kind: string; payload: unknown }[], now: number): number {
    if (ops.length === 0) return 0;
    const insert = this.s(
      `INSERT INTO ops (pair_id, kind, payload, state, created_at, updated_at, attempts)
       VALUES (?, ?, ?, 'pending', ?, ?, 0)`,
    );
    this.transaction(() => {
      for (const op of ops) insert.run(pairId, op.kind, JSON.stringify(op.payload), now, now);
    });
    return ops.length;
  }

  /**
   * Claim up to `limit` of the oldest pending ops, marking them running in the
   * same transaction as the read - so two consumers can never take the same
   * row.
   */
  popPendingOps(pairId: string, limit: number, now: number): QueuedOp[] {
    return this.transaction(() => {
      const rows = this.s(
        `SELECT * FROM ops WHERE pair_id = ? AND state = 'pending' ORDER BY id LIMIT ?`,
      ).all(pairId, limit) as Row[];
      if (rows.length === 0) return [];
      const claim = this.s("UPDATE ops SET state = 'running', updated_at = ? WHERE id = ?");
      for (const row of rows) claim.run(now, Number(row.id));
      return rows.map((r) => SyncIndex.opFromRow({ ...r, state: "running" }));
    });
  }

  /**
   * Mark an op done, optionally performing the index mutation it represents in
   * the SAME transaction. `mutate` runs FIRST: if it throws, nothing is
   * written and the op stays running, because an op marked done whose effect
   * never landed is how an engine comes to believe it uploaded a file it did
   * not (invariant I2).
   */
  completeOp(id: number, now: number, mutate?: () => void): void {
    this.transaction(() => {
      mutate?.();
      this.s("UPDATE ops SET state = 'done', updated_at = ? WHERE id = ?").run(now, id);
    });
  }

  /** Transient failures go back in the queue; permanent ones are kept, visible. */
  failOp(id: number, now: number, permanent: boolean): void {
    this.s(
      `UPDATE ops SET state = ?, attempts = attempts + 1, updated_at = ? WHERE id = ?`,
    ).run(permanent ? "failed" : "pending", now, id);
  }

  /**
   * Count ops in a state. `sinceMs` bounds it to rows last touched at or
   * after that time, which is how progress for the CURRENT run is counted
   * without completed rows from previous runs (kept for a week) inflating it.
   */
  countOpsByState(pairId: string, state: OpState, sinceMs?: number): number {
    const row = sinceMs === undefined
      ? this.s("SELECT COUNT(*) AS n FROM ops WHERE pair_id = ? AND state = ?").get(pairId, state) as Row
      : this.s("SELECT COUNT(*) AS n FROM ops WHERE pair_id = ? AND state = ? AND updated_at >= ?").get(pairId, state, sinceMs) as Row;
    return Number(row.n);
  }

  /**
   * Crash recovery: anything left running belongs to a process that is gone.
   * Returns it to the queue. Returns how many were re-queued.
   */
  resetRunningOps(pairId: string, now: number): number {
    const res = this.s(
      "UPDATE ops SET state = 'pending', updated_at = ? WHERE pair_id = ? AND state = 'running'",
    ).run(now, pairId);
    return Number(res.changes);
  }

  /**
   * Retention: completed rows are kept briefly for resume clarity, then
   * dropped, by age and by count (the newest `keepPerPair` per pair). One
   * pair at a time so every statement is a range on ops_by_state_updated;
   * without pair_id the age delete scanned the whole table. Pairs are
   * found by seeking the index (one lookup per pair), not by a scan.
   */
  sweepDoneOps(olderThanMs: number, keepPerPair = 50_000): number {
    let removed = 0;
    let pair: string | null = String((this.s("SELECT MIN(pair_id) AS p FROM ops").get() as Row).p ?? "") || null;
    while (pair !== null) {
      removed += Number(this.s("DELETE FROM ops WHERE pair_id = ? AND state = 'done' AND updated_at < ?").run(pair, olderThanMs).changes);
      const cutoff = this.s(
        "SELECT updated_at FROM ops WHERE pair_id = ? AND state = 'done' ORDER BY updated_at DESC LIMIT 1 OFFSET ?",
      ).get(pair, keepPerPair) as Row | undefined;
      if (cutoff) {
        removed += Number(this.s("DELETE FROM ops WHERE pair_id = ? AND state = 'done' AND updated_at <= ?").run(pair, Number(cutoff.updated_at)).changes);
      }
      const next = (this.s("SELECT MIN(pair_id) AS p FROM ops WHERE pair_id > ?").get(pair) as Row).p;
      pair = next === null || next === undefined ? null : String(next);
    }
    return removed;
  }

  /** The query plan of the sweep's age delete, for the test that keeps it indexed. */
  explainDoneSweep(): string {
    const rows = this.db.prepare("EXPLAIN QUERY PLAN DELETE FROM ops WHERE pair_id = ? AND state = 'done' AND updated_at < ?").all("p", 0) as Row[];
    return rows.map((r) => String(r.detail)).join(" | ");
  }

  // ── blocks (content-defined chunks) ───────────────────────────────
  //
  // A file's chunk list is what lets an edit to a huge file cost only the
  // changed chunks instead of the whole thing, and what lets the engine ask
  // "do we already have this content" without walking anything.

  /** Replace a file's chunk list. Replace, not append: a re-chunked file that
   *  shrank must not keep a stale tail that a delta upload would reference. */
  setBlocks(pairId: string, remoteId: string, blocks: FileBlock[]): void {
    this.transaction(() => {
      this.s("DELETE FROM blocks WHERE pair_id = ? AND remote_id = ?").run(pairId, remoteId);
      if (blocks.length === 0) return;
      const insert = this.s(
        "INSERT INTO blocks (pair_id, remote_id, idx, offset, size, hash) VALUES (?, ?, ?, ?, ?, ?)",
      );
      for (const b of blocks) insert.run(pairId, remoteId, b.idx, b.offset, b.size, b.hash);
    });
  }

  getBlocks(pairId: string, remoteId: string): FileBlock[] {
    const rows = this.s(
      "SELECT idx, offset, size, hash FROM blocks WHERE pair_id = ? AND remote_id = ? ORDER BY idx",
    ).all(pairId, remoteId) as Row[];
    return rows.map((r) => ({
      idx: Number(r.idx), offset: Number(r.offset), size: Number(r.size), hash: String(r.hash),
    }));
  }

  countBlocks(pairId: string): number {
    const row = this.s("SELECT COUNT(*) AS n FROM blocks WHERE pair_id = ?").get(pairId) as Row;
    return Number(row.n);
  }

  /**
   * Files whose whole-file content hash AND size both match. Size is a cheap
   * guard so a hash collision is never taken as identity on its own, and it
   * is a field the scanner already has for free.
   *
   * A record with no stored hash never matches: NULL must not read as
   * "matches anything", or unrelated files would be treated as moves.
   */
  /**
   * Files recorded at exactly this size. The cheap first pass of rename
   * detection: size comes free from the scan, so it narrows the set that has
   * to be hashed down to a handful.
   */
  findFilesBySize(pairId: string, sizeBytes: number): SyncFileRecord[] {
    const rows = this.s("SELECT * FROM files WHERE pair_id = ? AND local_size = ?").all(pairId, sizeBytes) as Row[];
    return rows.map((r) => SyncIndex.fileFromRow(r));
  }

  /**
   * Tracked files of exactly this size that carry a content hash - the only
   * ones a rename can be proven against - at most `limit` of them (callers
   * ask for one more than they will use, to learn that a size is too common
   * to be worth matching). Served by files_by_size.
   */
  // ── push scan generations (rename detection) ──────────────────────
  //
  // A push scan that walks the whole tree stamps every tracked row whose
  // path it found with the walk's generation. At the end of a COMPLETE walk
  // a row not stamped is not at its path: rename detection pairs those with
  // the walk's new files by (size, hash) with one indexed query instead of a
  // stat per tracked file.

  /** A fresh generation for a walk of this pair, above every stamp on disk. */
  nextScanGen(pairId: string): number {
    const key = `scan_gen:${pairId}`;
    const raw = this.getMeta(key);
    const stored = Number(raw ?? "0");
    // The counter lives in the same file as the stamps, and every stamp was
    // written under a generation this counter handed out, so it is trusted
    // as is. Only when it is missing (never set, or removed by hand) are the
    // stamps on disk read, once, to start above all of them: that read
    // walks every row of the pair, which a walk per scan used to pay.
    let next: number;
    if (raw !== undefined && Number.isSafeInteger(stored) && stored >= 0) {
      next = stored + 1;
    } else {
      const onDisk = Number((this.s("SELECT max(scan_gen) AS g FROM files WHERE pair_id = ?").get(pairId) as Row | undefined)?.g ?? 0);
      next = (Number.isSafeInteger(onDisk) ? onDisk : 0) + 1;
    }
    this.setMeta(key, String(next));
    return next;
  }

  /**
   * Stamp the rows at these path keys as seen by walk `gen` and return every
   * row at them, by key, newest first (getFileByPath's row is [0]). One
   * UPDATE ... RETURNING per chunk plus one SELECT for rows this walk had
   * already stamped: a window's files cost two statements, not one lookup
   * per file per consumer (the stamp, the rename-candidate check and the
   * planner each used to look every path up again).
   */
  stampScanGenRows(pairId: string, keys: readonly string[], gen: number): Map<string, SyncFileRecord[]> {
    const out = new Map<string, SyncFileRecord[]>();
    const put = (r: Row): void => {
      const rec = SyncIndex.fileFromRow(r);
      const k = String(r.path_key);
      const list = out.get(k);
      if (list) list.push(rec); else out.set(k, [rec]);
    };
    const pathKeys = keys.map(indexPathKey);
    this.cacheTransaction(() => {
      for (const chunk of chunked(pathKeys)) {
        const json = JSON.stringify(chunk);
        for (const r of this.s(
          "UPDATE files SET scan_gen = ? WHERE pair_id = ? AND path_key IN (SELECT value FROM json_each(?)) AND scan_gen <> ? RETURNING *",
        ).all(gen, pairId, json, gen) as Row[]) put(r);
        for (const r of this.s(
          "SELECT * FROM files WHERE pair_id = ? AND path_key IN (SELECT value FROM json_each(?)) AND scan_gen = ?",
        ).all(pairId, json, gen) as Row[]) {
          if (!out.get(String(r.path_key))?.some((x) => x.remoteId === String(r.remote_id))) put(r);
        }
      }
    });
    for (const list of out.values()) {
      if (list.length > 1) {
        list.sort((a, b) => (a.syncedAt !== b.syncedAt ? b.syncedAt - a.syncedAt : a.remoteId < b.remoteId ? 1 : a.remoteId > b.remoteId ? -1 : 0));
      }
    }
    return out;
  }

  /** Stamp the rows at these paths as seen by walk `gen` (one transaction). */
  stampScanGen(pairId: string, relPaths: Iterable<string>, gen: number): void {
    const st = this.s("UPDATE files SET scan_gen = ? WHERE pair_id = ? AND path_key = ? AND scan_gen <> ?");
    // A lost stamp only reads as "not seen" (one stat at the end of the
    // walk), so these commit without an fsync of their own.
    this.cacheTransaction(() => {
      for (const rel of relPaths) st.run(gen, pairId, indexPathKey(rel), gen);
    });
  }

  /** Hashed rows of this size, counted up to `limit`. */
  countHashedFilesBySize(pairId: string, sizeBytes: number, limit: number): number {
    const row = this.s(
      // INDEXED BY: left to itself the planner takes files_by_content for
      // "content_hash IS NOT NULL" and walks every hashed row of the pair.
      // The partial index holds hashed rows only, so this is index-only.
      "SELECT count(*) AS n FROM (SELECT 1 FROM files INDEXED BY files_by_size_gen WHERE pair_id = ? AND local_size = ? AND content_hash IS NOT NULL LIMIT ?)",
    ).get(pairId, sizeBytes, limit) as Row;
    return Number(row.n);
  }

  /** Hashed rows of this size the walk `gen` did not see, up to `limit`. */
  countUnseenHashedFilesBySize(pairId: string, sizeBytes: number, gen: number, limit: number): number {
    const row = this.s(
      "SELECT count(*) AS n FROM (SELECT 1 FROM files INDEXED BY files_by_size_gen WHERE pair_id = ? AND local_size = ? AND scan_gen < ? AND content_hash IS NOT NULL LIMIT ?)",
    ).get(pairId, sizeBytes, gen, limit) as Row;
    return Number(row.n);
  }

  /** Rows with this (hash, size) the walk `gen` did not see. */
  findUnseenFilesByContent(pairId: string, contentHash: string, sizeBytes: number, gen: number): SyncFileRecord[] {
    const rows = this.s(
      "SELECT * FROM files INDEXED BY files_by_content WHERE pair_id = ? AND content_hash = ? AND local_size = ? AND scan_gen < ?",
    ).all(pairId, contentHash, sizeBytes, gen) as Row[];
    return rows.map((r) => SyncIndex.fileFromRow(r));
  }

  findHashedFilesBySize(pairId: string, sizeBytes: number, limit: number): SyncFileRecord[] {
    const rows = this.s(
      "SELECT * FROM files WHERE pair_id = ? AND local_size = ? AND content_hash IS NOT NULL LIMIT ?",
    ).all(pairId, sizeBytes, limit) as Row[];
    return rows.map((r) => SyncIndex.fileFromRow(r));
  }

  /**
   * Tracked files with no content hash yet. These are files synced before
   * hashing was universal: they never re-upload, so without a deliberate
   * backfill they would keep a NULL hash forever and could never participate
   * in dedup or rename detection. A row never confirmed on this disk (see
   * fileFromRow) describes no file here, so there is nothing to hash for it.
   */
  findFilesWithoutHash(pairId: string, limit: number): SyncFileRecord[] {
    const rows = this.s(
      `SELECT * FROM files WHERE pair_id = ? AND content_hash IS NULL AND (local_mtime_ms <> 0 OR disk_mtime_ms = 0)
       ORDER BY remote_id LIMIT ?`,
    ).all(pairId, limit) as Row[];
    return rows.map((r) => SyncIndex.fileFromRow(r));
  }

  countFilesWithoutHash(pairId: string): number {
    const row = this.s(
      "SELECT COUNT(*) AS n FROM files WHERE pair_id = ? AND content_hash IS NULL AND (local_mtime_ms <> 0 OR disk_mtime_ms = 0)",
    ).get(pairId) as Row;
    return Number(row.n);
  }

  findFilesByContentHash(pairId: string, contentHash: string, sizeBytes: number): SyncFileRecord[] {
    const rows = this.s(
      "SELECT * FROM files WHERE pair_id = ? AND content_hash IS NOT NULL AND content_hash = ? AND local_size = ?",
    ).all(pairId, contentHash, sizeBytes) as Row[];
    return rows.map((r) => SyncIndex.fileFromRow(r));
  }

  // ── remote listing (two-way) ──────────────────────────────────────
  //
  // Storage only. What a row MEANS (paths, fingerprints, sweeping) is
  // remote-store.ts's business; this section just reads and writes rows.

  private static remoteFileFromRow(r: Row): RemoteFileRow {
    const num = (v: unknown): number | null => (v == null ? null : Number(v));
    return {
      remoteId: String(r.remote_id),
      folderId: r.folder_id == null ? null : String(r.folder_id),
      name: String(r.name),
      nameNfc: String(r.name_nfc),
      nameKey: String(r.name_key),
      relPath: r.rel_path == null ? null : String(r.rel_path),
      pathKey: r.path_key == null ? null : String(r.path_key),
      size: num(r.size),
      updatedAt: num(r.updated_at),
      version: num(r.version),
      extra: r.extra == null ? null : String(r.extra),
      fpA: Number(r.fp_a),
      fpB: Number(r.fp_b),
    };
  }

  getRemoteFile(pairId: string, remoteId: string): RemoteFileRow | undefined {
    const row = this.s("SELECT * FROM remote_files WHERE pair_id = ? AND remote_id = ?").get(pairId, remoteId) as Row | undefined;
    return row ? SyncIndex.remoteFileFromRow(row) : undefined;
  }

  remoteFilePath(pairId: string, remoteId: string): { relPath: string | null } | undefined {
    const row = this.s("SELECT rel_path FROM remote_files WHERE pair_id = ? AND remote_id = ?").get(pairId, remoteId) as Row | undefined;
    return row ? { relPath: row.rel_path == null ? null : String(row.rel_path) } : undefined;
  }

  /** Insert a row only if the id is new; true when it was inserted. */
  insertRemoteFileIfAbsent(pairId: string, row: RemoteFileRow, gen: number): boolean {
    const res = this.s(`INSERT OR IGNORE INTO remote_files (
        pair_id, remote_id, folder_id, name, name_nfc, name_key, rel_path, path_key, size, updated_at, version,
        extra, fp_a, fp_b, gen
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      pairId, row.remoteId, row.folderId, row.name, row.nameNfc, row.nameKey, row.relPath, row.pathKey,
      row.size, row.updatedAt, row.version, row.extra, row.fpA, row.fpB, gen,
    );
    if (Number(res.changes) === 1) this.remotePathsChanged();
    return Number(res.changes) === 1;
  }

  hasRemoteFile(pairId: string, remoteId: string): boolean {
    return this.s("SELECT 1 AS x FROM remote_files WHERE pair_id = ? AND remote_id = ?").get(pairId, remoteId) !== undefined;
  }

  /** Listed files at any of these path keys, by key then rowid (remoteFilesAtKey's order per key). */
  remoteFilesAtKeys(pairId: string, keys: readonly string[]): RemoteFileRow[] {
    const out: RemoteFileRow[] = [];
    for (const chunk of chunked(keys)) {
      const rows = this.s(
        "SELECT * FROM remote_files WHERE pair_id = ? AND path_key IN (SELECT value FROM json_each(?)) ORDER BY path_key, rowid",
      ).all(pairId, JSON.stringify(chunk)) as Row[];
      for (const r of rows) out.push(SyncIndex.remoteFileFromRow(r));
    }
    return out;
  }

  /** The listed rows of these remote ids (absent ids are simply missing). */
  getRemoteFilesByIds(pairId: string, remoteIds: readonly string[]): RemoteFileRow[] {
    const out: RemoteFileRow[] = [];
    for (const chunk of chunked(remoteIds)) {
      const rows = this.s(
        "SELECT * FROM remote_files WHERE pair_id = ? AND remote_id IN (SELECT value FROM json_each(?))",
      ).all(pairId, JSON.stringify(chunk)) as Row[];
      for (const r of rows) out.push(SyncIndex.remoteFileFromRow(r));
    }
    return out;
  }

  /** Listed files at a resolved path key (normally zero or one). */
  remoteFilesAtKey(pairId: string, pathKey: string): RemoteFileRow[] {
    const rows = this.s("SELECT * FROM remote_files WHERE pair_id = ? AND path_key = ? ORDER BY rowid").all(pairId, pathKey) as Row[];
    return rows.map((r) => SyncIndex.remoteFileFromRow(r));
  }

  /**
   * One page of the listed files whose base row is missing or out of step
   * (updated_at, size or path differ): what a pull pass downloads or renames.
   * Paged by rowid (listing order) so the caller can write base rows between
   * pages; each page is evaluated against the base as it is when the page is
   * read.
   */
  remoteFilesOutOfStepPage(pairId: string, afterRowid: number, limit: number): { rowid: number; row: RemoteFileRow }[] {
    const rows = this.s(`SELECT r.rowid AS rid, r.* FROM remote_files r
        LEFT JOIN files f ON f.pair_id = r.pair_id AND f.remote_id = r.remote_id
        WHERE r.pair_id = ? AND r.rowid > ?
          AND (f.remote_id IS NULL OR f.remote_updated_at IS NOT r.updated_at OR f.remote_size IS NOT r.size
            OR (r.path_key IS NOT NULL AND r.path_key IS NOT f.path_key))
        ORDER BY r.rowid LIMIT ?`).all(pairId, afterRowid, limit) as Row[];
    return rows.map((r) => ({ rowid: Number(r.rid), row: SyncIndex.remoteFileFromRow(r) }));
  }

  countFilesNotListed(pairId: string): number {
    return Number((this.s(`SELECT count(*) AS n FROM files f WHERE f.pair_id = ?
        AND NOT EXISTS (SELECT 1 FROM remote_files r WHERE r.pair_id = f.pair_id AND r.remote_id = f.remote_id)`).get(pairId) as Row).n);
  }

  /** filesNotListed a page at a time, by base rowid (rows dropped between pages are simply gone). */
  filesNotListedPage(pairId: string, afterRowid: number, limit: number): { rowid: number; record: SyncFileRecord }[] {
    const rows = this.s(`SELECT f.rowid AS rid, f.* FROM files f WHERE f.rowid > ? AND +f.pair_id = ?
        AND NOT EXISTS (SELECT 1 FROM remote_files r WHERE r.pair_id = f.pair_id AND r.remote_id = f.remote_id)
        ORDER BY f.rowid LIMIT ?`).all(afterRowid, pairId, limit) as Row[];
    return rows.map((r) => ({ rowid: Number(r.rid), record: SyncIndex.fileFromRow(r) }));
  }

  /** Base rows of a pair whose remote id is not in its stored listing. */
  filesNotListed(pairId: string): SyncFileRecord[] {
    const rows = this.s(`SELECT f.* FROM files f WHERE f.pair_id = ?
        AND NOT EXISTS (SELECT 1 FROM remote_files r WHERE r.pair_id = f.pair_id AND r.remote_id = f.remote_id)`).all(pairId) as Row[];
    return rows.map((r) => SyncIndex.fileFromRow(r));
  }

  /** Resolved paths of listed files under a folder key ("" = all), streamed. */
  *iterRemoteRelPathsUnderKey(pairId: string, dirKey: string): IterableIterator<string> {
    const st = dirKey === ""
      ? this.db.prepare("SELECT rel_path FROM remote_files WHERE pair_id = ? AND rel_path IS NOT NULL")
      : this.db.prepare("SELECT rel_path FROM remote_files WHERE pair_id = ? AND path_key >= ? AND path_key < ?");
    const rows = dirKey === "" ? st.iterate(pairId) : st.iterate(pairId, `${dirKey}/`, `${dirKey}0`);
    for (const row of rows) yield String((row as Row).rel_path);
  }

  /** Every listed file, in first-seen order, streamed. */
  *iterRemoteFiles(pairId: string): IterableIterator<RemoteFileRow> {
    const st = this.db.prepare("SELECT * FROM remote_files WHERE pair_id = ? ORDER BY rowid");
    for (const row of st.iterate(pairId)) yield SyncIndex.remoteFileFromRow(row as Row);
  }

  /** Listed files whose folder chain is not resolved (rel_path NULL). */
  *iterUnresolvedRemoteFiles(pairId: string): IterableIterator<RemoteFileRow> {
    // INDEXED BY: left alone the planner scans the pair through
    // remote_files_by_pair and filters every row; the partial index holds
    // only the unresolved rows (normally none), already in rowid order.
    const st = this.db.prepare("SELECT * FROM remote_files INDEXED BY remote_files_unresolved WHERE pair_id = ? AND rel_path IS NULL ORDER BY rowid");
    for (const row of st.iterate(pairId)) yield SyncIndex.remoteFileFromRow(row as Row);
  }

  /** Listed files directly in one folder. */
  remoteFilesInFolder(pairId: string, folderId: string): RemoteFileRow[] {
    const rows = this.s("SELECT * FROM remote_files WHERE pair_id = ? AND folder_id = ? ORDER BY rowid").all(pairId, folderId) as Row[];
    return rows.map((r) => SyncIndex.remoteFileFromRow(r));
  }

  /**
   * Listed files strictly under a resolved folder path key (range scan).
   * In index order: by path_key, then rowid within a key (the index's own
   * tail), so per key it is remoteFilesAtKey's order without a sort.
   */
  remoteFilesUnderKey(pairId: string, dirKey: string): RemoteFileRow[] {
    const rows = this.s(
      "SELECT * FROM remote_files WHERE pair_id = ? AND path_key >= ? AND path_key < ?",
    ).all(pairId, `${dirKey}/`, `${dirKey}0`) as Row[];
    return rows.map((r) => SyncIndex.remoteFileFromRow(r));
  }

  /**
   * Bumped by every write that can change which listed file sits at which
   * path_key (insert, rewrite, delete, sweep, folder re-point, clear). A
   * rolled-back write still bumps it, which only costs a recompute.
   */
  private remotePathSeq = 0;
  private collidingCache = new Map<string, { seq: number; keys: string[] }>();
  private remotePathsChanged(): void { this.remotePathSeq++; }

  /**
   * Resolved path keys held by more than one listed file. A GROUP BY over
   * the pair's whole listing, run by every two-way plan; cached until a
   * write moves a path_key (a cycle with only local changes reuses it).
   */
  collidingRemoteKeys(pairId: string): string[] {
    const hit = this.collidingCache.get(pairId);
    if (hit && hit.seq === this.remotePathSeq) return hit.keys;
    const rows = this.s(
      "SELECT path_key FROM remote_files WHERE pair_id = ? AND path_key IS NOT NULL GROUP BY path_key HAVING COUNT(*) > 1",
    ).all(pairId) as Row[];
    const keys = rows.map((r) => String(r.path_key));
    this.collidingCache.set(pairId, { seq: this.remotePathSeq, keys });
    return keys;
  }

  /** Count and sums the snapshot endpoint's summary=1 reports, over the stored listing. */
  remoteAggregates(pairId: string): { fileCount: number; sumUpdatedAt: number; sumVersion: number } {
    const r = this.s(
      "SELECT COUNT(*) AS n, COALESCE(SUM(updated_at), 0) AS u, COALESCE(SUM(version), 0) AS v FROM remote_files WHERE pair_id = ?",
    ).get(pairId) as Row;
    return { fileCount: Number(r.n), sumUpdatedAt: Number(r.u), sumVersion: Number(r.v) };
  }

  countRemoteFiles(pairId: string): number {
    return Number((this.s("SELECT COUNT(*) AS n FROM remote_files WHERE pair_id = ?").get(pairId) as Row).n);
  }

  /** The sum of every row's fingerprint lanes (callers reduce mod 2^32). */
  remoteFingerprintSums(pairId: string): { files: { a: number; b: number; n: number }; folders: { a: number; b: number; n: number } } {
    const f = this.s("SELECT COALESCE(SUM(fp_a), 0) AS a, COALESCE(SUM(fp_b), 0) AS b, COUNT(*) AS n FROM remote_files WHERE pair_id = ?").get(pairId) as Row;
    const d = this.s("SELECT COALESCE(SUM(fp_a), 0) AS a, COALESCE(SUM(fp_b), 0) AS b, COUNT(*) AS n FROM remote_folders WHERE pair_id = ?").get(pairId) as Row;
    return {
      files: { a: Number(f.a), b: Number(f.b), n: Number(f.n) },
      folders: { a: Number(d.a), b: Number(d.b), n: Number(d.n) },
    };
  }

  /**
   * A full listing re-saw this row unchanged: stamp it with the listing's
   * generation and report true. False when the row is missing or differs in
   * any column, and the caller must write it whole.
   */
  touchRemoteFileIfSame(pairId: string, row: RemoteFileRow, gen: number): boolean {
    const res = this.s(`UPDATE remote_files SET gen = ?
      WHERE pair_id = ? AND remote_id = ? AND folder_id IS ? AND name = ? AND size IS ? AND updated_at IS ?
        AND version IS ? AND extra IS ?`,
    ).run(gen, pairId, row.remoteId, row.folderId, row.name, row.size, row.updatedAt, row.version, row.extra);
    return Number(res.changes) === 1;
  }

  upsertRemoteFile(pairId: string, row: RemoteFileRow, gen: number): void {
    this.s(`INSERT INTO remote_files (
        pair_id, remote_id, folder_id, name, name_nfc, name_key, rel_path, path_key, size, updated_at, version,
        extra, fp_a, fp_b, gen
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(pair_id, remote_id) DO UPDATE SET
        folder_id = excluded.folder_id, name = excluded.name, name_nfc = excluded.name_nfc,
        name_key = excluded.name_key, rel_path = excluded.rel_path, path_key = excluded.path_key,
        size = excluded.size, updated_at = excluded.updated_at, version = excluded.version,
        extra = excluded.extra, fp_a = excluded.fp_a, fp_b = excluded.fp_b, gen = excluded.gen`,
    ).run(
      pairId, row.remoteId, row.folderId, row.name, row.nameNfc, row.nameKey, row.relPath, row.pathKey,
      row.size, row.updatedAt, row.version, row.extra, row.fpA, row.fpB, gen,
    );
    this.remotePathsChanged();
  }

  deleteRemoteFile(pairId: string, remoteId: string): void {
    this.s("DELETE FROM remote_files WHERE pair_id = ? AND remote_id = ?").run(pairId, remoteId);
    this.remotePathsChanged();
  }

  /** Ids of rows a full listing did not see (gen older than `gen`). */
  staleRemoteFileIds(pairId: string, gen: number): string[] {
    const rows = this.s("SELECT remote_id FROM remote_files WHERE pair_id = ? AND gen < ?").all(pairId, gen) as Row[];
    return rows.map((r) => String(r.remote_id));
  }

  deleteStaleRemoteFiles(pairId: string, gen: number): number {
    this.remotePathsChanged();
    return Number(this.s("DELETE FROM remote_files WHERE pair_id = ? AND gen < ?").run(pairId, gen).changes);
  }

  /** Re-point every file in one folder at the folder's (new) resolved path. */
  setRemoteFolderPathForFiles(pairId: string, folderId: string, dirPath: string | null, dirKey: string | null): void {
    this.remotePathsChanged();
    if (dirPath === null || dirKey === null) {
      this.s("UPDATE remote_files SET rel_path = NULL, path_key = NULL WHERE pair_id = ? AND folder_id = ?").run(pairId, folderId);
      return;
    }
    this.s(
      "UPDATE remote_files SET rel_path = ? || '/' || name_nfc, path_key = ? || '/' || name_key WHERE pair_id = ? AND folder_id = ?",
    ).run(dirPath, dirKey, pairId, folderId);
  }

  private static remoteFolderFromRow(r: Row): RemoteFolderRow {
    return {
      remoteId: String(r.remote_id),
      parentId: r.parent_id == null ? null : String(r.parent_id),
      name: String(r.name),
      fileCount: Number(r.file_count),
      relPath: r.rel_path == null ? null : String(r.rel_path),
      fpA: Number(r.fp_a),
      fpB: Number(r.fp_b),
    };
  }

  /** The folder listing in its stored order. */
  listRemoteFolders(pairId: string): RemoteFolderRow[] {
    const rows = this.s("SELECT * FROM remote_folders WHERE pair_id = ? ORDER BY ord").all(pairId) as Row[];
    return rows.map((r) => SyncIndex.remoteFolderFromRow(r));
  }

  /**
   * Make the stored folder listing equal `folders`, in that order. Rows that
   * did not change are left alone: this runs after every folder change and
   * every full listing, and rewriting all of a pair's folders each time
   * churned the WAL and the free list for nothing. Returns rows written.
   */
  replaceRemoteFolders(pairId: string, folders: (RemoteFolderRow & { pathKey: string | null })[]): number {
    let written = 0;
    this.transaction(() => {
      const before = new Map<string, Row>();
      for (const r of this.s("SELECT * FROM remote_folders WHERE pair_id = ?").all(pairId) as Row[]) before.set(String(r.remote_id), r);
      const upsert = this.s(`INSERT INTO remote_folders
        (pair_id, remote_id, parent_id, name, file_count, rel_path, path_key, fp_a, fp_b, ord)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(pair_id, remote_id) DO UPDATE SET parent_id = excluded.parent_id, name = excluded.name,
          file_count = excluded.file_count, rel_path = excluded.rel_path, path_key = excluded.path_key,
          fp_a = excluded.fp_a, fp_b = excluded.fp_b, ord = excluded.ord`);
      const del = this.s("DELETE FROM remote_folders WHERE pair_id = ? AND remote_id = ?");
      const seen = new Set<string>();
      folders.forEach((f, i) => {
        seen.add(f.remoteId);
        const r = before.get(f.remoteId);
        const same = r !== undefined
          && (r.parent_id ?? null) === (f.parentId ?? null) && String(r.name) === f.name
          && Number(r.file_count) === f.fileCount && (r.rel_path ?? null) === (f.relPath ?? null)
          && (r.path_key ?? null) === (f.pathKey ?? null) && Number(r.fp_a) === f.fpA
          && Number(r.fp_b) === f.fpB && Number(r.ord) === i;
        if (same) return;
        upsert.run(pairId, f.remoteId, f.parentId, f.name, f.fileCount, f.relPath, f.pathKey, f.fpA, f.fpB, i);
        written++;
      });
      for (const id of before.keys()) {
        if (!seen.has(id)) {
          del.run(pairId, id);
          written++;
        }
      }
    });
    return written;
  }

  /**
   * Record that a listed id changed. `seq` comes from the caller's counter
   * (remote-store.ts seeds it from maxRemoteChangeSeq once), so marking a
   * change never scans the table. A folder keeps the FIRST old path it was
   * marked with: that is where its files were when the base last saw them.
   */
  markRemoteChange(pairId: string, kind: "file" | "folder", remoteId: string, oldPath: string | null, seq: number): void {
    this.s(`INSERT INTO remote_changes (pair_id, kind, remote_id, old_path, seq)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(pair_id, kind, remote_id) DO UPDATE SET
        old_path = COALESCE(remote_changes.old_path, excluded.old_path),
        seq = excluded.seq`,
    ).run(pairId, kind, remoteId, oldPath, seq);
  }

  maxRemoteChangeSeq(pairId: string): number {
    return Number((this.s("SELECT COALESCE(MAX(seq), 0) AS m FROM remote_changes WHERE pair_id = ?").get(pairId) as Row).m);
  }

  countRemoteChanges(pairId: string): number {
    return Number((this.s("SELECT COUNT(*) AS n FROM remote_changes WHERE pair_id = ?").get(pairId) as Row).n);
  }

  /** At most `limit` pending changes, oldest first. */
  listRemoteChanges(pairId: string, limit: number): RemoteChange[] {
    const rows = this.s("SELECT * FROM remote_changes WHERE pair_id = ? ORDER BY seq LIMIT ?").all(pairId, limit) as Row[];
    return rows.map((r) => ({
      kind: String(r.kind) as "file" | "folder",
      remoteId: String(r.remote_id),
      oldPath: r.old_path == null ? null : String(r.old_path),
      seq: Number(r.seq),
    }));
  }

  /** The folders among the pending changes: new ones without an old path, moved ones with it. */
  changedFolders(pairId: string): { remoteId: string; oldPath: string | null }[] {
    const rows = this.s("SELECT remote_id, old_path FROM remote_changes WHERE pair_id = ? AND kind = 'folder'").all(pairId) as Row[];
    return rows.map((r) => ({ remoteId: String(r.remote_id), oldPath: r.old_path == null ? null : String(r.old_path) }));
  }

  /** The server ids of all folders that have a row. */
  folderIds(pairId: string): Set<string> {
    const rows = this.s("SELECT remote_id FROM folders WHERE pair_id = ?").all(pairId) as Row[];
    return new Set(rows.map((r) => String(r.remote_id)));
  }

  /** Drop the changes a reconcile consumed: everything up to and including `seq`. */
  clearRemoteChanges(pairId: string, uptoSeq?: number): void {
    if (uptoSeq === undefined) this.s("DELETE FROM remote_changes WHERE pair_id = ?").run(pairId);
    else this.s("DELETE FROM remote_changes WHERE pair_id = ? AND seq <= ?").run(pairId, uptoSeq);
  }

  /** Drop one pair's whole remote listing and its change set. */
  clearRemoteListing(pairId: string): void {
    this.remotePathsChanged();
    this.transaction(() => {
      for (const table of ["remote_files", "remote_folders", "remote_changes"] as const) {
        this.s(`DELETE FROM ${table} WHERE pair_id = ?`).run(pairId);
      }
    });
  }

  /** Drop listing rows for pairs that no longer exist (an older app's deletePair left them). */
  pruneRemoteListings(keepPairIds: string[]): void {
    this.remotePathsChanged();
    const keep = new Set(keepPairIds);
    for (const table of ["remote_files", "remote_folders", "remote_changes"] as const) {
      const rows = this.s(`SELECT DISTINCT pair_id FROM ${table}`).all() as Row[];
      for (const r of rows) {
        if (!keep.has(String(r.pair_id))) this.s(`DELETE FROM ${table} WHERE pair_id = ?`).run(String(r.pair_id));
      }
    }
  }

  // ── held deletions ────────────────────────────────────────────────

  /** Replace a pair's held set. Written in transactions of `chunk` rows. */
  replaceHeldDeletions(
    pairId: string,
    files: Iterable<{ remoteId: string; localPath: string }>,
    folders: Iterable<string>,
    chunk = 5000,
  ): void {
    this.clearHeldDeletions(pairId);
    const ins = this.s("INSERT OR IGNORE INTO held_deletions (pair_id, kind, remote_id, rel_path, path_key) VALUES (?, ?, ?, ?, ?)");
    let buf: [string, string, string][] = [];
    const flush = () => {
      if (buf.length === 0) return;
      const rows = buf;
      buf = [];
      this.transaction(() => { for (const [k, id, rel] of rows) ins.run(pairId, k, id, rel, indexPathKey(rel)); });
    };
    for (const f of files) { buf.push(["file", f.remoteId, f.localPath]); if (buf.length >= chunk) flush(); }
    for (const rel of folders) { buf.push(["folder", "", rel]); if (buf.length >= chunk) flush(); }
    flush();
  }

  /** One page of a pair's held set, in rowid order after `afterRowid`. */
  listHeldDeletions(pairId: string, afterRowid: number, limit: number): (HeldDeletionRow & { rowid: number })[] {
    const rows = this.s(
      // By rowid range (+pair_id keeps the pair index out of it): a page is
      // a seek, not a re-read and sort of the pair's whole held set.
      "SELECT rowid AS rid, kind, remote_id, rel_path, path_key FROM held_deletions WHERE rowid > ? AND +pair_id = ? ORDER BY rowid LIMIT ?",
    ).all(afterRowid, pairId, limit) as Row[];
    return rows.map((r) => ({
      rowid: Number(r.rid), kind: String(r.kind) as "file" | "folder", remoteId: String(r.remote_id),
      relPath: String(r.rel_path), pathKey: String(r.path_key),
    }));
  }

  countHeldDeletions(pairId: string, kind: "file" | "folder" = "file"): number {
    return Number((this.s("SELECT count(*) AS n FROM held_deletions WHERE pair_id = ? AND kind = ?").get(pairId, kind) as Row).n);
  }

  /** Drop held rows by rowid (the ones a confirm has dealt with). */
  deleteHeldDeletions(pairId: string, rowids: number[]): void {
    if (rowids.length === 0) return;
    this.s("DELETE FROM held_deletions WHERE rowid IN (SELECT value FROM json_each(?)) AND +pair_id = ?").run(JSON.stringify(rowids), pairId);
  }

  clearHeldDeletions(pairId: string): void {
    this.s("DELETE FROM held_deletions WHERE pair_id = ?").run(pairId);
  }

  // ── teardown ──────────────────────────────────────────────────────

  /** Remove every trace of a pair. One transaction: a half-removed pair would
   *  re-sync some rows and not others on the next start. */
  // ── upload_sessions: the multipart upload an unfinished try opened (S5) ──

  getUploadSession(pairId: string, relPath: string): { sessionId: string; size: number; mtimeMs: number } | undefined {
    const row = this.s("SELECT session_id, size, mtime_ms FROM upload_sessions WHERE pair_id = ? AND rel_path = ?").get(pairId, relPath) as Row | undefined;
    return row ? { sessionId: String(row.session_id), size: Number(row.size), mtimeMs: Number(row.mtime_ms) } : undefined;
  }

  /** One note per path: a new session for the same path replaces the old. */
  putUploadSession(pairId: string, relPath: string, note: { sessionId: string; size: number; mtimeMs: number }, now: number): void {
    this.s(`INSERT INTO upload_sessions (pair_id, rel_path, session_id, size, mtime_ms, created_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(pair_id, rel_path) DO UPDATE SET session_id = excluded.session_id, size = excluded.size, mtime_ms = excluded.mtime_ms, created_at = excluded.created_at`)
      .run(pairId, relPath, note.sessionId, note.size, note.mtimeMs, now);
  }

  dropUploadSession(pairId: string, relPath: string): void {
    this.s("DELETE FROM upload_sessions WHERE pair_id = ? AND rel_path = ?").run(pairId, relPath);
  }

  /** Drop notes written before `olderThanMs`: the server has swept their sessions by then. Returns rows removed. */
  pruneUploadSessions(pairId: string, olderThanMs: number): number {
    const res = this.s("DELETE FROM upload_sessions WHERE pair_id = ? AND created_at < ?").run(pairId, olderThanMs);
    return Number(res.changes);
  }

  deletePair(pairId: string): void {
    this.remotePathsChanged();
    this.transaction(() => {
      for (const table of PAIR_TABLES) {
        this.s(`DELETE FROM ${table} WHERE pair_id = ?`).run(pairId);
      }
    });
  }
}
