import { test } from "node:test";
import assert from "node:assert/strict";

import { isPlayerPlaying, onPlayerHoldChange, onPlayerPlayingChange, playerHoldsWindow, setMiniPlayerOpen, setPlayerPlaying, setUploadsRunning } from "./player-state.ts";

/** Run with `npm run test:unit`. The flag ipc.ts writes and index.ts forwards to the reclaimer. */

test("listeners hear only real changes, and unsubscribe stops them", () => {
  const heard: boolean[] = [];
  const off = onPlayerPlayingChange((p) => heard.push(p));
  setPlayerPlaying(true);
  setPlayerPlaying(true);
  assert.equal(isPlayerPlaying(), true);
  setPlayerPlaying(false);
  off();
  setPlayerPlaying(true);
  assert.deepEqual(heard, [true, false]);
  setPlayerPlaying(false);
});

test("an open mini window holds the reclaim while paused; it lets go only when neither plays nor is open", () => {
  const heard: boolean[] = [];
  const off = onPlayerHoldChange((h) => heard.push(h));
  setPlayerPlaying(true);
  setMiniPlayerOpen(true);
  setPlayerPlaying(false); // paused from the mini window
  assert.equal(playerHoldsWindow(), true);
  setMiniPlayerOpen(false);
  assert.equal(playerHoldsWindow(), false);
  setMiniPlayerOpen(true); // a mini window opened over a paused queue
  setMiniPlayerOpen(false);
  off();
  assert.deepEqual(heard, [true, false, true, false]);
});

test("running uploads hold the reclaim too, and let go when they end", () => {
  const heard: boolean[] = [];
  const off = onPlayerHoldChange((h) => heard.push(h));
  setUploadsRunning(true);
  assert.equal(playerHoldsWindow(), true);
  assert.equal(isPlayerPlaying(), false);
  setPlayerPlaying(true);
  setUploadsRunning(false);
  assert.equal(playerHoldsWindow(), true); // the music still plays
  setPlayerPlaying(false);
  off();
  assert.deepEqual(heard, [true, false]);
});
