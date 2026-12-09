import { test } from "node:test";
import assert from "node:assert/strict";
import { rendererPairUpdate } from "./pair-update-fields.ts";

/**
 * Bounty report 2026-12-09: sync:update-pair passed every renderer-supplied
 * field to engine.updatePair, so a renderer script could retarget a pair
 * (workspaceId, remoteFolderId), flip it to push and clear its excludes with
 * no dialog. Only "Reselect folder"'s { localPath, bookmark } is accepted now.
 */

test("accepts the Reselect folder update", () => {
  assert.deepEqual(rendererPairUpdate({ localPath: "/Users/a/Docs", bookmark: "Ym0=" }), {
    localPath: "/Users/a/Docs",
    bookmark: "Ym0=",
  });
  assert.deepEqual(rendererPairUpdate({ localPath: "/Users/a/Docs", bookmark: null }), {
    localPath: "/Users/a/Docs",
    bookmark: null,
  });
});

test("refuses retargeting, mode and exclude changes", () => {
  for (const updates of [
    { workspaceId: "ws_attacker" },
    { remoteFolderId: "fo_attacker" },
    { syncMode: "push" },
    { excludedPatterns: [] },
    { localPath: "/Users/a/Docs", workspaceId: "ws_attacker", remoteFolderId: "fo_x", syncMode: "push", excludedPatterns: [] },
    { enabled: true },
    { id: "sp_other" },
  ]) {
    assert.throws(() => rendererPairUpdate(updates), /cannot be changed here/, JSON.stringify(updates));
  }
});

test("refuses malformed input", () => {
  for (const updates of [null, undefined, "x", [], {}, { localPath: 1 }, { bookmark: 5 }]) {
    assert.throws(() => rendererPairUpdate(updates), JSON.stringify(updates));
  }
});
