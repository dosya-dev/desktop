import { test } from "node:test";
import assert from "node:assert/strict";
import { PickedFolders, PICK_GRANT_TTL_MS } from "./picked-folders.ts";
import { NOT_PICKED_MESSAGE, syncRootRefusal } from "./sync-root-gate.ts";

/**
 * Bounty 2026-12-12: a folder picked once stayed granted for the whole
 * session, so a script in the renderer could reuse the pick - a second pair
 * on the same folder with its own destination and mode, or an existing pair
 * retargeted onto it - with no dialog. A pick is now single-use (take) and
 * expires when nobody uses it.
 */

const HOME = "/home/firat";
const DIR = `${HOME}/Documents/Photos`;

function clocked(ttlMs?: number) {
  const clock = { now: 1_000_000 };
  const picked = new PickedFolders("linux", undefined, () => clock.now, ttlMs);
  return { clock, picked };
}

test("one pick is good for one use", () => {
  const { picked } = clocked();
  picked.remember(DIR);
  assert.ok(picked.take(DIR));
  assert.equal(picked.has(DIR), false);
  assert.equal(picked.take(DIR), null);
});

test("after the pick is spent the sync-root gate refuses the same folder again", () => {
  const { picked } = clocked();
  const deps = { picked, platform: "linux" as const, home: HOME, tmpDir: "/tmp", realpath: (p: string) => p };
  picked.remember(DIR);
  assert.equal(syncRootRefusal(DIR, deps), null);
  picked.take(DIR);
  assert.equal(syncRootRefusal(DIR, deps), NOT_PICKED_MESSAGE);
  // Picking again in the native dialog is what grants it again.
  picked.remember(DIR);
  assert.equal(syncRootRefusal(DIR, deps), null);
});

test("checking a pick does not spend it (the modal counts files, then creates the pair)", () => {
  const { picked } = clocked();
  picked.remember(DIR);
  assert.equal(picked.has(DIR), true);
  assert.equal(picked.has(DIR), true);
  assert.ok(picked.take(DIR));
});

test("two requests racing on one pick: only the first takes it", () => {
  const { picked } = clocked();
  picked.remember(DIR);
  const results = [picked.take(DIR), picked.take(`${DIR}/`), picked.take(`${HOME}/Documents/./Photos`)];
  assert.equal(results.filter(Boolean).length, 1);
});

test("an unused pick expires", () => {
  const { picked, clock } = clocked();
  picked.remember(DIR);
  clock.now += PICK_GRANT_TTL_MS - 1;
  assert.equal(picked.has(DIR), true);
  clock.now += 1;
  assert.equal(picked.has(DIR), false);
  assert.equal(picked.take(DIR), null);
});

test("the lifetime is minutes, not the session", () => {
  assert.ok(PICK_GRANT_TTL_MS >= 60_000 && PICK_GRANT_TTL_MS <= 15 * 60_000);
});

test("picking the same folder again renews the deadline", () => {
  const { picked, clock } = clocked(1000);
  picked.remember(DIR);
  clock.now += 900;
  picked.remember(DIR);
  clock.now += 900;
  assert.equal(picked.has(DIR), true);
  clock.now += 100;
  assert.equal(picked.has(DIR), false);
});

test("a failed use hands the pick back with its ORIGINAL deadline", () => {
  const { picked, clock } = clocked(1000);
  picked.remember(DIR);
  clock.now += 400;
  const grant = picked.take(DIR)!;
  clock.now += 100;
  picked.restore(grant);
  assert.equal(picked.has(DIR), true);
  // 500 ms left of the original 1000, not a fresh 1000.
  clock.now += 499;
  assert.equal(picked.has(DIR), true);
  clock.now += 1;
  assert.equal(picked.has(DIR), false);
});

test("a pick that expired while its use was failing is not handed back", () => {
  const { picked, clock } = clocked(1000);
  picked.remember(DIR);
  const grant = picked.take(DIR)!;
  clock.now += 1000;
  picked.restore(grant);
  assert.equal(picked.has(DIR), false);
});

test("handing a pick back never shortens a newer pick of the same folder", () => {
  const { picked, clock } = clocked(1000);
  picked.remember(DIR);
  const grant = picked.take(DIR)!;
  clock.now += 500;
  picked.remember(DIR); // the user picked it again: valid until +1500
  picked.restore(grant); // the old one was valid until +1000
  clock.now += 900;
  assert.equal(picked.has(DIR), true);
});

test("a pick blesses that folder only: not its parent, a child or a sibling", () => {
  const { picked } = clocked();
  picked.remember(DIR);
  for (const p of [`${HOME}/Documents`, `${DIR}/2026`, `${HOME}/Documents/Photos2`, "", undefined, 7]) {
    assert.equal(picked.take(p), null, String(p));
  }
  assert.equal(picked.has(DIR), true);
});

test("case-insensitive platforms match the picker's spelling, Linux does not", () => {
  const mac = new PickedFolders("darwin", undefined, () => 0);
  mac.remember("/Users/Firat/Photos");
  assert.ok(mac.take("/users/firat/photos/"));
  const linux = new PickedFolders("linux", undefined, () => 0);
  linux.remember("/home/Firat/Photos");
  assert.equal(linux.take("/home/firat/photos"), null);
});

test("expired picks are dropped, so the store does not grow all session", () => {
  const { picked, clock } = clocked(1000);
  for (let i = 0; i < 50; i++) picked.remember(`${HOME}/d${i}`);
  clock.now += 1000;
  picked.remember(DIR);
  assert.equal((picked as unknown as { grants: Map<string, number> }).grants.size, 1);
});
