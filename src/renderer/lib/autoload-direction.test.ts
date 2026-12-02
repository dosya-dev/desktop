import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mayAutoLoad, directionOf, initialGate, noteUserInput, mayAutoLoadNow, noteAutoLoad, directionOfWheel, directionOfKey, FREE_FILLS,
  type AutoloadGate,
} from "./autoload-direction.ts";

test("without a scroll only the next page loads on its own", () => {
  assert.equal(mayAutoLoad("next", "none"), true);
  assert.equal(mayAutoLoad("previous", "none"), false);
});

test("each end follows the scroll direction, so the two can never alternate unprompted", () => {
  assert.equal(mayAutoLoad("next", "down"), true);
  assert.equal(mayAutoLoad("previous", "down"), false);
  assert.equal(mayAutoLoad("next", "up"), false);
  assert.equal(mayAutoLoad("previous", "up"), true);
  for (const dir of ["none", "up", "down"] as const) {
    assert.notEqual(mayAutoLoad("next", dir) && mayAutoLoad("previous", dir), true);
  }
});

test("direction ignores jitter and keeps the last real one", () => {
  assert.equal(directionOf(100, 50, "none"), "up");
  assert.equal(directionOf(100, 150, "up"), "down");
  assert.equal(directionOf(100, 101, "up"), "up");
  assert.equal(directionOf(100, 99, "down"), "down");
});

/** Run the sentinel loop the grid runs: while an end may load, it does. */
function drain(g: AutoloadGate, end: "next" | "previous", cap = 100): { g: AutoloadGate; loads: number } {
  let loads = 0;
  while (loads < cap && mayAutoLoadNow(end, g)) {
    g = noteAutoLoad(g);
    loads++;
  }
  return { g, loads };
}

test("a tall screen fills at most FREE_FILLS pages with no input, then waits for the button", () => {
  const { g, loads } = drain(initialGate(), "next");
  assert.equal(loads, FREE_FILLS);
  assert.equal(mayAutoLoadNow("next", g), false);
  assert.equal(mayAutoLoadNow("previous", g), false);
});

test("each auto-load spends one input: a sentinel stuck in range cannot walk the feed", () => {
  let g = noteUserInput(initialGate(), "down");
  assert.equal(drain(g, "next").loads, 1);
  g = drain(g, "next").g;
  g = noteUserInput(g, "down");
  assert.equal(mayAutoLoadNow("next", g), true);
});

test("the first input ends the free fills", () => {
  let g = noteAutoLoad(initialGate());
  g = noteUserInput(g, "down");
  g = noteAutoLoad(g);
  assert.equal(mayAutoLoadNow("next", g), false);
});

test("loads alone never turn the direction around (the anchor's own scrolls are not input)", () => {
  // The 11-28 loop: next drops the head, the anchor scrolls up, previous
  // loads, the anchor scrolls down... Only noteUserInput changes `dir`, so
  // after one down input the previous end never becomes eligible.
  let g = noteUserInput(initialGate(), "down");
  let previousLoads = 0;
  for (let i = 0; i < 50; i++) {
    if (mayAutoLoadNow("previous", g)) previousLoads++;
    if (mayAutoLoadNow("next", g)) g = noteAutoLoad(g);
  }
  assert.equal(previousLoads, 0);
});

test("turning around takes an input in the new direction", () => {
  let g = noteUserInput(initialGate(), "down");
  assert.equal(mayAutoLoadNow("previous", g), false);
  g = noteUserInput(g, "up");
  assert.equal(mayAutoLoadNow("previous", g), true);
  assert.equal(mayAutoLoadNow("next", g), false);
  g = noteUserInput(g, "none");
  assert.equal(g.dir, "up");
});

test("wheel and keys map to directions", () => {
  assert.equal(directionOfWheel(-3), "up");
  assert.equal(directionOfWheel(40), "down");
  assert.equal(directionOfWheel(0), "none");
  assert.equal(directionOfKey("PageUp"), "up");
  assert.equal(directionOfKey("Home"), "up");
  assert.equal(directionOfKey("ArrowDown"), "down");
  assert.equal(directionOfKey("End"), "down");
  assert.equal(directionOfKey(" "), "down");
  assert.equal(directionOfKey(" ", true), "up");
  assert.equal(directionOfKey("a"), null);
});
