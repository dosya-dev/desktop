// @vitest-environment node
//
// SyncEngine has the same TS parameter-property + extensionless-import shape
// as remote-client.ts and cannot load under Node's own type-stripping test
// runner (confirmed: `constructor(private max: number) {}` on Semaphore
// alone throws ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX). It runs on vitest instead,
// same as remote-client.maintenance.test.ts - see vitest.config.ts's include
// list and that file's header comment for the precedent.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SyncEngine } from "./index";
import { NULL_ENV } from "./env-provider";
import { EMPTY_PAIR_STATE, type SyncPair } from "./types";
import type { SyncStatus } from "./types";

/**
 * Round 3 fixes for two bugs found in the maintenance-pause plumbing:
 *
 * 1. The engine-level `maintenance` flag was only cleared in clearOffline,
 *    but checkRecovery's periodic getWorkspaceRegion() probe - the DOMINANT
 *    recovery path - calls resumeAfterRecovery directly and never went
 *    through clearOffline, so the tray's "Sync paused - maintenance" could
 *    stay stuck until the app restarted even after the pair recovered.
 * 2. setMaintenance() had no idempotency guard (unlike setOffline), so every
 *    failed poll during a maintenance window re-logged and re-emitted.
 *
 * These construct a real SyncEngine (constructing one does no I/O - `index`
 * is a getter, lazily opened, and the fake PairRuntime's syncMode is
 * "pull-safe" so resumeAfterRecovery's runInitialScan branch never fires) and
 * exercise its private state-transition methods directly, the same way
 * remote-client.maintenance.test.ts reaches RemoteClient's private fetchOnce.
 *
 * getStatus() reads the SQLite error ledger via openSyncIndex() -> syncDir(),
 * which falls back to Electron's `app.getPath("userData")` since NULL_ENV
 * leaves `userDataDir` empty. Outside Electron that throws, and getStatus()'s
 * own try/catch ("a status read must never throw - the tray builds its menu
 * from it") logs it to stderr and carries on with fileErrorCount 0. Expected,
 * harmless noise in this test's output - not a failure.
 */

function fakePair(id: string): SyncPair {
  return {
    id,
    workspaceId: "ws1",
    workspaceName: "Workspace",
    remoteFolderId: null,
    remoteFolderName: "Folder",
    localPath: "/tmp/does-not-matter",
    selectiveFolders: [],
    excludedPatterns: [],
    region: "auto",
    pollIntervalMs: 60_000,
    // Deliberately NOT two-way/push/push-safe: resumeAfterRecovery only calls
    // runInitialScan for those modes, and this test has no real folder to scan.
    syncMode: "pull-safe",
    conflictStrategy: "last-write-wins",
    enabled: true,
    createdAt: Date.now(),
  };
}

/** Minimal PairRuntime - same shape addPair builds, private to index.ts so
 *  this duplicates only the fields these two code paths actually touch. */
function fakeRuntime(pair: SyncPair) {
  return {
    pair,
    state: EMPTY_PAIR_STATE(pair.id),
    watcher: null,
    poller: null,
    status: "idle" as const,
    errorMessage: null as string | null,
    syncing: false,
    queuedSync: false,
    queuedEvents: new Map(),
    queuedOverflow: false,
    rateLimitResumeTimer: null,
    rescanTimer: null,
    notices: new Map(),
    pendingDeletion: null,
    totalFilesInBatch: 0,
    completedFilesInBatch: 0,
    totalBytesInBatch: 0,
    completedBytesInBatch: 0,
    batchStartedAt: 0,
    phase: null,
    scannedFiles: 0,
    scannedFolders: 0,
    statusText: "",
    localDirty: true,
    lastFullLocalScanAt: 0,
    syncStartedAt: 0,
    lastProgressAt: 0,
    lastProgressLogAt: 0,
  };
}

/** Reach into the engine's private surface the way remote-client's test does. */
type EngineInternals = {
  runtimes: Map<string, ReturnType<typeof fakeRuntime>>;
  setMaintenance: (rt: ReturnType<typeof fakeRuntime>, message: string) => void;
  resumeAfterRecovery: (pairId: string, rt: ReturnType<typeof fakeRuntime>) => void;
  logs: { message: string }[];
  /** `stopped` is `!started`, and every mutator here guards on it - flip it
   *  without going through the real start() lifecycle (config load, index
   *  migration, watcher/poller wiring), none of which this test needs. */
  started: boolean;
};

function withEngine() {
  const engine = new SyncEngine("https://api.dosya.dev", NULL_ENV) as unknown as EngineInternals & SyncEngine;
  engine.started = true;
  const pair = fakePair("pair1");
  const rt = fakeRuntime(pair);
  engine.runtimes.set(pair.id, rt);
  return { engine, pair, rt };
}

describe("SyncEngine maintenance plumbing", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("resumeAfterRecovery clears the engine-level maintenance flag, not just clearOffline", () => {
    const { engine, pair, rt } = withEngine();
    engine.setMaintenance(rt, "brb");
    expect(rt.status).toBe("offline");
    // emitStatus() throttles bursts into one coalesced emission per 500ms;
    // let the entry pause's emission actually land before moving on, so the
    // recovery's own emission below is observed on a clean throttle window.
    vi.advanceTimersByTime(500);

    const emitted: SyncStatus[] = [];
    engine.on("status-changed", (s: SyncStatus) => emitted.push(s));

    engine.resumeAfterRecovery(pair.id, rt);
    vi.advanceTimersByTime(500); // flush the throttled emission

    expect(rt.status).toBe("idle");
    expect(rt.errorMessage).toBeNull();
    expect(emitted.length).toBeGreaterThan(0);
    expect(emitted[emitted.length - 1].maintenance).toBe(false);
    expect(engine.getStatus().maintenance).toBe(false);
  });

  it("a second setMaintenance with the same message logs and emits nothing new", () => {
    const { engine, rt } = withEngine();
    engine.setMaintenance(rt, "brb");
    const logsAfterFirst = engine.logs.length;

    let emissions = 0;
    engine.on("status-changed", () => { emissions++; });

    engine.setMaintenance(rt, "brb");

    expect(engine.logs.length).toBe(logsAfterFirst);
    expect(emissions).toBe(0);
    expect(rt.errorMessage).toBe("Paused for maintenance: brb");
  });

  it("a changed message during the same maintenance window updates once", () => {
    const { engine, rt } = withEngine();
    engine.setMaintenance(rt, "brb");
    const logsAfterFirst = engine.logs.length;

    engine.setMaintenance(rt, "back in 5");

    expect(engine.logs.length).toBe(logsAfterFirst + 1);
    expect(rt.errorMessage).toBe("Paused for maintenance: back in 5");
  });
});

/**
 * Fix round 1 on Task 5 (desktop audit, 2026-10-04): the op-count cache
 * (DSK-005) and proxy cache (DSK-012) each had their own unit tests, but
 * nothing asserted the engine actually CALLS them at the right call sites -
 * the real risk the earlier Review Focus #3 was about. A separate describe
 * block (not nested in the one above) so these run under REAL timers:
 * stopPair's internal `await new Promise(r => setTimeout(r, 100))` would
 * hang under the fake timers the block above installs in beforeEach, since
 * nothing here drives them forward.
 */
describe("SyncEngine wiring: op-count cache and proxy cache call sites", () => {
  it("getStatus() reads the queued-op count through this.opCounts, only while syncing", () => {
    const { engine, rt } = withEngine();
    // getStatus()'s try block calls this.index.countErrors() BEFORE it ever
    // reaches the opCounts branch, and the real `index` getter throws
    // outside Electron (see the file header comment) - which getStatus()
    // swallows, but that would also swallow the opCounts call this test is
    // checking for. Shadow the prototype's `index` accessor with a working
    // fake so the try block gets past countErrors() and actually reaches it.
    Object.defineProperty(engine, "index", {
      configurable: true,
      get: () => ({ countErrors: () => 0, countOpsByState: () => 0 }),
    });
    const opCounts = (engine as unknown as {
      opCounts: { get: (pairId: string, compute: () => number) => number };
    }).opCounts;
    const getSpy = vi.spyOn(opCounts, "get");

    rt.syncing = false;
    engine.getStatus();
    expect(getSpy).not.toHaveBeenCalled();

    rt.syncing = true;
    engine.getStatus();
    engine.getStatus();
    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(getSpy.mock.calls[0][0]).toBe(rt.pair.id);
    expect(getSpy.mock.calls[1][0]).toBe(rt.pair.id);
  });

  it("stopPair() drops the pair's op-count cache entry", async () => {
    const { engine, rt } = withEngine();
    const internals = engine as unknown as {
      opCounts: { drop: (pairId: string) => void };
      stopPair: (pairId: string) => Promise<void>;
    };
    const dropSpy = vi.spyOn(internals.opCounts, "drop");

    await internals.stopPair(rt.pair.id);

    expect(dropSpy).toHaveBeenCalledWith(rt.pair.id);
    expect(engine.getStatus().pairs.find((p) => p.pairId === rt.pair.id)).toBeUndefined();
  });

  it("notifyNetworkOnline() clears the client's proxy cache", () => {
    const { engine } = withEngine();
    // stopped so the recovery probe this also triggers (void
    // this.checkRecovery()) never runs - irrelevant to what's under test
    // here and this harness never did the real start() that sets it up.
    engine.started = false;
    const client = (engine as unknown as { client: { clearProxyCache: () => void } }).client;
    const clearSpy = vi.spyOn(client, "clearProxyCache");

    engine.notifyNetworkOnline();

    expect(clearSpy).toHaveBeenCalledTimes(1);
  });
});

// ── Resource budget: the engine obeys a budget pushed while it runs ──
//
// Main pushes a new ResourceBudget whenever memory pressure changes. Every
// limit below used to be a constant (Semaphore(3), HASH_CONCURRENCY 4 and 10,
// 20,000/5,000 ops marks, no SQLite limits at all), so a budget could be
// stored and announced but changed nothing.
import { mkdtemp as budgetMkdtemp, rm as budgetRm, writeFile as budgetWriteFile, stat as budgetStat } from "node:fs/promises";
import { tmpdir as budgetTmpdir } from "node:os";
import { join as budgetJoin } from "node:path";
import { closeSyncIndex } from "./config";
import { computeBudget } from "../resource-budget";

describe("resource budget application", () => {
  const GiB = 1024 ** 3;
  const standard = computeBudget({ totalMemBytes: 16 * GiB, cpuCount: 8 });
  const critical = computeBudget({ totalMemBytes: 16 * GiB, cpuCount: 8 }, "critical");
  let dir: string;
  let engine: any;

  beforeEach(async () => {
    dir = await budgetMkdtemp(budgetJoin(budgetTmpdir(), "dosya-budget-"));
    engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: dir });
    engine.started = true;
    engine.emitStatus = () => {};
    engine.setResourceBudget(standard);
  });
  afterEach(async () => {
    engine.started = false;
    closeSyncIndex();
    await budgetRm(dir, { recursive: true, force: true });
  });

  it("clamps transfers to min(user setting, ceiling) and follows a new budget live", () => {
    engine.config = { maxConcurrentTransfers: 5 };
    engine.setResourceBudget(standard); // ceiling 6
    expect(engine.transferSemaphore.limit).toBe(5);
    expect(engine.transferLimit()).toBe(5);
    engine.setResourceBudget(critical); // ceiling 1
    expect(engine.transferSemaphore.limit).toBe(1);
    expect(engine.directTransferConcurrency()).toBeLessThanOrEqual(4);
    engine.config = { maxConcurrentTransfers: 10 };
    engine.setResourceBudget(standard);
    expect(engine.transferSemaphore.limit).toBe(6);
  });

  it("lets one large file use four parts at once, and all of them no more than the setting", () => {
    engine.config = { maxConcurrentTransfers: 3 };
    expect(engine.client.partLimit()).toBe(4);
    engine.config = { maxConcurrentTransfers: 10 }; // the ceiling makes it 6
    expect(engine.client.partLimit()).toBe(6);
    engine.setResourceBudget(critical); // read live: a ceiling of 1
    expect(engine.client.partLimit()).toBe(2);
  });

  it("uses the budget's hash concurrency", () => {
    expect(engine.hashConcurrency()).toBe(standard.hashConcurrency);
    engine.setResourceBudget(critical);
    expect(engine.hashConcurrency()).toBe(1);
  });

  it("applies the SQLite limits at open and re-applies them on change", () => {
    const idx = engine.index;
    expect(idx.resourceLimits().cacheKiB).toBe(standard.sqliteCacheKiB);
    expect(idx.resourceLimits().tempStore).toBe(2);
    engine.setResourceBudget(critical);
    expect(idx.resourceLimits().cacheKiB).toBe(critical.sqliteCacheKiB);
    expect(idx.resourceLimits().mmapBytes).toBe(0);
  });

  it("moves every pair's backpressure marks", () => {
    const rt: any = { pair: { id: "p" } };
    const bp = engine.backpressure(rt);
    expect(bp.marks).toEqual({ high: standard.opsHighWater, low: standard.opsLowWater });
    engine.setResourceBudget(critical);
    expect(bp.marks).toEqual({ high: critical.opsHighWater, low: critical.opsLowWater });
  });

  it("parks block recording and delta chunking while deferred, and resumes block recording when cleared", async () => {
    const abs = budgetJoin(dir, "big.bin");
    await budgetWriteFile(abs, Buffer.alloc(9 * 1024 * 1024, 1));
    const s = await budgetStat(abs);
    const rt: any = { pair: { id: "p", syncMode: "two-way" }, status: "idle", syncing: false };
    engine.runtimes.set("p", rt);
    const recorded: string[] = [];
    engine.recordBlocks = async (_rt: any, id: string) => { recorded.push(id); };
    engine.setResourceBudget(critical); // deferBackgroundWork: true
    engine.scheduleRecordBlocks(rt, "f1", abs, { size: s.size, mtimeMs: s.mtimeMs });
    await new Promise((r) => setTimeout(r, 20));
    expect(recorded).toEqual([]);
    // Delta chunking is optional work too: no read, whole-file door instead.
    const getBlocks = vi.fn(() => [{ idx: 0, offset: 0, size: 1, hash: "h" }]);
    Object.defineProperty(engine, "index", { value: { getBlocks } });
    expect(await engine.tryDeltaUpload(rt, abs, "big.bin", s.size, "f1", null, null, null)).toBeNull();
    expect(getBlocks).not.toHaveBeenCalled();
    engine.setResourceBudget(standard);
    await new Promise((r) => setTimeout(r, 20));
    expect(recorded).toEqual(["f1"]);
  });
});

// ── Review round 1: a delta describes the bytes it commits ──
import { randomBytes as r1RandomBytes } from "node:crypto";
import { appendFile as r1AppendFile } from "node:fs/promises";

describe("delta upload and a file that changes or a pause mid-delta", () => {
  let dir: string;
  let engine: any;
  let abs: string;
  let rt: any;
  let commits: number;

  beforeEach(async () => {
    dir = await budgetMkdtemp(budgetJoin(budgetTmpdir(), "dosya-delta-"));
    engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: dir });
    engine.started = true;
    engine.emitStatus = () => {};
    engine.log = () => {};
    engine.setResourceBudget(computeBudget({ totalMemBytes: 16 * 1024 ** 3, cpuCount: 8 }));
    abs = budgetJoin(dir, "big.bin");
    await budgetWriteFile(abs, r1RandomBytes(9 * 1024 * 1024));
    rt = { pair: { id: "p", syncMode: "two-way", workspaceId: "ws", region: "eu" }, status: "idle", syncing: false };
    engine.runtimes.set("p", rt);
    Object.defineProperty(engine, "index", { value: { getBlocks: () => [{ idx: 0, offset: 0, size: 1, hash: "h" }], setBlocks: () => {} } });
    commits = 0;
    engine.client = {
      // Only the first chunk is new: worth a delta.
      chunksMissing: async (_ws: string, hashes: string[]) => new Set([hashes[0]]),
      presignChunks: async (_ws: string, _r: string, list: { hash: string }[]) => new Map(list.map((c) => [c.hash, { url: `https://r2.test/${c.hash}` }])),
      uploadChunkToPresignedUrl: async () => {},
      commitChunks: async () => { commits++; return { fileId: "f1", version: 2 }; },
    };
  });
  afterEach(async () => {
    engine.started = false;
    closeSyncIndex();
    await budgetRm(dir, { recursive: true, force: true });
  });

  it("commits when the file held still", async () => {
    const s = await budgetStat(abs);
    const out = await engine.tryDeltaUpload(rt, abs, "big.bin", s.size, "f1", null, null, null, s.mtimeMs);
    expect(out).toMatchObject({ fileId: "f1", version: 2 });
    expect(commits).toBe(1);
  });

  it("never commits chunks from before an edit made during the PUTs", async () => {
    const s = await budgetStat(abs);
    engine.client.uploadChunkToPresignedUrl = async () => { await r1AppendFile(abs, "saved mid-delta"); };
    const out = await engine.tryDeltaUpload(rt, abs, "big.bin", s.size, "f1", null, null, null, s.mtimeMs);
    expect(out).toBeNull(); // the whole-file door, which reads the file afresh
    expect(commits).toBe(0);
  });

  it("a pause mid-delta stops the upload, with no whole-file fallback", async () => {
    const s = await budgetStat(abs);
    engine.client.uploadChunkToPresignedUrl = async () => { rt.status = "paused"; };
    const out = await engine.tryDeltaUpload(rt, abs, "big.bin", s.size, "f1", null, null, null, s.mtimeMs);
    expect(out).not.toBeNull();
    expect(typeof out).toBe("symbol");
    expect(commits).toBe(0);
  });
});

// ── S6: moving a pair's local folder ──
//
// updatePair changed localPath with neither addPair's overlap check nor a
// reset of the pair's history, so the old folder's base rows judged the new
// folder: every file missing there read as a local deletion.
import { mkdir as s6Mkdir } from "node:fs/promises";
import { saveConfig as s6SaveConfig, loadConfig as s6LoadConfig } from "./config";

describe("updatePair with a new local folder", () => {
  let dir: string;
  let engine: any;
  const mkPair = (id: string, localPath: string): SyncPair => ({
    id, workspaceId: "ws", workspaceName: "W", remoteFolderId: `rf-${id}`, remoteFolderName: id,
    localPath, selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 60_000,
    syncMode: "two-way", conflictStrategy: "last-write-wins", enabled: true, createdAt: 1,
  });
  beforeEach(async () => {
    dir = await budgetMkdtemp(budgetJoin(budgetTmpdir(), "dosya-move-pair-"));
    for (const d of ["a", "b", "c"]) await s6Mkdir(budgetJoin(dir, d));
    engine = new SyncEngine("https://example.test", { ...NULL_ENV, userDataDir: budgetJoin(dir, "app") });
    engine.emitStatus = () => {};
    const config = await s6LoadConfig();
    config.pairs = [mkPair("pa", budgetJoin(dir, "a")), mkPair("pb", budgetJoin(dir, "b"))];
    await s6SaveConfig(config);
  });
  afterEach(async () => {
    closeSyncIndex();
    await budgetRm(dir, { recursive: true, force: true });
  });

  it("loads an old pair with no conflict strategy as keep-both", async () => {
    const { writeFile: wf } = await import("node:fs/promises");
    const legacy = { ...mkPair("pz", budgetJoin(dir, "c")) } as any;
    delete legacy.conflictStrategy;
    await wf(budgetJoin(dir, "app", "sync", "sync-config.json"), JSON.stringify({ pairs: [legacy] }));
    const config = await s6LoadConfig();
    expect(config.pairs[0].conflictStrategy).toBe("keep-both");
  });

  it("refuses a folder that overlaps another pair, as addPair does", async () => {
    await expect(engine.updatePair("pa", { localPath: budgetJoin(dir, "b") })).rejects.toThrow(/already being synced/);
    await expect(engine.updatePair("pa", { localPath: budgetJoin(dir, "b", "inner") })).rejects.toThrow(/inside a folder/);
    // Its own current folder is not an overlap.
    await expect(engine.updatePair("pa", { localPath: budgetJoin(dir, "a"), pollIntervalMs: 30_000 })).resolves.toBeUndefined();
  });

  it("clears the pair's history and runs the next sync as keep-both until it completes", async () => {
    const idx = engine.index;
    idx.upsertFile("pa", {
      remoteId: "f1", remoteName: "x.txt", remoteFolderId: "rf-pa", remoteSizeBytes: 1, remoteUpdatedAt: 1, remoteVersion: 1,
      localPath: "x.txt", localSizeBytes: 1, localMtimeMs: 1, syncedAt: 1,
    });
    idx.setPairMeta("pa", { rootFolderCreated: true, lastFullSyncAt: 5 });
    idx.upsertFile("pb", {
      remoteId: "g1", remoteName: "y.txt", remoteFolderId: "rf-pb", remoteSizeBytes: 1, remoteUpdatedAt: 1, remoteVersion: 1,
      localPath: "y.txt", localSizeBytes: 1, localMtimeMs: 1, syncedAt: 1,
    });
    await engine.updatePair("pa", { localPath: budgetJoin(dir, "c") });
    expect(idx.countFiles("pa")).toBe(0);
    expect(idx.countFiles("pb")).toBe(1); // other pairs untouched
    expect(idx.getPairMeta("pa").rootFolderCreated).toBe(true);
    const configured = engine.config.pairs.find((p: SyncPair) => p.id === "pa");
    expect(configured.conflictStrategy).toBe("last-write-wins"); // the user's setting is not rewritten
    const runtimePair = engine.pairForRuntime(configured);
    expect(runtimePair.conflictStrategy).toBe("keep-both");
    const rt: any = { pair: runtimePair, state: EMPTY_PAIR_STATE("pa") };
    engine.putPairMeta(rt, { lastFullSyncAt: Date.now() });
    expect(rt.pair.conflictStrategy).toBe("last-write-wins");
    expect(engine.pairForRuntime(configured).conflictStrategy).toBe("last-write-wins");
  });
});
