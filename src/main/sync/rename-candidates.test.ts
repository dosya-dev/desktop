import { test } from "node:test";
import assert from "node:assert/strict";
import { markRenameCandidates } from "./rename-candidates.ts";
import { plan, type BaseView, type LocalFile } from "./planner.ts";
import type { SyncFileRecord } from "./types.ts";

// P1: rename detection called a size twin "missing" whenever its path was
// outside the current scan window (nearly always), hashed almost every new
// file, and the planner then walked the whole base tree per candidate.

function rec(id: string, localPath: string, size: number, hash?: string): SyncFileRecord {
  return {
    remoteId: id, remoteName: localPath.split("/").pop()!, remoteFolderId: null,
    remoteSizeBytes: size, remoteUpdatedAt: 1, remoteVersion: 1,
    localPath, localSizeBytes: size, localMtimeMs: 1, syncedAt: 1,
    ...(hash ? { contentHash: hash } : {}),
  };
}

function indexOf(rows: SyncFileRecord[]) {
  return {
    getFileByPath: (_p: string, rel: string) => rows.find((r) => r.localPath === rel),
    findHashedFilesBySize: (_p: string, size: number, limit: number) =>
      rows.filter((r) => r.localSizeBytes === size && r.contentHash).slice(0, limit),
  };
}

const file = (relPath: string, sizeBytes: number): LocalFile => ({ relPath, sizeBytes, mtimeMs: 2 });

test("a size twin that still exists on disk outside the window is not a rename source", async () => {
  const rows = [rec("a", "far/away.bin", 10_000, "h1")];
  const files = new Map([["new.bin", file("new.bin", 10_000)]]);
  const hashed: string[] = [];
  const r = await markRenameCandidates(indexOf(rows), "p", files, {
    exists: async () => true,
    hash: async (p) => { hashed.push(p); return "h1"; },
  }, { concurrency: 2 });
  assert.equal(r.confirmedMissing.size, 0);
  assert.deepEqual(hashed, []);
  assert.equal(files.get("new.bin")!.contentHash, undefined);
});

test("a twin gone from disk is confirmed, and only same-size new files are hashed", async () => {
  const rows = [rec("a", "old/name.bin", 10_000, "h1"), rec("b", "other.bin", 20_000, "h2")];
  const files = new Map([
    ["moved.bin", file("moved.bin", 10_000)],
    ["unrelated.bin", file("unrelated.bin", 30_000)],
  ]);
  const asked: string[] = [];
  const r = await markRenameCandidates(indexOf(rows), "p", files, {
    exists: async (p) => { asked.push(p); return p !== "old/name.bin"; },
    hash: async () => "h1",
  }, { concurrency: 2 });
  assert.deepEqual([...r.confirmedMissing], ["a"]);
  assert.deepEqual(asked, ["old/name.bin"]);
  assert.equal(files.get("moved.bin")!.contentHash, "h1");
  assert.equal(files.get("unrelated.bin")!.contentHash, undefined);
  const ops = plan({
    local: { files, folders: new Set() }, remote: null, conflictStrategy: "keep-both", localScanIncomplete: true,
    base: baseOf(rows), confirmedMissing: r.confirmedMissing,
  });
  assert.deepEqual(ops.filter((o) => o.kind === "move-remote"), [
    { kind: "move-remote", fromRelPath: "old/name.bin", toRelPath: "moved.bin", remoteId: "a" },
  ]);
});

test("unhashed rows, tiny files and over-common sizes are not matched at all", async () => {
  const common = Array.from({ length: 70 }, (_, i) => rec(`c${i}`, `c/${i}.bin`, 8_192, `hc${i}`)); // over the cap passed below
  const rows = [rec("u", "nohash.bin", 9_000), ...common];
  const files = new Map([
    ["a.bin", file("a.bin", 9_000)],
    ["tiny.txt", file("tiny.txt", 100)],
    ["b.bin", file("b.bin", 8_192)],
  ]);
  let probed = 0;
  const r = await markRenameCandidates(indexOf(rows), "p", files, {
    exists: async () => { probed++; return false; },
    hash: async () => "x",
  }, { concurrency: 1, maxRowsPerSize: 64 });
  assert.equal(r.hashed, 0);
  assert.equal(probed, 0);
});

test("the planner pairs only with confirmed-missing rows, via the (hash, size) lookup", () => {
  const rows = [rec("a", "a.bin", 10_000, "h"), rec("b", "b.bin", 10_000, "h")];
  const files = new Map([["c.bin", { ...file("c.bin", 10_000), contentHash: "h" }]]);
  const base = baseOf(rows);
  base.files = () => { throw new Error("the whole base tree must not be walked"); };
  const ops = plan({
    local: { files, folders: new Set() }, remote: null, conflictStrategy: "keep-both", localScanIncomplete: true,
    base, confirmedMissing: new Set(["b"]),
  });
  // a.bin sorts first, but only b.bin is proven gone.
  assert.deepEqual(ops, [{ kind: "move-remote", fromRelPath: "b.bin", toRelPath: "c.bin", remoteId: "b" }]);
});

function baseOf(rows: SyncFileRecord[]): BaseView {
  return {
    fileByPath: (k) => rows.find((r) => r.localPath === k),
    fileById: (id) => rows.find((r) => r.remoteId === id),
    files: () => rows,
    folderByPath: () => undefined,
    folders: () => [],
    filesByContent: (h, s) => rows.filter((r) => r.contentHash === h && r.localSizeBytes === s),
  };
}
