import { test } from "node:test";
import assert from "node:assert/strict";
import { holdNote, MAX_HELD_NOTES } from "./held-notes.ts";

test("a holding set keeps only the newest ten", () => {
  const held = new Set<number>();
  for (let i = 0; i < 25; i++) holdNote(held, i);
  assert.equal(held.size, MAX_HELD_NOTES);
  assert.deepEqual([...held], [15, 16, 17, 18, 19, 20, 21, 22, 23, 24]);
});

test("under the cap nothing is dropped", () => {
  const held = new Set<string>();
  holdNote(held, "a");
  holdNote(held, "b");
  assert.deepEqual([...held], ["a", "b"]);
});
