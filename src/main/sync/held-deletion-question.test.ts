import { test } from "node:test";
import assert from "node:assert/strict";
import { heldDeletionQuestion, stillTheHoldAsked } from "./held-deletion-question.ts";
import { synthesizePairStatus } from "./status-merge.ts";
import type { SyncPair, SyncPairRuntimeStatus } from "./types.ts";

/**
 * Bounty 2026-12-12: sync:confirm-pending-deletion applied a held mass
 * deletion on a bare IPC call. The handler now asks in a native dialog; these
 * pin what it asks about (the engine's own status, never renderer input) and
 * that a "yes" is applied only to the hold that was asked about.
 */

function pair(id: string, localPath: string, held: { count: number; heldAt: number; direction?: "local" | "remote" } | null): SyncPairRuntimeStatus {
  const base = synthesizePairStatus({ id, localPath, workspaceId: "ws", workspaceName: "W", remoteFolderName: "r" } as SyncPair, false);
  return { ...base, pendingDeletion: held ? { direction: "local", ...held, sample: [] } : null };
}

const status = {
  pairs: [pair("sp_a", "/Users/a/Photos", { count: 1234, heldAt: 50 }), pair("sp_b", "/Users/a/Work", null)],
};

test("the question comes from the engine's status: folder, count, direction and which hold", () => {
  assert.deepEqual(heldDeletionQuestion(status, "sp_a"), { localPath: "/Users/a/Photos", count: 1234, direction: "local", heldAt: 50 });
  // A deletion that arrived from the server (audit S3b) asks the other way round.
  const fromServer = { pairs: [pair("sp_c", "/Users/a/Docs", { count: 12, heldAt: 7, direction: "remote" })] };
  assert.deepEqual(heldDeletionQuestion(fromServer, "sp_c"), { localPath: "/Users/a/Docs", count: 12, direction: "remote", heldAt: 7 });
});

test("nothing to ask when the pair has no hold, does not exist, or the hold is empty", () => {
  assert.equal(heldDeletionQuestion(status, "sp_b"), null);
  assert.equal(heldDeletionQuestion(status, "sp_gone"), null);
  assert.equal(heldDeletionQuestion(status, ""), null);
  assert.equal(heldDeletionQuestion({ pairs: [pair("sp_z", "/x", { count: 0, heldAt: 1 })] }, "sp_z"), null);
});

test("a yes applies to the same hold, also when it shrank meanwhile", () => {
  const asked = heldDeletionQuestion(status, "sp_a")!;
  assert.equal(stillTheHoldAsked(asked, { ...asked }), true);
  assert.equal(stillTheHoldAsked(asked, { ...asked, count: 900 }), true);
});

test("a yes is not applied to a different hold, a moved pair, more files, or no hold", () => {
  const asked = heldDeletionQuestion(status, "sp_a")!;
  assert.equal(stillTheHoldAsked(asked, null), false);
  assert.equal(stillTheHoldAsked(asked, { ...asked, heldAt: 51 }), false);
  assert.equal(stillTheHoldAsked(asked, { ...asked, localPath: "/Users/a/Other" }), false);
  assert.equal(stillTheHoldAsked(asked, { ...asked, count: 1235 }), false);
  // The same hold could not change direction, but a yes to one question is
  // never applied to the other.
  assert.equal(stillTheHoldAsked(asked, { ...asked, direction: "remote" }), false);
});
