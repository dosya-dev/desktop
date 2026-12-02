import { test } from "node:test";
import assert from "node:assert/strict";
import { Semaphore, runPool } from "./pool.ts";

// The resource budget moves limits while transfers are in flight; these pin
// that a moved limit takes effect without a restart.

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

test("a shrunk semaphore drains its surplus before admitting a waiter", async () => {
  const sem = new Semaphore(3);
  await sem.acquire(); await sem.acquire(); await sem.acquire();
  let admitted = 0;
  void sem.acquire().then(() => { admitted++; });
  sem.updateMax(1);
  sem.release(); // 2 in use, limit 1: the waiter must still wait
  await tick();
  assert.equal(admitted, 0);
  sem.release(); // 1 in use: still at the limit
  await tick();
  assert.equal(admitted, 0);
  sem.release(); // 0 in use: now the waiter gets the one permit
  await tick();
  assert.equal(admitted, 1);
  assert.equal(sem.inUse, 1);
});

test("a grown semaphore admits waiters at once", async () => {
  const sem = new Semaphore(1);
  await sem.acquire();
  let admitted = 0;
  void sem.acquire().then(() => { admitted++; });
  void sem.acquire().then(() => { admitted++; });
  sem.updateMax(3);
  await tick();
  assert.equal(admitted, 2);
});

test("runPool never runs more than size() at once and follows a live change", async () => {
  let limit = 4;
  let inFlight = 0;
  const peaks: number[] = [];
  const items = Array.from({ length: 40 }, (_, i) => i);
  await runPool(items, () => limit, async (i) => {
    inFlight++;
    peaks.push(inFlight);
    assert.ok(inFlight <= Math.max(limit, 4), `in flight ${inFlight} over the limit`);
    await tick();
    if (i === 8) limit = 1; // memory pressure arrives mid-run
    inFlight--;
  });
  // After the drop, the tail of the run is strictly one at a time.
  assert.deepEqual(peaks.slice(-10), Array(10).fill(1));
  assert.ok(Math.max(...peaks) <= 4);
});

test("runPool grows into a raised limit", async () => {
  let limit = 1;
  let inFlight = 0;
  let peak = 0;
  await runPool(Array.from({ length: 30 }, (_, i) => i), () => limit, async (i) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    if (i === 2) limit = 5;
    await tick();
    inFlight--;
  });
  assert.ok(peak > 1, "the pool never grew");
  assert.ok(peak <= 5);
});

test("runPool stops on shouldStop and rethrows the first error after the rest settle", async () => {
  const seen: number[] = [];
  let stop = false;
  await runPool([1, 2, 3, 4, 5], () => 1, async (i) => { seen.push(i); if (i === 2) stop = true; }, () => stop);
  assert.deepEqual(seen, [1, 2]);

  let settledAfter = false;
  await assert.rejects(
    runPool([1, 2, 3], () => 3, async (i) => {
      if (i === 1) throw new Error("boom");
      await tick();
      settledAfter = true;
    }),
    /boom/,
  );
  assert.equal(settledAfter, true);
});
