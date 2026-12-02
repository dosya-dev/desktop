import { test } from "node:test";
import assert from "node:assert/strict";

import { rememberThumb415, isKnownThumb415, clearThumb415, thumb415Size } from "./thumb-415.ts";

test("a remembered 415 is known for that file, version and size only", () => {
  clearThumb415();
  rememberThumb415("f1", 3, 256);
  assert.equal(isKnownThumb415("f1", 3, 256), true);
  assert.equal(isKnownThumb415("f1", 4, 256), false);
  assert.equal(isKnownThumb415("f1", 3, 512), false);
});

test("the 415 memory keeps the 2,000 most recent tiles and clears at logout", () => {
  clearThumb415();
  for (let i = 0; i < 2_100; i++) rememberThumb415(`f${i}`, 1, 256);
  assert.equal(thumb415Size(), 2_000);
  assert.equal(isKnownThumb415("f0", 1, 256), false);
  assert.equal(isKnownThumb415("f2099", 1, 256), true);
  clearThumb415();
  assert.equal(thumb415Size(), 0);
});
