import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeBudget,
  deviceTier,
  pressureFromSample,
  PressureTracker,
  sanitizeBudget,
  pinBelowCritical,
  budgetsEqual,
  APP_MEMORY_HARD_LIMIT,
} from "./resource-budget.ts";

const GiB = 1024 ** 3;

test("a huge machine gets the same ceilings as an ordinary laptop", () => {
  const big = computeBudget({ totalMemBytes: 128 * GiB, cpuCount: 32 });
  const laptop = computeBudget({ totalMemBytes: 16 * GiB, cpuCount: 8 });
  assert.equal(big.tier, "standard");
  assert.ok(budgetsEqual(big, laptop));
});

test("small or few-core machines are low tier with lower limits", () => {
  assert.equal(deviceTier({ totalMemBytes: 4 * GiB, cpuCount: 8 }), "low");
  assert.equal(deviceTier({ totalMemBytes: 16 * GiB, cpuCount: 4 }), "low");
  assert.equal(deviceTier({ totalMemBytes: 8 * GiB, cpuCount: 8 }), "standard");
  const low = computeBudget({ totalMemBytes: 4 * GiB, cpuCount: 2 });
  const std = computeBudget({ totalMemBytes: 16 * GiB, cpuCount: 8 });
  assert.ok(low.engineHeapMB < std.engineHeapMB);
  assert.ok(low.transferCeiling < std.transferCeiling);
  assert.ok(low.sqliteCacheKiB < std.sqliteCacheKiB);
  assert.equal(low.reduceEffects, true);
});

test("garbage device facts fall back to the low tier", () => {
  assert.equal(deviceTier({ totalMemBytes: NaN, cpuCount: -1 }), "low");
});

test("pressure only lowers limits and keeps the heap ceiling", () => {
  const facts = { totalMemBytes: 16 * GiB, cpuCount: 8 };
  const n = computeBudget(facts, "normal");
  const e = computeBudget(facts, "elevated");
  const c = computeBudget(facts, "critical");
  for (const k of ["transferCeiling", "hashConcurrency", "sqliteCacheKiB", "heicMemEntries", "queryGcTimeMs", "maxListPages"] as const) {
    assert.ok(e[k] <= n[k], `${k} elevated`);
    assert.ok(c[k] <= e[k], `${k} critical`);
  }
  assert.equal(c.engineHeapMB, n.engineHeapMB);
  assert.equal(c.transferCeiling, 1);
  assert.equal(c.sqliteMmapBytes, 0);
  assert.equal(e.deferBackgroundWork, true);
  assert.equal(e.reduceEffects, true);
});

test("pressure from app footprint, free memory and thermal state", () => {
  const base = { availableMemBytes: 8 * GiB, totalMemBytes: 16 * GiB, appWorkingSetBytes: 300 * 1024 ** 2, tier: "standard" as const };
  assert.equal(pressureFromSample(base), "normal");
  assert.equal(pressureFromSample({ ...base, appWorkingSetBytes: 1.5 * GiB }), "elevated");
  assert.equal(pressureFromSample({ ...base, appWorkingSetBytes: APP_MEMORY_HARD_LIMIT.standard }), "critical");
  assert.equal(pressureFromSample({ ...base, availableMemBytes: 500 * 1024 ** 2 }), "elevated");
  assert.equal(pressureFromSample({ ...base, availableMemBytes: 100 * 1024 ** 2 }), "critical");
  assert.equal(pressureFromSample({ ...base, thermal: "serious" }), "elevated");
  assert.equal(pressureFromSample({ ...base, tier: "low", appWorkingSetBytes: 800 * 1024 ** 2 }), "elevated");
});

test("tracker escalates at once and relaxes one step after N calm samples", () => {
  const t = new PressureTracker(3);
  assert.equal(t.push("critical"), "critical");
  assert.equal(t.push("normal"), "critical");
  assert.equal(t.push("normal"), "critical");
  assert.equal(t.push("normal"), "elevated");
  assert.equal(t.push("elevated"), "elevated");
  assert.equal(t.push("normal"), "elevated");
  assert.equal(t.push("normal"), "elevated");
  assert.equal(t.push("normal"), "normal");
});

test("sanitize keeps valid fields and replaces junk with low-tier values", () => {
  const good = computeBudget({ totalMemBytes: 16 * GiB, cpuCount: 8 }, "elevated");
  assert.ok(budgetsEqual(sanitizeBudget(JSON.parse(JSON.stringify(good))), good));
  const junk = sanitizeBudget({ transferCeiling: "999", hashConcurrency: -4, tier: "huge" });
  assert.equal(junk.tier, "low");
  assert.equal(junk.transferCeiling, computeBudget({ totalMemBytes: 4 * GiB, cpuCount: 2 }).transferCeiling);
  assert.equal(sanitizeBudget(null).tier, "low");
});

test("sanitize clamps numbers into what a budget can hold", () => {
  const low = computeBudget({ totalMemBytes: 4 * GiB, cpuCount: 2 }, "critical");
  const std = computeBudget({ totalMemBytes: 16 * GiB, cpuCount: 8 }, "normal");
  const zero = sanitizeBudget({ transferCeiling: 0, engineHeapMB: 0, hashConcurrency: 0, queryGcTimeMs: 0, sqliteMmapBytes: 0 });
  assert.equal(zero.transferCeiling, 1);
  assert.equal(zero.hashConcurrency, 1);
  assert.equal(zero.engineHeapMB, low.engineHeapMB, "no heap below the low tier's");
  assert.equal(zero.queryGcTimeMs, low.queryGcTimeMs);
  assert.equal(zero.sqliteMmapBytes, 0, "mmap off is a real budget value");
  const huge = sanitizeBudget({ transferCeiling: 1e9, engineHeapMB: 1e9, sqliteCacheKiB: 1e12, opsHighWater: 1e9, maxListPages: 1e6 });
  assert.equal(huge.transferCeiling, std.transferCeiling);
  assert.equal(huge.engineHeapMB, std.engineHeapMB);
  assert.equal(huge.sqliteCacheKiB, std.sqliteCacheKiB);
  assert.equal(huge.opsHighWater, std.opsHighWater);
  assert.equal(huge.maxListPages, std.maxListPages);
  assert.equal(sanitizeBudget({ transferCeiling: 2.6 }).transferCeiling, 3, "counts are whole");
  for (const p of ["normal", "elevated", "critical"] as const) {
    for (const facts of [{ totalMemBytes: 4 * GiB, cpuCount: 2 }, { totalMemBytes: 16 * GiB, cpuCount: 8 }]) {
      const b = computeBudget(facts, p);
      assert.ok(budgetsEqual(sanitizeBudget(b), b), `${b.tier}/${p} survives unchanged`);
    }
  }
});

test("a pinned budget never rises above its tier's critical budget", () => {
  const facts = { totalMemBytes: 16 * GiB, cpuCount: 8 };
  const crit = computeBudget(facts, "critical");
  assert.ok(budgetsEqual(pinBelowCritical(computeBudget(facts, "normal")), crit));
  assert.ok(budgetsEqual(pinBelowCritical(computeBudget(facts, "elevated")), crit));
  assert.ok(budgetsEqual(pinBelowCritical(crit), crit));
  const lowFacts = { totalMemBytes: 4 * GiB, cpuCount: 2 };
  assert.ok(budgetsEqual(pinBelowCritical(computeBudget(lowFacts, "normal")), computeBudget(lowFacts, "critical")));
});
