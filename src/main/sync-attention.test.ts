import { test } from "node:test";
import assert from "node:assert/strict";
import { AttentionTracker, REPEAT_MS } from "./sync-attention.ts";

const p = (status: string, pairId = "a") => ({ pairId, status, workspaceName: "W", remoteFolderName: "F", localPath: "C:\\F" });

test("notifies on the transition into a needs-attention state, not on start", () => {
  const t = new AttentionTracker();
  assert.equal(t.next([p("error")], false, 0).length, 0, "already broken at start: the window shows it");
  assert.equal(t.next([p("idle")], false, 1).length, 0);
  assert.equal(t.next([p("needs-confirmation")], false, 2).length, 1);
  assert.equal(t.next([p("needs-confirmation")], false, 3).length, 0, "not on every tick");
});

test("not while a dosya window is focused", () => {
  const t = new AttentionTracker();
  t.next([p("idle")], false, 0);
  assert.equal(t.next([p("error")], true, 1).length, 0);
});

test("a flapping folder notifies at most once per state per REPEAT_MS", () => {
  const t = new AttentionTracker();
  t.next([p("idle")], false, 0);
  assert.equal(t.next([p("error")], false, 1).length, 1);
  t.next([p("idle")], false, 2);
  assert.equal(t.next([p("error")], false, 3).length, 0);
  t.next([p("idle")], false, 4);
  assert.equal(t.next([p("error")], false, 1 + REPEAT_MS).length, 1);
});

test("paused and offline are not attention", () => {
  const t = new AttentionTracker();
  t.next([p("idle")], false, 0);
  assert.equal(t.next([p("paused")], false, 1).length, 0);
  assert.equal(t.next([p("offline")], false, 2).length, 0);
});

test("what came up while a window was focused is said once it is not", () => {
  const t = new AttentionTracker();
  t.next([p("idle")], true, 0);
  assert.equal(t.next([p("error")], true, 1).length, 0);
  assert.equal(t.next([p("error")], true, 2).length, 0);
  assert.equal(t.next([p("error")], false, 3).length, 1);
  assert.equal(t.next([p("error")], false, 4).length, 0);
  // Nothing to say when it was over before that.
  const fixed = new AttentionTracker();
  fixed.next([p("idle")], true, 0);
  fixed.next([p("error")], true, 1);
  fixed.next([p("idle")], true, 2);
  assert.equal(fixed.next([p("idle")], false, 3).length, 0);
});
