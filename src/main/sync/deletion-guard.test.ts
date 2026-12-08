import { test } from "node:test";
import assert from "node:assert/strict";
import {
  exceedsDeletionThreshold,
  DeletionLedger,
  DELETION_WINDOW_MS,
  noteWithheldFolders,
  withheldFolders,
  withheldPaths,
  isUnderWithheld,
  collectLocalDeletions,
  deletionDecision,
  removeLocalFile,
  trackedSnapshot,
  heldStillMissing,
  neverMaterialisedLocally,
  isAdoptedRecord,
  type LocalDeletionEvent,
} from "./deletion-guard.ts";

// Field report 2026-09-02 (desktop #2). Two gaps in an otherwise well-guarded
// engine: local deletes were a plain unlink (no OS trash, so a wrong delete
// was unrecoverable), and the watcher's unlink/unlinkDir fan-out in push and
// two-way mode batch-deleted the cloud copies with NO threshold - an
// unplugged external drive was a mass cloud soft-delete. The reconciler's
// valve (>5 and >50% of tracked files) is now shared, and a batch over it is
// HELD for the user instead of applied.

test("the deletion threshold: more than 5 AND at least half of tracked on a larger pair", () => {
  assert.equal(exceedsDeletionThreshold(12, 20), true);
  assert.equal(exceedsDeletionThreshold(10, 20), true);   // exactly half is held now (F21: >= not >)
  assert.equal(exceedsDeletionThreshold(3, 20), false);   // few
  assert.equal(exceedsDeletionThreshold(6, 20), false);   // >5 but under half
  assert.equal(exceedsDeletionThreshold(11, 11), true);
  assert.equal(exceedsDeletionThreshold(0, 0), false);
  assert.equal(exceedsDeletionThreshold(0, 20, 15), false); // nothing to delete this time
});

// Strix pentest 2026-12-01, F21: pairs of ten files or fewer were exempt, so
// one empty listing deleted all of them.
test("small pairs are protected: more than half once 3 or more files go", () => {
  assert.equal(exceedsDeletionThreshold(10, 10), true);
  assert.equal(exceedsDeletionThreshold(6, 8), true);
  assert.equal(exceedsDeletionThreshold(3, 3), true);
  assert.equal(exceedsDeletionThreshold(2, 2), false); // one or two files is an ordinary edit
  assert.equal(exceedsDeletionThreshold(3, 4), true);
  assert.equal(exceedsDeletionThreshold(1, 1), false);  // one file deleted on the web is ordinary
  assert.equal(exceedsDeletionThreshold(2, 3), false);
  assert.equal(exceedsDeletionThreshold(5, 10), false);
});

// F21: the valve was per cycle against a shrinking denominator, so hiding 45%
// every poll emptied a 60-file tree in eight polls without one question.
test("cumulative: recent local deletions count towards the total and the tree size", () => {
  // Poll 2 of the PoC: 27 of 60 already gone, 15 more of the 33 left.
  assert.equal(exceedsDeletionThreshold(15, 33), false);
  assert.equal(exceedsDeletionThreshold(15, 33, 27), true);
  // Replay the PoC: never more than the valve allows, and the tree survives.
  let tracked = 60;
  let recent = 0;
  for (let poll = 0; poll < 8; poll++) {
    const hide = Math.ceil(tracked * 0.45);
    if (exceedsDeletionThreshold(hide, tracked, recent)) continue;
    tracked -= hide;
    recent += hide;
  }
  assert.ok(tracked >= 30, `the tree kept ${tracked} of 60 files`);
});

test("the ledger counts within the window and forgets after it", () => {
  const ledger = new DeletionLedger();
  const t0 = 1_000_000;
  ledger.record("p", 5, t0);
  ledger.record("p", 3, t0 + 10_000);             // same burst
  ledger.record("p", 2, t0 + 2 * 60 * 60 * 1000);  // a later cycle
  assert.equal(ledger.recent("p", t0 + 3 * 60 * 60 * 1000), 10);
  assert.equal(ledger.recent("other", t0), 0);
  assert.equal(ledger.recent("p", t0 + DELETION_WINDOW_MS + 60_000), 2);
  assert.equal(ledger.recent("p", t0 + 2 * 60 * 60 * 1000 + DELETION_WINDOW_MS), 0);
  ledger.record("p", 0, t0);
  assert.equal(ledger.recent("p", t0), 0);
});

// Strix pentest 2026-12-01, F07: locked folders arrive by id.
test("withheld folders map to local paths, case-folded, and a locked root covers everything", () => {
  noteWithheldFolders("ws", "root", ["fld_a"]);
  assert.deepEqual([...withheldFolders("ws", "root")], ["fld_a"]);
  assert.equal(withheldFolders("ws", null).size, 0); // another scope
  const fold = (p: string) => p.toLowerCase();
  const w = withheldPaths(withheldFolders("ws", "root"), "root",
    [{ remoteId: "fld_a", localPath: "Shared" }, { remoteId: "fld_b", localPath: "Other" }], fold);
  assert.equal(isUnderWithheld("shared/x.txt", w, fold), true);
  assert.equal(isUnderWithheld("Shared/sub/y.txt", w, fold), true);
  assert.equal(isUnderWithheld("Shared", w, fold), true);
  assert.equal(isUnderWithheld("SharedX/y.txt", w, fold), false);
  assert.equal(isUnderWithheld("Other/z.txt", w, fold), false);
  assert.equal(withheldPaths(new Set(["root"]), "root", [], fold).all, true);
  noteWithheldFolders("ws", "root", null);
  assert.equal(withheldFolders("ws", "root").size, 0);
  noteWithheldFolders("ws", "root", []);
  assert.equal(withheldFolders("ws", "root").size, 0);
});

test("a watcher batch's deletions are collected across unlink and unlinkDir, deduped, with the folders to drop", () => {
  const out = collectLocalDeletions(
    [
      { type: "unlink", relPath: "a.txt" },
      { type: "unlink", relPath: "ghost.txt" },      // never tracked - nothing to delete
      { type: "unlink", relPath: "Dir/x.txt" },      // also covered by the unlinkDir below
      { type: "unlinkDir", relPath: "Dir" },
    ],
    trackedSnapshot(
      [
        { remoteId: "f_a", localPath: "a.txt" },
        { remoteId: "f_x", localPath: "Dir/x.txt" },
        { remoteId: "f_y", localPath: "Dir/Sub/y.txt" },
        { remoteId: "f_z", localPath: "Other/z.txt" },
      ],
      ["Dir", "Dir/Sub", "Other"],
    ),
  );
  assert.deepEqual(out.files.map((f) => f.remoteId).sort(), ["f_a", "f_x", "f_y"]);
  assert.deepEqual(out.folders.sort(), ["Dir", "Dir/Sub"]);
});

test("a batch over the threshold is held for confirmation; a small one is applied", () => {
  assert.equal(deletionDecision(12, 20), "confirm");
  assert.equal(deletionDecision(3, 20), "apply");
  assert.equal(deletionDecision(0, 20), "apply");
  assert.equal(deletionDecision(5, 20, 10), "confirm"); // cumulative
});

test("delete-local goes to the OS trash first and falls back to the sync root's trash, never an unlink", async () => {
  const calls: string[] = [];
  const trashOk = { trash: async (p: string) => { calls.push(`trash:${p}`); }, quarantine: async (p: string) => { calls.push(`quarantine:${p}`); } };
  assert.equal(await removeLocalFile("/u/Docs/a.txt", trashOk), "trashed");
  assert.deepEqual(calls, ["trash:/u/Docs/a.txt"]);

  calls.length = 0;
  const trashFails = {
    trash: async (p: string) => { calls.push(`trash:${p}`); throw new Error("no trash on this volume"); },
    quarantine: async (p: string) => { calls.push(`quarantine:${p}`); },
  };
  assert.equal(await removeLocalFile("/u/Docs/b.txt", trashFails), "quarantined");
  assert.deepEqual(calls, ["trash:/u/Docs/b.txt", "quarantine:/u/Docs/b.txt"]);
  // The interface no longer carries an unlink at all.
  assert.equal("unlink" in trashFails, false);
});

test("a file that is already gone is reported as missing, not thrown", async () => {
  const enoent = Object.assign(new Error("gone"), { code: "ENOENT" });
  const io = { trash: async () => { throw enoent; }, quarantine: async () => { throw enoent; } };
  assert.equal(await removeLocalFile("/u/Docs/c.txt", io), "missing");
});

test("when both moves fail the error propagates and the file is left where it is", async () => {
  const eperm = Object.assign(new Error("locked"), { code: "EPERM" });
  const io = { trash: async () => { throw new Error("no trash"); }, quarantine: async () => { throw eperm; } };
  await assert.rejects(() => removeLocalFile("/u/Docs/d.txt", io), /locked/);
});

// ── Fix round 1, F3 ─────────────────────────────────────────────────
// The engine passed callbacks that each materialised the WHOLE index
// (`[...iterFiles(pairId)]`) per call, and collectLocalDeletions called
// foldersUnder twice per unlinkDir - so a batch of N events over M tracked
// files was O(N x M) index reads before a single delete was decided. One
// snapshot is now built per batch and searched.

test("one snapshot answers path, prefix and folder queries without re-reading the index", () => {
  const snap = trackedSnapshot(
    [
      { remoteId: "f_a", localPath: "a.txt" },
      { remoteId: "f_x", localPath: "Dir/x.txt" },
      { remoteId: "f_y", localPath: "Dir/Sub/y.txt" },
      { remoteId: "f_z", localPath: "Other/z.txt" },
      { remoteId: "f_d", localPath: "Dirty/keep.txt" }, // shares the "Dir" prefix but is NOT under it
    ],
    ["Dir", "Dir/Sub", "Other", "Dirty"],
  );
  assert.equal(snap.fileByPath("Dir/x.txt")?.remoteId, "f_x");
  assert.equal(snap.fileByPath("nope.txt"), undefined);
  assert.deepEqual(snap.filesUnder("Dir/").map((f) => f.remoteId).sort(), ["f_x", "f_y"]);
  assert.deepEqual(snap.foldersUnder("Dir/").sort(), ["Dir/Sub"]);
  assert.equal(snap.hasFolder("Dir"), true);
  assert.equal(snap.hasFolder("Nope"), false);
});

test("a few hundred events over a few thousand tracked files stays fast", () => {
  const files: { remoteId: string; localPath: string }[] = [];
  const folders: string[] = [];
  for (let d = 0; d < 200; d++) {
    folders.push(`d${d}`);
    for (let f = 0; f < 25; f++) files.push({ remoteId: `f_${d}_${f}`, localPath: `d${d}/file${f}.bin` });
  }
  assert.equal(files.length, 5000);

  const events: LocalDeletionEvent[] = [];
  for (let d = 0; d < 100; d++) events.push({ type: "unlinkDir", relPath: `d${d}` });
  for (let f = 0; f < 25; f++) events.push({ type: "unlink", relPath: `d150/file${f}.bin` });

  const started = Date.now();
  const snap = trackedSnapshot(files, folders);
  const out = collectLocalDeletions(events, snap);
  const elapsed = Date.now() - started;

  assert.equal(out.files.length, 100 * 25 + 25); // 100 whole folders plus one folder's files
  assert.deepEqual(out.folders.sort(), Array.from({ length: 100 }, (_, i) => `d${i}`).sort());
  assert.ok(elapsed < 500, `took ${elapsed}ms - the guard is scanning the whole index per event again`);
});

// ── Re-audit: a withheld deletion has to be visible ──────────────────
// The cloud-side case asks the user (needs-confirmation). The LOCAL-side case
// only ever wrote a console.warn, so a user whose deletions were withheld was
// never told anything at all.

import { deletionSuppressedNotice } from "./deletion-guard.ts";

test("a suppressed batch of deletions produces a notice that says what was NOT done", () => {
  const msg = deletionSuppressedNotice(12, "scan-incomplete");
  assert.match(msg, /12 file/);
  assert.match(msg, /not deleted|did not delete/i);
  assert.match(msg, /could not be read/i);
  assert.equal(msg.includes("—"), false); // no em dashes in user-facing copy
});

test("the two reasons read differently, because they mean different things", () => {
  const incomplete = deletionSuppressedNotice(12, "scan-incomplete");
  const threshold = deletionSuppressedNotice(12, "over-threshold");
  assert.notEqual(incomplete, threshold);
  assert.match(threshold, /unusually large|too many|safety/i);
  assert.match(threshold, /12 file/);
});

test("one file is singular", () => {
  assert.match(deletionSuppressedNotice(1, "over-threshold"), /1 file\b/);
});

// ── Held deletions: the exact set, shrunk (never grown) at confirm ──

test("a held set only ever shrinks: back on disk, moved, untracked or never downloaded rows are kept", async () => {
  const held = [
    { remoteId: "gone", relPath: "p/gone", pathKey: "p/gone" },
    { remoteId: "back", relPath: "p/back", pathKey: "p/back" },
    { remoteId: "moved", relPath: "p/moved", pathKey: "p/moved" },
    { remoteId: "untracked", relPath: "p/untracked", pathKey: "p/untracked" },
    { remoteId: "adopted", relPath: "p/adopted", pathKey: "p/adopted" },
    { remoteId: "failed", relPath: "p/failed", pathKey: "p/failed" },
    { remoteId: "refused", relPath: "p/refused", pathKey: "p/refused" },
  ];
  const rows: Record<string, { pathKey: string; localMtimeMs: number }> = {
    gone: { pathKey: "p/gone", localMtimeMs: 5 },
    back: { pathKey: "p/back", localMtimeMs: 5 },
    moved: { pathKey: "q/moved", localMtimeMs: 5 },
    adopted: { pathKey: "p/adopted", localMtimeMs: 0 },
    failed: { pathKey: "p/failed", localMtimeMs: 5 },
    refused: { pathKey: "p/refused", localMtimeMs: 5 },
    other: { pathKey: "p/other", localMtimeMs: 5 },
  };
  const errors: Record<string, { error: string }> = {
    "p/failed": { error: "Download failed (500)" },
    "p/refused": { error: "Delete refused by the server: busy" },
  };
  const got = await heldStillMissing(held, (id) => rows[id], (rel) => errors[rel], async (rel) => rel !== "p/back");
  assert.deepEqual(got.map((h) => h.remoteId), ["gone", "refused"]);
});

test("never materialised: the adoption sentinel, or an open error that is not our own refused delete", () => {
  assert.equal(neverMaterialisedLocally({ localMtimeMs: 0 }), true);
  assert.equal(neverMaterialisedLocally({ localMtimeMs: 1 }), false);
  assert.equal(neverMaterialisedLocally({ localMtimeMs: 1 }, { error: "ECONNRESET" }), true);
  assert.equal(neverMaterialisedLocally({ localMtimeMs: 1 }, { error: "Delete refused by the server: no" }), false);
});

// Final review 2026-11-28: any open error counted as "never downloaded", so
// an edit that failed to upload and was then deleted never had its delete
// sent. Only kinds that mean "never written here" protect now, and a real
// 1970 file (mtime 0 read by a stat) is not mistaken for an adopted row.
test("never materialised: only never-written error kinds protect a row that was on disk", () => {
  const onDisk = { localMtimeMs: 1_700_000_000_000 };
  for (const kind of ["download", "case-collision", "unsafe-path", "missing-parent", "unknown-parent"]) {
    assert.equal(neverMaterialisedLocally(onDisk, { error: "x", kind }), true, kind);
  }
  for (const kind of ["upload", "refusal", "local", "deletion-held", "other"]) {
    assert.equal(neverMaterialisedLocally(onDisk, { error: "x", kind }), false, kind);
  }
  // Untagged (older) rows: upload and local-delete text proves the file was here.
  assert.equal(neverMaterialisedLocally(onDisk, { error: "Upload failed: fetch failed (ECONNRESET)" }), false);
  assert.equal(neverMaterialisedLocally(onDisk, { error: "Uploaded but not saved on the server: boom" }), false);
  assert.equal(neverMaterialisedLocally(onDisk, { error: "Could not remove local file: EBUSY" }), false);
  assert.equal(neverMaterialisedLocally(onDisk, { error: "Download failed: HTTP 500" }), true);
});

test("never materialised: mtime 0 is adopted only without onDisk", () => {
  assert.equal(isAdoptedRecord({ localMtimeMs: 0 }), true);
  assert.equal(isAdoptedRecord({ localMtimeMs: 0, onDisk: false }), true);
  assert.equal(isAdoptedRecord({ localMtimeMs: 0, onDisk: true }), false);
  assert.equal(isAdoptedRecord({ localMtimeMs: 5, onDisk: false }), false);
  assert.equal(neverMaterialisedLocally({ localMtimeMs: 0, onDisk: true }), false);
  assert.equal(neverMaterialisedLocally({ localMtimeMs: 0 }), true);
});
