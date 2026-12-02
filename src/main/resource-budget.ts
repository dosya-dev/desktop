/**
 * Resource budget: the one place that decides how much memory, CPU and GPU
 * work the app is allowed to spend.
 *
 * Policy (2026-11-27): act as if the user does NOT have spare capacity, even
 * when the machine is large. There is deliberately no "high" tier: a 64 GB
 * workstation gets the same ceilings as an ordinary 8 GB laptop, because the
 * user bought that memory for their own work, not for our caches. Small
 * machines get lower ceilings still, and live memory pressure lowers them
 * further until it passes.
 *
 * Pure and free of electron/node imports so main, the sync engine process and
 * the renderer can all share it, and so it is unit-testable under plain node.
 */

export type DeviceTier = "low" | "standard";
export type PressureLevel = "normal" | "elevated" | "critical";

export interface DeviceFacts {
  totalMemBytes: number;
  cpuCount: number;
}

export interface ResourceBudget {
  tier: DeviceTier;
  pressure: PressureLevel;

  // ── Sync engine (utility process) ─────────────────────────────────
  /** V8 old-space ceiling for the engine process, in MB (--max-old-space-size). */
  engineHeapMB: number;
  /** Upper bound on concurrent transfers, whatever the user setting says. */
  transferCeiling: number;
  /** Concurrent whole-file hash reads. */
  hashConcurrency: number;
  /** SQLite page cache, in KiB (PRAGMA cache_size = -N). */
  sqliteCacheKiB: number;
  /** SQLite mmap window, in bytes (PRAGMA mmap_size). */
  sqliteMmapBytes: number;
  /** Ops-queue backpressure marks for the scan producer. */
  opsHighWater: number;
  opsLowWater: number;
  /** When true, optional background work (hash backfill, block recording, delta chunking) waits. */
  deferBackgroundWork: boolean;

  // ── Renderer ──────────────────────────────────────────────────────
  /** In-flight HEIC decodes in the worker pool. */
  heicDecodeConcurrency: number;
  /** Decoded HEIC object URLs kept in memory. */
  heicMemEntries: number;
  /** Concurrent video poster frame grabs. */
  videoPosterConcurrency: number;
  /** Video poster object URLs kept in memory. */
  videoPosterEntries: number;
  /** react-query gcTime for inactive queries, in ms. */
  queryGcTimeMs: number;
  /** Infinite-query pages kept per list (older pages are dropped). */
  maxListPages: number;
  /** Extra rows rendered above/below the viewport in virtual lists. */
  virtualOverscanRows: number;
  /** Concurrent multipart part uploads from the renderer. */
  uploadPartConcurrency: number;
  /** Drop GPU-heavy decoration (backdrop blur, looping animations). */
  reduceEffects: boolean;
}

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

/**
 * Below ~7.5 GiB of RAM (4 and 6 GB machines; an "8 GB" Mac reports a full
 * 8 GiB) or with 4 or fewer logical cores, the machine is treated as low end.
 */
export function deviceTier(f: DeviceFacts): DeviceTier {
  const mem = Number.isFinite(f.totalMemBytes) && f.totalMemBytes > 0 ? f.totalMemBytes : 4 * GiB;
  const cpus = Number.isFinite(f.cpuCount) && f.cpuCount > 0 ? f.cpuCount : 2;
  if (mem < 7.5 * GiB || cpus <= 4) return "low";
  return "standard";
}

const BASE: Record<DeviceTier, Omit<ResourceBudget, "tier" | "pressure">> = {
  standard: {
    engineHeapMB: 1024,
    transferCeiling: 6,
    hashConcurrency: 3,
    sqliteCacheKiB: 32 * 1024,
    sqliteMmapBytes: 128 * MiB,
    opsHighWater: 20_000,
    opsLowWater: 5_000,
    deferBackgroundWork: false,
    heicDecodeConcurrency: 2,
    heicMemEntries: 150,
    videoPosterConcurrency: 2,
    videoPosterEntries: 200,
    queryGcTimeMs: 10 * 60_000,
    maxListPages: 20,
    virtualOverscanRows: 3,
    uploadPartConcurrency: 3,
    reduceEffects: false,
  },
  low: {
    engineHeapMB: 512,
    transferCeiling: 3,
    hashConcurrency: 1,
    sqliteCacheKiB: 8 * 1024,
    sqliteMmapBytes: 32 * MiB,
    opsHighWater: 8_000,
    opsLowWater: 2_000,
    deferBackgroundWork: false,
    heicDecodeConcurrency: 1,
    heicMemEntries: 60,
    videoPosterConcurrency: 1,
    videoPosterEntries: 80,
    queryGcTimeMs: 3 * 60_000,
    maxListPages: 10,
    virtualOverscanRows: 2,
    uploadPartConcurrency: 2,
    reduceEffects: true,
  },
};

/**
 * The budget for a device under a given pressure. Pressure only ever lowers
 * limits; the engine heap ceiling is fixed per tier because it is applied at
 * process start and cannot move afterwards.
 */
export function computeBudget(facts: DeviceFacts, pressure: PressureLevel = "normal"): ResourceBudget {
  const tier = deviceTier(facts);
  const b: ResourceBudget = { tier, pressure, ...BASE[tier] };
  if (pressure === "normal") return b;

  const half = (n: number, min: number) => Math.max(min, Math.floor(n / 2));
  b.transferCeiling = half(b.transferCeiling, 1);
  b.hashConcurrency = 1;
  b.sqliteCacheKiB = half(b.sqliteCacheKiB, 2 * 1024);
  b.sqliteMmapBytes = pressure === "critical" ? 0 : half(b.sqliteMmapBytes, 0);
  b.opsHighWater = half(b.opsHighWater, 2_000);
  b.opsLowWater = half(b.opsLowWater, 500);
  b.deferBackgroundWork = true;
  b.heicDecodeConcurrency = 1;
  b.heicMemEntries = half(b.heicMemEntries, 20);
  b.videoPosterConcurrency = 1;
  b.videoPosterEntries = half(b.videoPosterEntries, 20);
  b.queryGcTimeMs = half(b.queryGcTimeMs, 60_000);
  b.maxListPages = half(b.maxListPages, 3);
  b.virtualOverscanRows = 1;
  b.uploadPartConcurrency = half(b.uploadPartConcurrency, 1);
  b.reduceEffects = true;

  if (pressure === "critical") {
    b.transferCeiling = 1;
    b.heicMemEntries = Math.min(b.heicMemEntries, 20);
    b.videoPosterEntries = Math.min(b.videoPosterEntries, 20);
    b.queryGcTimeMs = 60_000;
    b.maxListPages = 3;
    b.uploadPartConcurrency = 1;
  }
  return b;
}

export interface PressureSample {
  /**
   * Memory the system could hand out without swapping, in bytes. NOT
   * os.freemem(): on macOS that counts only never-used pages, so a 16 GB Mac
   * with a warm file cache reads as 70 MB "free" and looked critically short
   * forever (measured 2026-11-27). See availableMemoryBytes() in
   * resource-monitor-core.ts for the per-platform proxy.
   */
  availableMemBytes: number;
  totalMemBytes: number;
  /** Sum of the working sets of every app process (app.getAppMetrics). */
  appWorkingSetBytes: number;
  tier: DeviceTier;
  onBattery?: boolean;
  /** macOS thermal state / Windows-Linux equivalents when known. */
  thermal?: "nominal" | "fair" | "serious" | "critical" | "unknown";
}

/** How much the whole app (all processes) may hold before it sheds caches. */
export const APP_MEMORY_SOFT_LIMIT: Record<DeviceTier, number> = {
  standard: 1.25 * GiB,
  low: 700 * MiB,
};
export const APP_MEMORY_HARD_LIMIT: Record<DeviceTier, number> = {
  standard: 2 * GiB,
  low: 1.1 * GiB,
};

/** Instantaneous pressure level for one sample; callers add hysteresis. */
export function pressureFromSample(s: PressureSample): PressureLevel {
  const free = Number.isFinite(s.availableMemBytes) ? s.availableMemBytes : Infinity;
  const total = Number.isFinite(s.totalMemBytes) && s.totalMemBytes > 0 ? s.totalMemBytes : Infinity;
  const app = Number.isFinite(s.appWorkingSetBytes) ? s.appWorkingSetBytes : 0;

  if (app >= APP_MEMORY_HARD_LIMIT[s.tier]) return "critical";
  if (free < 256 * MiB || free / total < 0.03) return "critical";
  if (s.thermal === "critical") return "critical";

  if (app >= APP_MEMORY_SOFT_LIMIT[s.tier]) return "elevated";
  if (free < 768 * MiB || free / total < 0.08) return "elevated";
  if (s.thermal === "serious") return "elevated";
  return "normal";
}

const RANK: Record<PressureLevel, number> = { normal: 0, elevated: 1, critical: 2 };

/**
 * Hysteresis: escalate immediately, relax only after `relaxAfter` consecutive
 * samples at a lower level, so a budget does not flap every sample.
 */
export class PressureTracker {
  private level: PressureLevel = "normal";
  private calmer = 0;
  private readonly relaxAfter: number;
  constructor(relaxAfter = 3) {
    this.relaxAfter = relaxAfter;
  }

  get current(): PressureLevel {
    return this.level;
  }

  /** Feed one instantaneous level; returns the (possibly unchanged) tracked level. */
  push(next: PressureLevel): PressureLevel {
    if (RANK[next] > RANK[this.level]) {
      this.level = next;
      this.calmer = 0;
    } else if (RANK[next] < RANK[this.level]) {
      this.calmer++;
      if (this.calmer >= this.relaxAfter) {
        this.level = RANK[this.level] === 2 ? "elevated" : "normal";
        this.calmer = 0;
      }
    } else {
      this.calmer = 0;
    }
    return this.level;
  }
}

export function budgetsEqual(a: ResourceBudget, b: ResourceBudget): boolean {
  for (const k of Object.keys(a) as (keyof ResourceBudget)[]) if (a[k] !== b[k]) return false;
  return true;
}

/**
 * The range a budget field may take: from the lowest the low tier ever goes
 * (under critical pressure) to the standard tier's normal value. Nothing
 * computeBudget produces falls outside it, so anything that does came from a
 * bug or a hostile message.
 */
function fieldBounds(): Record<string, [number, number]> {
  const lowest = computeBudget({ totalMemBytes: 4 * GiB, cpuCount: 2 }, "critical");
  const highest = computeBudget({ totalMemBytes: 16 * GiB, cpuCount: 8 }, "normal");
  const out: Record<string, [number, number]> = {};
  for (const k of Object.keys(highest) as (keyof ResourceBudget)[]) {
    const lo = lowest[k];
    const hi = highest[k];
    if (typeof lo !== "number" || typeof hi !== "number") continue;
    // 0 is a real value only where the budget itself uses it (the SQLite
    // mmap window, off under critical pressure). Everywhere else 0 would
    // mean "no transfers", "no cache", "no heap": the floor is 1.
    out[k] = [lo === 0 ? 0 : Math.max(1, Math.min(lo, hi)), Math.max(lo, hi)];
  }
  return out;
}

/**
 * Validate an untrusted budget crossing a process boundary. Junk falls back
 * to the low tier's value; a number outside what any budget can hold is
 * clamped into fieldBounds().
 */
export function sanitizeBudget(x: unknown): ResourceBudget {
  const fallback = computeBudget({ totalMemBytes: 4 * GiB, cpuCount: 2 });
  if (!x || typeof x !== "object") return fallback;
  const o = x as Record<string, unknown>;
  const bounds = fieldBounds();
  const out = { ...fallback };
  for (const k of Object.keys(fallback) as (keyof ResourceBudget)[]) {
    const v = o[k];
    if (typeof fallback[k] === "number" && typeof v === "number" && Number.isFinite(v)) {
      const [lo, hi] = bounds[k] ?? [1, Number.MAX_SAFE_INTEGER];
      (out as any)[k] = Math.min(hi, Math.max(lo, Math.round(v)));
    }
    if (typeof fallback[k] === "boolean" && typeof v === "boolean") (out as any)[k] = v;
  }
  if (o.tier === "low" || o.tier === "standard") out.tier = o.tier;
  if (o.pressure === "normal" || o.pressure === "elevated" || o.pressure === "critical") out.pressure = o.pressure;
  return out;
}

/**
 * The budget a sync engine runs on after it died of running out of memory:
 * never above the critical-pressure budget of its tier, whatever later
 * samples say. Every numeric field is the lower of the two, and optional
 * background work stays deferred.
 */
export function pinBelowCritical(b: ResourceBudget): ResourceBudget {
  const facts = b.tier === "low" ? { totalMemBytes: 4 * GiB, cpuCount: 2 } : { totalMemBytes: 16 * GiB, cpuCount: 8 };
  const crit = computeBudget(facts, "critical");
  const out = { ...b };
  for (const k of Object.keys(crit) as (keyof ResourceBudget)[]) {
    const c = crit[k];
    const v = b[k];
    if (typeof c === "number" && typeof v === "number") (out as any)[k] = Math.min(c, v);
  }
  out.pressure = "critical";
  out.deferBackgroundWork = true;
  out.reduceEffects = true;
  return out;
}
