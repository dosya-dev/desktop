import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BudgetController,
  SAMPLE_ACTIVE_MS,
  availableMemoryBytes,
  deviceFactsFor,
  describeBudget,
  engineExecArgv,
  normalizeThermal,
  nextSampleDelayMs,
  nudgeDelayMs,
  SAMPLE_REARM_MS,
  readOverrides,
  shouldSample,
  sumWorkingSetBytes,
} from "./resource-monitor-core.ts";
import { APP_MEMORY_HARD_LIMIT, APP_MEMORY_SOFT_LIMIT } from "./resource-budget.ts";

/**
 * Run with `npm run test:unit`. The electron half (resource-monitor.ts) only
 * reads the machine and moves budgets around; every decision is here.
 */

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const NONE = { pressure: null, tier: null } as const;
const laptop = { totalMemBytes: 16 * GiB, cpuCount: 8 };
const calm = { appWorkingSetBytes: 300 * MiB, availableMemBytes: 6 * GiB };

test("samples every 30 s while a window is visible or sync is active", () => {
  assert.equal(nextSampleDelayMs({ windowVisible: true, syncActive: false }), SAMPLE_ACTIVE_MS);
  assert.equal(nextSampleDelayMs({ windowVisible: false, syncActive: true }), SAMPLE_ACTIVE_MS);
  assert.equal(nextSampleDelayMs({ windowVisible: true, syncActive: true, onBattery: true }), SAMPLE_ACTIVE_MS);
  assert.equal(SAMPLE_ACTIVE_MS, 30_000);
});

test("the timer stops with no window visible and nothing syncing", () => {
  assert.equal(nextSampleDelayMs({ windowVisible: false, syncActive: false }), null);
  assert.equal(nextSampleDelayMs({ windowVisible: false, syncActive: false, onBattery: false }), null);
});

test("hidden on battery skips sampling and stops, unless sync is running", () => {
  assert.equal(shouldSample({ windowVisible: false, syncActive: false, onBattery: true }), false);
  assert.equal(nextSampleDelayMs({ windowVisible: false, syncActive: false, onBattery: true }), null);
  assert.equal(shouldSample({ windowVisible: false, syncActive: true, onBattery: true }), true, "sync on battery with no window samples");
  assert.equal(nextSampleDelayMs({ windowVisible: false, syncActive: true, onBattery: true }), SAMPLE_ACTIVE_MS);
  assert.equal(shouldSample({ windowVisible: true, syncActive: false, onBattery: true }), true);
  assert.equal(shouldSample({ windowVisible: false, syncActive: true }), true, "unknown power source samples");
});

const MB_KB = 1024; // one MB in KB
const GB_KB = 1024 * 1024; // one GB in KB

test("a Mac with a warm file cache is not short of memory", () => {
  // Measured shape, 2026-11-27: 77 MB "free" on a 16 GB Mac doing nothing.
  const info = { total: 16 * GB_KB, free: 70 * MB_KB, fileBacked: 2 * GB_KB, purgeable: 0 };
  const avail = availableMemoryBytes(info, "darwin", 70 * MiB);
  assert.equal(avail, 70 * MiB + 2 * GiB);
  const c = new BudgetController(laptop, NONE);
  const obs = c.observe({ appWorkingSetBytes: 400 * MiB, availableMemBytes: avail });
  assert.equal(obs.instant, "normal");
  assert.equal(obs.budget.pressure, "normal");
});

test("a Mac that really is out of memory still reads as pressure", () => {
  const c = new BudgetController(laptop, NONE);
  const tight = availableMemoryBytes({ total: 16 * GB_KB, free: 40 * MB_KB, fileBacked: 120 * MB_KB, purgeable: 20 * MB_KB }, "darwin", 0);
  assert.equal(c.observe({ appWorkingSetBytes: 400 * MiB, availableMemBytes: tight }).instant, "critical");
  const low = availableMemoryBytes({ total: 16 * GB_KB, free: 100 * MB_KB, fileBacked: 500 * MB_KB, purgeable: 50 * MB_KB }, "darwin", 0);
  assert.equal(new BudgetController(laptop, NONE).observe({ appWorkingSetBytes: 400 * MiB, availableMemBytes: low }).instant, "elevated");
  // The app's own footprint is the first signal, whatever the system says.
  const roomy = availableMemoryBytes({ total: 16 * GB_KB, free: 8 * GB_KB }, "darwin", 0);
  assert.equal(new BudgetController(laptop, NONE).observe({ appWorkingSetBytes: APP_MEMORY_HARD_LIMIT.standard, availableMemBytes: roomy }).instant, "critical");
});

test("Linux uses MemAvailable, Windows uses free, junk falls back to os.freemem", () => {
  assert.equal(availableMemoryBytes({ total: 8 * GB_KB, free: 100 * MB_KB, available: 3 * GB_KB }, "linux", 1), 3 * GiB);
  assert.equal(availableMemoryBytes({ total: 8 * GB_KB, free: 100 * MB_KB }, "linux", 1), 100 * MiB, "old kernels: MemFree");
  assert.equal(availableMemoryBytes({ total: 8 * GB_KB, free: 2 * GB_KB, fileBacked: 9 * GB_KB }, "win32", 1), 2 * GiB);
  assert.equal(availableMemoryBytes(null, "darwin", 123), 123);
  assert.equal(availableMemoryBytes({ free: NaN }, "darwin", 456), 456);
  assert.equal(availableMemoryBytes({ total: 4 * GB_KB, free: 3 * GB_KB, fileBacked: 3 * GB_KB }, "darwin", 0), 4 * GiB, "never above total");
});

test("working set is summed across processes and converted from KB", () => {
  const metrics = [
    { memory: { workingSetSize: 100_000 } },
    { memory: { workingSetSize: 50_000 } },
    { memory: {} },
    {},
    { memory: { workingSetSize: Number.NaN } },
  ];
  assert.equal(sumWorkingSetBytes(metrics), 150_000 * 1024);
  assert.equal(sumWorkingSetBytes([]), 0);
});

test("env overrides accept only the documented values", () => {
  assert.deepEqual(readOverrides({}), { pressure: null, tier: null });
  assert.deepEqual(readOverrides({ DOSYA_FORCE_PRESSURE: "critical", DOSYA_FORCE_TIER: "low" }), {
    pressure: "critical",
    tier: "low",
  });
  assert.deepEqual(readOverrides({ DOSYA_FORCE_PRESSURE: " Elevated " }).pressure, "elevated");
  assert.equal(readOverrides({ DOSYA_FORCE_PRESSURE: "panic" }).pressure, null);
  assert.equal(readOverrides({ DOSYA_FORCE_TIER: "high" }).tier, null);
});

test("forcing the low tier turns a big machine into a low-end one", () => {
  assert.deepEqual(deviceFactsFor(laptop, null), laptop);
  const c = new BudgetController(laptop, { pressure: null, tier: "low" });
  assert.equal(c.budget.tier, "low");
  assert.ok(c.facts.totalMemBytes <= 4 * GiB);
});

test("starts at normal pressure with the device budget", () => {
  const c = new BudgetController(laptop, NONE);
  assert.equal(c.budget.tier, "standard");
  assert.equal(c.budget.pressure, "normal");
});

test("a calm sample changes nothing", () => {
  const c = new BudgetController(laptop, NONE);
  const obs = c.observe(calm);
  assert.equal(obs.changed, false);
  assert.equal(obs.budget.pressure, "normal");
});

test("crossing the soft limit escalates at once and relaxes only after three calm samples", () => {
  const c = new BudgetController(laptop, NONE);
  const hot = { appWorkingSetBytes: APP_MEMORY_SOFT_LIMIT.standard + MiB, availableMemBytes: 6 * GiB };
  const up = c.observe(hot);
  assert.equal(up.changed, true);
  assert.equal(up.budget.pressure, "elevated");

  assert.equal(c.observe(calm).changed, false);
  assert.equal(c.observe(calm).changed, false);
  const down = c.observe(calm);
  assert.equal(down.changed, true);
  assert.equal(down.budget.pressure, "normal");
});

test("critical pressure never asks for the HTTP cache to be cleared", () => {
  const c = new BudgetController(laptop, NONE);
  const crit = { appWorkingSetBytes: APP_MEMORY_HARD_LIMIT.standard + MiB, availableMemBytes: 6 * GiB };
  const obs = c.observe(crit);
  assert.equal(obs.budget.pressure, "critical");
  assert.equal("clearCache" in obs, false);
});

test("serious thermal state counts as elevated pressure", () => {
  const c = new BudgetController(laptop, NONE);
  assert.equal(c.observe({ ...calm, thermal: "serious" }).budget.pressure, "elevated");
});

test("a forced pressure holds whatever the samples say", () => {
  const c = new BudgetController(laptop, { pressure: "elevated", tier: null });
  assert.equal(c.budget.pressure, "elevated");
  const obs = c.observe(calm);
  assert.equal(obs.changed, false);
  assert.equal(obs.budget.pressure, "elevated");

  const crit = new BudgetController(laptop, { pressure: "critical", tier: null });
  assert.equal(crit.observe(calm).budget.pressure, "critical");
});

test("thermal values outside the known set are dropped", () => {
  assert.equal(normalizeThermal("fair"), "fair");
  assert.equal(normalizeThermal("melting"), undefined);
  assert.equal(normalizeThermal(undefined), undefined);
});

test("the log line names tier, pressure and the sample", () => {
  const c = new BudgetController(laptop, NONE);
  const line = describeBudget(c.budget, { appWorkingSetBytes: 512 * MiB, availableMemBytes: 2 * GiB, thermal: "serious", onBattery: true });
  assert.match(line, /tier=standard/);
  assert.match(line, /pressure=normal/);
  assert.match(line, /app=512MB/);
  assert.match(line, /avail=2048MB/);
  assert.match(line, /thermal=serious/);
  assert.match(line, /battery/);
});

test("the engine is forked with the budget's heap ceiling, and only a sane one", () => {
  assert.deepEqual(engineExecArgv(new BudgetController(laptop, NONE).budget), ["--js-flags=--max-old-space-size=1024"]);
  assert.deepEqual(engineExecArgv(new BudgetController(laptop, { pressure: null, tier: "low" }).budget), ["--js-flags=--max-old-space-size=512"]);
  assert.deepEqual(engineExecArgv(null), []);
  assert.deepEqual(engineExecArgv({ engineHeapMB: 16 }), []);
  assert.deepEqual(engineExecArgv({ engineHeapMB: Number.NaN }), []);
});

test("a nudge re-arms a stopped monitor and is a no-op while a timer is armed", () => {
  assert.equal(nudgeDelayMs(false), SAMPLE_REARM_MS);
  assert.equal(nudgeDelayMs(true), null);
});
