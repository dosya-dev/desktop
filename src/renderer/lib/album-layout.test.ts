import { test } from "node:test";
import assert from "node:assert/strict";
import { ALBUM_LAYOUTS, layoutOf, storyDayKey } from "./album-layout.ts";

test("layouts are gallery, trip, story, board", () => {
  assert.deepEqual([...ALBUM_LAYOUTS], ["gallery", "trip", "story", "board"]);
});

test("layoutOf keeps a known layout and falls back to gallery for unknown, null or missing", () => {
  for (const l of ALBUM_LAYOUTS) assert.equal(layoutOf({ layout: l }), l);
  assert.equal(layoutOf({ layout: "mosaic" }), "gallery");
  assert.equal(layoutOf({ layout: null }), "gallery");
  assert.equal(layoutOf({}), "gallery");
});

test("storyDayKey is the UTC date of the taken time", () => {
  assert.equal(storyDayKey(Date.UTC(2026, 0, 2, 23, 59, 59) / 1000), "2026-01-02");
  assert.equal(storyDayKey(Date.UTC(2026, 0, 3, 0, 0, 0) / 1000), "2026-01-03");
  assert.equal(storyDayKey(0), "1970-01-01");
});
