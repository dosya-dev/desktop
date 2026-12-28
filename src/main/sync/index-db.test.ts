import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { SyncIndex, indexPathKey } from "./index-db.ts";
import { pathKey } from "./paths.ts";
import type { SyncFileRecord } from "./types.ts";

/**
 * Whether this platform's filesystem folds case, which is what pathKey() keys
 * off (paths.ts). macOS and Windows do; Linux does not, and CI runs on Linux.
 * These two tests used to assert the folding behaviour unconditionally, so they
 * passed on every developer's Mac and failed the moment the suite first ran on a
 * Linux runner. Both platforms' behaviour is pinned below rather than skipped:
 * on a case-sensitive filesystem the two spellings are genuinely different files.
 */
const FOLDS_CASE = process.platform === "darwin" || process.platform === "win32";

// The base tree - "what both sides looked like after the last successful
// sync" - used to be one JSON blob per pair, rewritten in full every 500 file
// operations. That design is what made a 500K-file sync fatal (2026-08-20
// stress test). It lives in SQLite now: incremental, transactional, and
// bounded in memory.

function rec(overrides: Partial<SyncFileRecord> = {}): SyncFileRecord {
  return {
    remoteId: "f_1", remoteName: "a.txt", remoteFolderId: "fo_1",
    remoteSizeBytes: 10, remoteUpdatedAt: 100, remoteVersion: 1,
    localPath: "Dir/a.txt", localSizeBytes: 10, localMtimeMs: 1234.5,
    syncedAt: 999, contentHash: "h1", ...overrides,
  };
}

test("the index's persisted key format agrees with the engine's pathKey", () => {
  // path_key is written to disk. If these two ever diverge, every persisted
  // key silently stops matching what lookups compute - so this test failing
  // is the signal that a reindex migration is required, not a nuisance.
  for (const p of [
    "Dir/a.txt", "DIR/A.TXT", "Döcs/Ü.txt", "Döcs/Ü.txt".normalize("NFD"),
    "a/b/c/d.bin", "", "no-slash", "Ünïcödé ☃/файл.txt", "trailing/",
  ]) {
    assert.equal(indexPathKey(p), pathKey(p), JSON.stringify(p));
  }
});

test("open creates the schema and survives reopen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-"));
  try {
    const db = SyncIndex.open(join(dir, "index.db"));
    db.upsertFile("p1", rec());
    db.close();
    const db2 = SyncIndex.open(join(dir, "index.db"));
    assert.equal(db2.getFileById("p1", "f_1")?.remoteName, "a.txt");
    db2.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a file record round-trips every field exactly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-"));
  try {
    const db = SyncIndex.open(join(dir, "index.db"));
    const r = rec();
    db.upsertFile("p1", r);
    assert.deepEqual(db.getFileById("p1", "f_1"), r);
    db.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a record without a content hash round-trips as absent, not null", async () => {
  // SQLite has NULL, JS records have an optional field. deepEqual against the
  // engine's in-memory shape only holds if the key stays absent.
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-"));
  try {
    const db = SyncIndex.open(join(dir, "index.db"));
    const r = rec({ contentHash: undefined, remoteFolderId: null });
    db.upsertFile("p1", r);
    const back = db.getFileById("p1", "f_1")!;
    assert.equal("contentHash" in back, false);
    assert.equal(back.remoteFolderId, null);
    db.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("path lookup is pathKey-normalized (NFC + case-fold), round-trips the preserved path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-"));
  try {
    const db = SyncIndex.open(join(dir, "index.db"));
    db.upsertFile("p1", rec({ localPath: "Döcs/Ü.txt" }));
    // Different case AND normalization. Normalization is folded everywhere; case
    // only where the filesystem folds it.
    const hit = db.getFileByPath("p1", "döcs/ü.txt".normalize("NFD"));
    if (FOLDS_CASE) {
      assert.equal(hit?.remoteId, "f_1");
      assert.equal(hit?.localPath, "Döcs/Ü.txt"); // preserved form comes back
    } else {
      assert.equal(hit, undefined, "a case-sensitive filesystem has two different files here");
    }
    // NFD vs NFC of the SAME spelling must match on every platform: that is the
    // half of the normalization this test is really about.
    const sameCase = db.getFileByPath("p1", "Döcs/Ü.txt".normalize("NFD"));
    assert.equal(sameCase?.remoteId, "f_1");
    assert.equal(sameCase?.localPath, "Döcs/Ü.txt");
    db.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("upsert replaces; path index follows a moved file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-"));
  try {
    const db = SyncIndex.open(join(dir, "index.db"));
    db.upsertFile("p1", rec());
    db.upsertFile("p1", rec({ localPath: "Other/b.txt", localSizeBytes: 20 }));
    assert.equal(db.countFiles("p1"), 1);
    assert.equal(db.getFileByPath("p1", "Dir/a.txt"), undefined);
    assert.equal(db.getFileByPath("p1", "Other/b.txt")?.localSizeBytes, 20);
    db.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("two remote files colliding on one path key both survive; newest wins the lookup", async () => {
  // The server can hold "Foo.txt" and "foo.txt"; a case-insensitive local
  // filesystem cannot. Neither throwing (breaks a write-through call mid-sync)
  // nor dropping the loser (the two then re-download over each other forever)
  // is acceptable, so both rows are kept and the most recently synced one
  // answers the lookup - the old in-memory PathIndex's last-writer-wins rule.
  // Surfacing this as a real conflict belongs to the planner (Phase 2).
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-"));
  try {
    const db = SyncIndex.open(join(dir, "index.db"));
    db.upsertFile("p1", rec({ remoteId: "f_1", localPath: "Dir/a.txt", syncedAt: 100 }));
    db.upsertFile("p1", rec({ remoteId: "f_2", localPath: "dir/A.txt", syncedAt: 200 }));
    assert.equal(db.countFiles("p1"), 2);
    assert.equal(db.getFileById("p1", "f_1")?.localPath, "Dir/a.txt"); // loser's base row intact
    if (FOLDS_CASE) {
      assert.equal(db.getFileByPath("p1", "Dir/a.txt")?.remoteId, "f_2"); // newest answers
    } else {
      // No collision on a case-sensitive filesystem: each spelling is its own
      // file and each lookup answers with its own row.
      assert.equal(db.getFileByPath("p1", "Dir/a.txt")?.remoteId, "f_1");
      assert.equal(db.getFileByPath("p1", "dir/A.txt")?.remoteId, "f_2");
    }
    db.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("pairs are isolated and deletePair removes everything atomically", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-"));
  try {
    const db = SyncIndex.open(join(dir, "index.db"));
    db.upsertFile("p1", rec()); db.upsertFile("p2", rec());
    db.upsertFolder("p1", { remoteId: "fo_1", remoteName: "Dir", remoteParentId: null, localPath: "Dir", syncedAt: 1 });
    db.upsertError("p1", { filePath: "x", error: "e", retryCount: 1, lastAttemptAt: 1, permanent: false });
    db.setPairMeta("p1", { lastFullSyncAt: 5 });
    db.deletePair("p1");
    assert.equal(db.countFiles("p1"), 0);
    assert.equal(db.countFiles("p2"), 1);
    assert.equal(db.getFolder("p1", "Dir"), undefined);
    assert.equal(db.getError("p1", "x"), undefined);
    assert.equal(db.getPairMeta("p1").lastFullSyncAt, 0);
    db.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("transaction rolls back on throw", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-"));
  try {
    const db = SyncIndex.open(join(dir, "index.db"));
    assert.throws(() => db.transaction(() => {
      db.upsertFile("p1", rec());
      throw new Error("boom");
    }), /boom/);
    assert.equal(db.countFiles("p1"), 0);
    db.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("nested transactions join the outer one instead of erroring", async () => {
  // Write-through call sites nest freely (an executor inside a batch commit);
  // SQLite has no nested BEGIN, so the inner call must join, and an inner
  // throw must still roll the whole thing back.
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-"));
  try {
    const db = SyncIndex.open(join(dir, "index.db"));
    db.transaction(() => {
      db.upsertFile("p1", rec());
      db.transaction(() => db.upsertFile("p1", rec({ remoteId: "f_2", localPath: "Dir/b.txt" })));
    });
    assert.equal(db.countFiles("p1"), 2);
    assert.throws(() => db.transaction(() => {
      db.upsertFile("p1", rec({ remoteId: "f_3", localPath: "Dir/c.txt" }));
      db.transaction(() => { throw new Error("inner"); });
    }), /inner/);
    assert.equal(db.countFiles("p1"), 2); // f_3 rolled back
    db.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("iterFiles streams every record; errors prune by age", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-"));
  try {
    const db = SyncIndex.open(join(dir, "index.db"));
    for (let i = 0; i < 250; i++) db.upsertFile("p1", rec({ remoteId: `f_${i}`, localPath: `d/f${i}` }));
    assert.equal([...db.iterFiles("p1")].length, 250);
    db.upsertError("p1", { filePath: "old", error: "e", retryCount: 1, lastAttemptAt: 1, permanent: false });
    db.upsertError("p1", { filePath: "new", error: "e", retryCount: 1, lastAttemptAt: Date.now(), permanent: false });
    assert.equal(db.pruneErrors("p1", Date.now() - 1000), 1);
    assert.equal(db.getError("p1", "new")?.filePath, "new");
    db.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("error records round-trip the permanent flag as a real boolean", async () => {
  // node:sqlite refuses to bind booleans, so the mapper converts both ways.
  // A truthy 1 leaking into the engine would read as `permanent === 1`, which
  // fails the `=== true` checks the retry ladder makes.
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-"));
  try {
    const db = SyncIndex.open(join(dir, "index.db"));
    db.upsertError("p1", { filePath: "p", error: "denied", retryCount: 3, lastAttemptAt: 7, permanent: true });
    const back = db.getError("p1", "p")!;
    assert.equal(back.permanent, true);
    assert.deepEqual(back, { filePath: "p", error: "denied", retryCount: 3, lastAttemptAt: 7, permanent: true });
    db.clearError("p1", "p");
    assert.equal(db.getError("p1", "p"), undefined);
    db.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("folders round-trip and iterate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-"));
  try {
    const db = SyncIndex.open(join(dir, "index.db"));
    const f = { remoteId: "fo_1", remoteName: "Dir", remoteParentId: null, localPath: "Dir", syncedAt: 3 };
    db.upsertFolder("p1", f);
    db.upsertFolder("p1", { remoteId: "fo_2", remoteName: "Sub", remoteParentId: "fo_1", localPath: "Dir/Sub", syncedAt: 4 });
    assert.deepEqual(db.getFolder("p1", "Dir"), f);
    assert.equal([...db.iterFolders("p1")].length, 2);
    db.deleteFolder("p1", "Dir");
    assert.equal(db.getFolder("p1", "Dir"), undefined);
    assert.equal([...db.iterFolders("p1")].length, 1);
    db.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("pair meta defaults and partial updates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-"));
  try {
    const db = SyncIndex.open(join(dir, "index.db"));
    assert.deepEqual(db.getPairMeta("p1"), { lastRemotePollAt: 0, lastFullSyncAt: 0, rootFolderCreated: false });
    db.setPairMeta("p1", { rootFolderCreated: true });
    db.setPairMeta("p1", { lastFullSyncAt: 42 });
    assert.deepEqual(db.getPairMeta("p1"), { lastRemotePollAt: 0, lastFullSyncAt: 42, rootFolderCreated: true });
    db.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("meta keys store and overwrite", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-"));
  try {
    const db = SyncIndex.open(join(dir, "index.db"));
    assert.equal(db.getMeta("nope"), undefined);
    db.setMeta("json_migration_done", "1");
    db.setMeta("json_migration_done", "2");
    assert.equal(db.getMeta("json_migration_done"), "2");
    db.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("deleteFileById clears the path lookup too", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-"));
  try {
    const db = SyncIndex.open(join(dir, "index.db"));
    db.upsertFile("p1", rec());
    db.deleteFileById("p1", "f_1");
    assert.equal(db.getFileById("p1", "f_1"), undefined);
    assert.equal(db.getFileByPath("p1", "Dir/a.txt"), undefined);
    assert.equal(db.countFiles("p1"), 0);
    db.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("deleteUnconfirmedFiles forgets only rows that were never seen on this disk", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-"));
  try {
    const db = SyncIndex.open(join(dir, "index.db"));
    db.upsertFile("p1", rec({ remoteId: "seen", localPath: "seen.txt" }));
    db.upsertFile("p1", rec({ remoteId: "from-1970", localPath: "from-1970.txt", localMtimeMs: 0, onDisk: true }));
    db.upsertFile("p1", rec({ remoteId: "listed", localPath: "listed.txt", localMtimeMs: 0 }));
    db.upsertFile("p2", rec({ remoteId: "listed", localPath: "listed.txt", localMtimeMs: 0 }));
    assert.equal(db.deleteUnconfirmedFiles("p1"), 1);
    assert.deepEqual([...db.iterFiles("p1")].map((r) => r.remoteId).sort(), ["from-1970", "seen"]);
    assert.equal(db.countFiles("p2"), 1);
    assert.equal(db.deleteUnconfirmedFiles("p1"), 0);
    db.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("what the server's list said about a file stays with its row until the row is confirmed here", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-"));
  try {
    const db = SyncIndex.open(join(dir, "index.db"));
    const full = { mtimeSeconds: 1_600_000_000, sha256: "ab".repeat(32) };
    for (const listed of [full, { ...full, mtimeSeconds: null }, { ...full, sha256: null }]) {
      const row = rec({ localMtimeMs: 0, listed });
      db.upsertFile("p1", row);
      assert.deepEqual(db.getFileById("p1", "f_1"), row);
    }
    // Confirmed by a real date, which may be one of 1970.
    for (const seen of [{ localMtimeMs: 1234.5 }, { localMtimeMs: 0, onDisk: true }]) {
      db.upsertFile("p1", rec({ ...seen, listed: full }));
      assert.deepEqual(db.getFileById("p1", "f_1"), rec(seen));
    }
    // An adopted row nobody said anything about, as older versions wrote it.
    db.upsertFile("p1", rec({ localMtimeMs: 0 }));
    assert.deepEqual(db.getFileById("p1", "f_1"), rec({ localMtimeMs: 0 }));
    db.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("error ledger: count, newest-first listing, reset for retry, clear", async () => {
  // Field report 2026-09-02 (desktop #5/#6): permanent errors were never
  // retried and there was no "clear errors". The Sync page's Retry resets the
  // ladder (including permanent rows); Clear drops the ledger for the pair.
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-"));
  try {
    const db = SyncIndex.open(join(dir, "index.db"));
    db.upsertError("p1", { filePath: "a", error: "e1", retryCount: 5, lastAttemptAt: 1, permanent: true });
    db.upsertError("p1", { filePath: "b", error: "e2", retryCount: 2, lastAttemptAt: 3, permanent: false });
    db.upsertError("p1", { filePath: "c", error: "e3", retryCount: 1, lastAttemptAt: 2, permanent: false });
    db.upsertError("p2", { filePath: "z", error: "other pair", retryCount: 1, lastAttemptAt: 9, permanent: false });

    assert.equal(db.countErrors("p1"), 3);
    assert.deepEqual(db.listErrors("p1", 2).map((e) => e.filePath), ["b", "c"]); // newest first, capped
    assert.deepEqual(db.listErrors("p1", 10).map((e) => e.filePath), ["b", "c", "a"]);

    assert.equal(db.resetErrorsForRetry("p1"), 3);
    for (const e of db.iterErrors("p1")) {
      assert.equal(e.retryCount, 0, e.filePath);
      assert.equal(e.permanent, false, e.filePath);
    }
    // Other pairs untouched.
    assert.equal(db.getError("p2", "z")?.retryCount, 1);

    assert.equal(db.clearErrors("p1"), 3);
    assert.equal(db.countErrors("p1"), 0);
    assert.equal(db.countErrors("p2"), 1);
    db.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("the index is opened with synchronous=FULL so a power cut cannot leave a synced row for a file that never landed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-index-sync-"));
  try {
    const index = SyncIndex.open(join(dir, "index.db"));
    const row = (index as any).db.prepare("PRAGMA synchronous").get() as { synchronous: number };
    index.close();
    assert.equal(row.synchronous, 2); // 2 = FULL
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("1,000 upsertFile calls inside one transaction all land, and a throw rolls every one back", async () => {
  // The engine batches its row writes this way so synchronous=FULL pays one
  // fsync per batch instead of one per row.
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-"));
  try {
    const db = SyncIndex.open(join(dir, "index.db"));
    const many = (prefix: string) => Array.from({ length: 1000 }, (_, i) =>
      rec({ remoteId: `${prefix}_${i}`, localPath: `${prefix}/f${i}.txt` }));
    db.transaction(() => { for (const r of many("ok")) db.upsertFile("p1", r); });
    assert.equal(db.countFiles("p1"), 1000);
    assert.equal(db.getFileById("p1", "ok_999")?.localPath, "ok/f999.txt");

    assert.throws(() => db.transaction(() => {
      for (const r of many("bad")) db.upsertFile("p1", r);
      throw new Error("mid-batch failure");
    }), /mid-batch failure/);
    assert.equal(db.countFiles("p1"), 1000);
    assert.equal(db.getFileById("p1", "bad_0"), undefined);
    db.close();
    // And the committed batch survives a reopen.
    const db2 = SyncIndex.open(join(dir, "index.db"));
    assert.equal(db2.countFiles("p1"), 1000);
    db2.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("applyResourceLimits sets the page cache, mmap window and temp store, and can be re-applied", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-limits-"));
  const db = SyncIndex.open(join(dir, "index.db"));
  try {
    db.applyResourceLimits({ cacheKiB: 8 * 1024, mmapBytes: 32 * 1024 * 1024 });
    let now = db.resourceLimits();
    assert.equal(now.cacheKiB, 8 * 1024);
    assert.equal(now.tempStore, 2); // 2 = MEMORY
    // mmap may be capped by the build's SQLITE_MAX_MMAP_SIZE; never above the ask.
    assert.ok(now.mmapBytes <= 32 * 1024 * 1024);
    // Critical pressure: smaller cache, mmap off.
    db.applyResourceLimits({ cacheKiB: 2 * 1024, mmapBytes: 0 });
    now = db.resourceLimits();
    assert.equal(now.cacheKiB, 2 * 1024);
    assert.equal(now.mmapBytes, 0);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("findHashedFilesBySize returns only hashed rows of that size, capped, through the new indexes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-size-"));
  let db = SyncIndex.open(join(dir, "index.db"));
  try {
    db.upsertFile("p", rec({ remoteId: "a", localPath: "a", localSizeBytes: 500, contentHash: "h1" }));
    const unhashed = rec({ remoteId: "b", localPath: "b", localSizeBytes: 500 });
    delete unhashed.contentHash;
    db.upsertFile("p", unhashed);
    db.upsertFile("p", rec({ remoteId: "c", localPath: "c", localSizeBytes: 500, contentHash: "h2" }));
    db.upsertFile("p", rec({ remoteId: "d", localPath: "d", localSizeBytes: 501, contentHash: "h3" }));
    assert.deepEqual(db.findHashedFilesBySize("p", 500, 10).map((r) => r.remoteId).sort(), ["a", "c"]);
    assert.equal(db.findHashedFilesBySize("p", 500, 1).length, 1);
    // Reopening an existing database re-runs the migration idempotently.
    db.close();
    db = SyncIndex.open(join(dir, "index.db"));
    assert.equal(db.getMeta("schema_version"), "11");
    assert.deepEqual(db.findFilesByContentHash("p", "h3", 501).map((r) => r.remoteId), ["d"]);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("listFilesUnder / listFoldersUnder are prefix range scans that stop at the folder boundary", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-range-"));
  const db = SyncIndex.open(join(dir, "index.db"));
  try {
    const paths = ["docs/a.txt", "docs/sub/b.txt", "docs-old/c.txt", "docs0/d.txt", "docsx.txt", "other/docs/e.txt"];
    paths.forEach((p, i) => db.upsertFile("p", rec({ remoteId: `f${i}`, localPath: p })));
    db.upsertFile("q", rec({ remoteId: "g", localPath: "docs/zz.txt" }));
    assert.deepEqual(db.listFilesUnder("p", "docs").map((r) => r.localPath).sort(), ["docs/a.txt", "docs/sub/b.txt"]);
    for (const f of ["docs", "docs/sub", "docs-old", "docs0", "other/docs"]) {
      db.upsertFolder("p", { remoteId: f, remoteName: f, remoteParentId: null, localPath: f, syncedAt: 1 });
    }
    assert.deepEqual(db.listFoldersUnder("p", "docs"), ["docs/sub"]);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// Audit S5 (2026-12-28): the multipart session an unfinished upload try opened
// is kept beside the file, so the next try sends only the parts the server
// lacks. One note per path; a fresh session replaces it; old notes are pruned.
test("upload_sessions: one note per path, replaced by a newer session, dropped when done, pruned when old", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-index-s5-"));
  const db = SyncIndex.open(join(dir, "index.db"));
  try {
    assert.equal(db.getUploadSession("p1", "Dir/big.bin"), undefined);
    db.putUploadSession("p1", "Dir/big.bin", { sessionId: "s1", size: 10, mtimeMs: 5.5 }, 1_000);
    assert.deepEqual(db.getUploadSession("p1", "Dir/big.bin"), { sessionId: "s1", size: 10, mtimeMs: 5.5 });
    assert.equal(db.getUploadSession("p2", "Dir/big.bin"), undefined, "another pair's note");
    db.putUploadSession("p1", "Dir/big.bin", { sessionId: "s2", size: 11, mtimeMs: 6 }, 2_000);
    assert.deepEqual(db.getUploadSession("p1", "Dir/big.bin"), { sessionId: "s2", size: 11, mtimeMs: 6 });
    db.putUploadSession("p1", "old.bin", { sessionId: "s3", size: 1, mtimeMs: 1 }, 100);
    assert.equal(db.pruneUploadSessions("p1", 1_500), 1);
    assert.equal(db.getUploadSession("p1", "old.bin"), undefined);
    assert.deepEqual(db.getUploadSession("p1", "Dir/big.bin"), { sessionId: "s2", size: 11, mtimeMs: 6 }, "a newer note stays");
    db.dropUploadSession("p1", "Dir/big.bin");
    assert.equal(db.getUploadSession("p1", "Dir/big.bin"), undefined);
    db.putUploadSession("p1", "Dir/big.bin", { sessionId: "s4", size: 1, mtimeMs: 1 }, 3_000);
    db.deletePair("p1");
    assert.equal(db.getUploadSession("p1", "Dir/big.bin"), undefined, "deletePair clears the pair's notes");
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a redoable transaction commits without an fsync and leaves the connection at FULL", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-"));
  const db = SyncIndex.open(join(dir, "idx.db"));
  try {
    assert.equal(db.synchronousLevel(), 2);
    const seen: number[] = [];
    db.redoableTransaction(() => {
      db.upsertFile("p1", rec({ remoteId: "f_r", localPath: "Dir/r.txt" }));
      seen.push(db.synchronousLevel());
    });
    assert.deepEqual(seen, [1]);
    assert.equal(db.synchronousLevel(), 2);
    assert.equal(db.getFileByPath("p1", "Dir/r.txt")?.remoteId, "f_r");
    // Inside an outer (durable) transaction it joins it and keeps FULL.
    db.transaction(() => db.redoableTransaction(() => { seen.push(db.synchronousLevel()); }));
    assert.deepEqual(seen, [1, 2]);
    // A throw inside leaves FULL behind and nothing written.
    assert.throws(() => db.redoableTransaction(() => { db.upsertFile("p1", rec({ remoteId: "f_x", localPath: "Dir/x.txt" })); throw new Error("no"); }), /no/);
    assert.equal(db.synchronousLevel(), 2);
    assert.equal(db.getFileByPath("p1", "Dir/x.txt"), undefined);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a file record's change time round-trips, and is absent when it was never read", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-idx-"));
  const db = SyncIndex.open(join(dir, "idx.db"));
  try {
    db.upsertFile("p1", rec({ remoteId: "f_c", localPath: "Dir/c.txt", localCtimeMs: 1234567.25 }));
    db.upsertFile("p1", rec({ remoteId: "f_n", localPath: "Dir/n.txt" }));
    assert.equal(db.getFileById("p1", "f_c")?.localCtimeMs, 1234567.25);
    assert.equal("localCtimeMs" in db.getFileById("p1", "f_n")!, false);
    // Rewritten without one (an older code path): unknown again, not stale.
    db.upsertFile("p1", rec({ remoteId: "f_c", localPath: "Dir/c.txt" }));
    assert.equal(db.getFileById("p1", "f_c")?.localCtimeMs, undefined);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
