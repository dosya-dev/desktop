import { test } from "node:test";
import assert from "node:assert/strict";
import { ConflictStore } from "./conflict-store.ts";
import type { SyncConflict } from "./types.ts";

// 15: conflicts were an array scanned per report and spliced per resolve.

const c = (id: string, pairId: string, localPath: string): SyncConflict => ({
  id, pairId, localPath, remoteName: "x", remoteId: `r-${id}`, localMtimeMs: 1, remoteUpdatedAt: 1,
  localSizeBytes: 1, remoteSizeBytes: 1, detectedAt: 1,
});

test("one card per (pair, path), insertion order kept, removal by id", () => {
  const s = new ConflictStore();
  assert.equal(s.add(c("1", "p", "/a")), true);
  assert.equal(s.add(c("2", "p", "/b")), true);
  assert.equal(s.add(c("3", "p", "/a")), false); // same path re-reported
  assert.equal(s.add(c("4", "q", "/a")), true); // same path, other pair
  assert.deepEqual(s.list().map((x) => x.id), ["1", "2", "4"]);
  assert.equal(s.remove("1")?.id, "1");
  assert.equal(s.hasPath("p", "/a"), false);
  assert.equal(s.add(c("5", "p", "/a")), true); // re-queued after a failed resolve
  assert.deepEqual(s.list().map((x) => x.id), ["2", "4", "5"]);
  s.removePair("p");
  assert.deepEqual(s.list().map((x) => x.id), ["4"]);
  assert.equal(s.size, 1);
});

test("10,000 adds and removals stay fast (no per-call scan)", () => {
  const s = new ConflictStore();
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 10_000; i++) s.add(c(`${i}`, "p", `/f${i}`));
  for (let i = 0; i < 10_000; i++) s.add(c(`dup${i}`, "p", `/f${i}`));
  for (let i = 0; i < 10_000; i++) s.remove(`${i}`);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.equal(s.size, 0);
  assert.ok(ms < 500, `took ${ms} ms`);
});
