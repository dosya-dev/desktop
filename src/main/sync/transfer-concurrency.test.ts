import { test } from "node:test";
import assert from "node:assert/strict";
import {
  directConcurrencyFor,
  partConcurrencyFor,
  PARTS_PER_FILE,
  TRANSFER_CONCURRENCY_CAP,
  TINY_FILE_MAX_BYTES,
  TINY_TRANSFER_CONCURRENCY_CAP,
} from "./transfer-concurrency.ts";

test("the default setting (3) gives 6 standard workers, not 18", () => {
  // The old base*6 formula turned "max 3 transfers" into 18-36 unpaced PUTs,
  // which saturated a residential uplink and took the whole network down
  // (2026-08-20 stress test). base*2 keeps the setting honest.
  assert.equal(directConcurrencyFor(3, 5 * 1024 * 1024), 6);
  assert.equal(directConcurrencyFor(3, Number.POSITIVE_INFINITY), 6);
});

test("tiny-file chunks run twice as deep as standard", () => {
  assert.equal(directConcurrencyFor(3, TINY_FILE_MAX_BYTES), 12);
  assert.equal(directConcurrencyFor(3, 1), 12);
});

test("the tiny boundary is inclusive", () => {
  assert.equal(directConcurrencyFor(3, TINY_FILE_MAX_BYTES + 1), 6);
});

test("caps hold for high settings", () => {
  assert.equal(directConcurrencyFor(100, 5 * 1024 * 1024), TRANSFER_CONCURRENCY_CAP);
  assert.equal(directConcurrencyFor(100, 1), TINY_TRANSFER_CONCURRENCY_CAP);
  assert.equal(TRANSFER_CONCURRENCY_CAP, 12);
  assert.equal(TINY_TRANSFER_CONCURRENCY_CAP, 16);
});

test("a 1-transfer setting stays close to 1: 2 std, 4 tiny", () => {
  assert.equal(directConcurrencyFor(1, 5 * 1024 * 1024), 2);
  assert.equal(directConcurrencyFor(1, 1), 4);
});

test("bogus base values degrade to the minimum, not NaN", () => {
  assert.equal(directConcurrencyFor(0, 1024), 4); // tiny path: std 2 * 2
  assert.equal(directConcurrencyFor(0, 5 * 1024 * 1024), 2);
  assert.equal(directConcurrencyFor(NaN as unknown as number, 5 * 1024 * 1024), 2);
});

test("an empty chunk (max 0 bytes) counts as tiny and stays harmless", () => {
  // reduce(..., 0) over zero uploads yields 0; the worker count is then
  // clamped by Math.min(workers, uploads.length) at the call site anyway.
  assert.equal(directConcurrencyFor(3, 0), 12);
});

test("the budget's transfer ceiling caps tiny-file depth at twice the ceiling", () => {
  assert.equal(directConcurrencyFor(3, 1, 3), 6);   // low tier: 6, not 12
  assert.equal(directConcurrencyFor(3, 1, 6), 12);  // standard tier: unchanged
  assert.equal(directConcurrencyFor(1, 1, 1), 2);   // critical: never below standard
  assert.equal(directConcurrencyFor(3, 5 * 1024 * 1024, 3), 6); // non-tiny untouched
});

test("one large file alone gets four parts at once", () => {
  assert.equal(PARTS_PER_FILE, 4);
  assert.equal(partConcurrencyFor(3), 4); // the default setting
  assert.equal(partConcurrencyFor(2), 4);
});

test("many large files together get no more streams than the setting allowed when each was one", () => {
  assert.equal(partConcurrencyFor(4), 4);
  assert.equal(partConcurrencyFor(6), 6); // the highest ceiling the budget gives
});

test("a 1-transfer setting, and a budget down to one, get two parts", () => {
  assert.equal(partConcurrencyFor(1), 2);
  assert.equal(partConcurrencyFor(0), 2);
  assert.equal(partConcurrencyFor(NaN as unknown as number), 2);
});
