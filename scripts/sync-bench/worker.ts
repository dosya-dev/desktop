/**
 * Sync-engine benchmark: one "device". Runs the REAL SyncEngine with the REAL
 * RemoteClient (HTTP to the bench server), under the same heap ceiling as the
 * packaged utility process, and reports what it costs: wall time per stage,
 * CPU, peak RSS, event-loop delay, bytes read from disk and bytes hashed.
 *
 * Spawned by bench.ts with an IPC channel; config comes in BENCH_WORKER_CONFIG.
 * Instrumentation wraps methods on the prototypes and the fs/crypto module
 * objects; it changes no engine code.
 */
import fs from "node:fs";
import crypto from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { join } from "node:path";
import { mkdir, rename } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

// A device whose clock is off: the fuzz harness sets this, the bench never does.
// Date.now() is what the engine reads for "now"; file mtimes are the harness's job.
{
  const off = Number(process.env.FUZZ_CLOCK_OFFSET_MS ?? 0);
  if (off) { const real = Date.now; Date.now = () => real() + off; }
}

// ── Counters that must exist before the engine modules are imported ──
const io = { readBytes: 0, readCalls: 0, hashed: {} as Record<string, number> };
{
  const origRead = fs.read.bind(fs);
  (fs as any).read = function (fd: number, ...rest: any[]) {
    const cb = rest[rest.length - 1];
    if (typeof cb === "function") {
      rest[rest.length - 1] = (err: Error | null, n: number, buf: Buffer) => { if (!err) { io.readBytes += n; io.readCalls++; } cb(err, n, buf); };
    }
    return (origRead as any)(fd, ...rest);
  };
  const origReadSync = fs.readSync.bind(fs);
  (fs as any).readSync = function (...args: any[]) { const n = (origReadSync as any)(...args); io.readBytes += n; io.readCalls++; return n; };
  const origReadFile = fs.promises.readFile.bind(fs.promises);
  (fs.promises as any).readFile = async function (...args: any[]) { const out = await (origReadFile as any)(...args); io.readBytes += typeof out === "string" ? Buffer.byteLength(out) : out.length; io.readCalls++; return out; };
  const origCreateHash = crypto.createHash.bind(crypto);
  (crypto as any).createHash = function (alg: string, opts?: any) {
    const h = origCreateHash(alg, opts);
    const upd = h.update.bind(h);
    (h as any).update = function (data: any, enc?: any) { io.hashed[alg] = (io.hashed[alg] ?? 0) + (typeof data === "string" ? Buffer.byteLength(data, enc) : data.length); return upd(data, enc); };
    return h;
  };
  // Named ESM imports of builtins (`import { createHash } from "crypto"`) are
  // snapshots until this is called; it makes them see the patched functions.
  syncBuiltinESMExports();
}

const { SyncEngine } = await import("../../src/main/sync/index");
const { RemoteClient } = await import("../../src/main/sync/remote-client");
const { RemotePoller } = await import("../../src/main/sync/remote-poller");
const { NULL_ENV } = await import("../../src/main/sync/env-provider");
const { closeSyncIndex, saveConfig, setSyncDataDir } = await import("../../src/main/sync/config");
const { DEFAULT_SYNC_CONFIG } = await import("../../src/main/sync/types");

interface Cfg { root: string; dataDir: string; apiBase: string; mode: string; pollIntervalMs: number; pairId: string; remoteFolderId: string; conflictStrategy?: string; maxConcurrentTransfers?: number; /** Session cookie value; the fake server tells devices apart by it. */ cookie?: string; /** Keep every log line (the fuzz harness reads them all). */ keepLogs?: boolean }
const cfg: Cfg = JSON.parse(process.env.BENCH_WORKER_CONFIG!);

// ── Stage timers ──
interface Stage { count: number; sumMs: number; busyMs: number; depth: number; busyStart: number; errors: number }
const stages: Record<string, Stage> = {};
const events: { t: number; stage: string; kind: "start" | "end" }[] = [];
const stage = (name: string): Stage => (stages[name] ??= { count: 0, sumMs: 0, busyMs: 0, depth: 0, busyStart: 0, errors: 0 });
function wrap(proto: any, method: string, name = method): void {
  const orig = proto[method];
  if (typeof orig !== "function") { console.error(`[bench] no method ${method}`); return; }
  proto[method] = function (...args: any[]) {
    const s = stage(name); const t0 = performance.now();
    if (s.depth++ === 0) s.busyStart = t0;
    events.push({ t: Date.now(), stage: name, kind: "start" }); if (events.length > 5000) events.splice(0, 1000);
    const done = (err?: unknown) => { const t1 = performance.now(); s.count++; s.sumMs += t1 - t0; if (err) s.errors++; if (--s.depth === 0) s.busyMs += t1 - s.busyStart; events.push({ t: Date.now(), stage: name, kind: "end" }); };
    let out: any;
    try { out = orig.apply(this, args); } catch (err) { done(err); throw err; }
    if (out && typeof out.then === "function") return out.then((v: any) => { done(); return v; }, (err: any) => { done(err); throw err; });
    done(); return out;
  };
}
const E = SyncEngine.prototype as any;
for (const m of ["runInitialReconcile", "runInitialScan", "runReconcile", "executeActions", "scanAndUpload", "drainOps", "executeQueuedOps", "handleLocalChanges", "handleRemoteChanges", "uploadLocalFile", "uploadSmallFilesPinned", "downloadRemoteFile", "flushSyncFlags", "notePendingPaths", "planAndEnqueueScanWindow"]) wrap(E, m, `engine.${m}`);
const C = RemoteClient.prototype as any;
for (const m of ["fetchSnapshotFast", "fetchSnapshotSummary", "requestManifest", "uploadToPresignedUrl", "commitUploads", "uploadFile", "downloadFromPresignedUrl", "downloadFile", "requestDownloadManifest", "setFileSyncFlag", "getFileIntegrity"]) wrap(C, m, `client.${m}`);
wrap(RemotePoller.prototype as any, "fetchSnapshot", "poller.fetchSnapshot");

// ── Resource sampling ──
const eld = monitorEventLoopDelay({ resolution: 20 }); eld.enable();
let peakRss = 0; let peakHeap = 0;
const sampler = setInterval(() => { const m = process.memoryUsage(); peakRss = Math.max(peakRss, m.rss); peakHeap = Math.max(peakHeap, m.heapUsed); }, 250);
sampler.unref();
let cpuBase = process.cpuUsage(); let t0 = Date.now(); let ioBase = { ...io, hashed: { ...io.hashed } };
let stageBase = JSON.parse(JSON.stringify(stages));

function metrics(): Record<string, unknown> {
  const cpu = process.cpuUsage(cpuBase);
  const diffStages: Record<string, unknown> = {};
  for (const [k, s] of Object.entries(stages)) {
    const b = (stageBase as any)[k] ?? { count: 0, sumMs: 0, busyMs: 0, errors: 0 };
    diffStages[k] = { count: s.count - b.count, sumMs: Math.round(s.sumMs - b.sumMs), busyMs: Math.round(s.busyMs - b.busyMs), errors: s.errors - b.errors };
  }
  const hashed: Record<string, number> = {};
  for (const [k, v] of Object.entries(io.hashed)) hashed[k] = v - (ioBase.hashed[k] ?? 0);
  return {
    wallMs: Date.now() - t0, cpuUserMs: Math.round(cpu.user / 1000), cpuSystemMs: Math.round(cpu.system / 1000),
    peakRssMb: Math.round(peakRss / 1048576), peakHeapMb: Math.round(peakHeap / 1048576), maxRssProcessMb: Math.round(process.resourceUsage().maxRSS / 1048576),
    eventLoop: { p50Ms: eld.percentile(50) / 1e6, p99Ms: eld.percentile(99) / 1e6, maxMs: eld.max / 1e6 },
    readBytes: io.readBytes - ioBase.readBytes, readCalls: io.readCalls - ioBase.readCalls, hashedBytes: hashed, stages: diffStages,
  };
}
function resetMetrics(): void {
  cpuBase = process.cpuUsage(); t0 = Date.now(); ioBase = { ...io, hashed: { ...io.hashed } }; stageBase = JSON.parse(JSON.stringify(stages));
  const m = process.memoryUsage(); peakRss = m.rss; peakHeap = m.heapUsed; eld.reset(); events.length = 0;
}

// ── Engine ──
await mkdir(cfg.dataDir, { recursive: true });
await mkdir(join(cfg.dataDir, "trash"), { recursive: true });
setSyncDataDir(cfg.dataDir);
const pair = {
  id: cfg.pairId, workspaceId: "ws", workspaceName: "Bench", remoteFolderId: cfg.remoteFolderId, remoteFolderName: "Root",
  localPath: cfg.root, selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: cfg.pollIntervalMs,
  syncMode: cfg.mode, conflictStrategy: cfg.conflictStrategy ?? "keep-both", enabled: true, createdAt: Date.now(),
};
await saveConfig({ ...DEFAULT_SYNC_CONFIG, globalPollIntervalMs: cfg.pollIntervalMs, maxConcurrentTransfers: cfg.maxConcurrentTransfers ?? DEFAULT_SYNC_CONFIG.maxConcurrentTransfers, pairs: [pair as any] });
const host = new URL(cfg.apiBase).hostname;
const engine: any = new SyncEngine(cfg.apiBase, {
  ...NULL_ENV, userDataDir: cfg.dataDir,
  getSessionCookies: async () => [{ name: "dosya_session", value: cfg.cookie ?? "bench", domain: host }],
  trashItem: async (abs: string) => { await rename(abs, join(cfg.dataDir, "trash", `${Date.now()}-${abs.split("/").pop()}`)); },
});
const logs: string[] = [];
const origLog = engine.log.bind(engine);
engine.log = (pairId: string, msg: string) => { logs.push(`${new Date(Date.now()).toISOString()} ${msg}`); if (!cfg.keepLogs && logs.length > 2000) logs.splice(0, 500); origLog(pairId, msg); };
// Quiet the console: the engine logs a lot and that costs CPU we would be measuring.
console.log = () => {}; console.warn = () => {};

const send = (msg: unknown): void => { process.send?.(msg); };

function status(): Record<string, unknown> {
  const rt = engine.runtimes.get(cfg.pairId);
  return rt ? {
    status: rt.status, syncing: rt.syncing, phase: rt.phase, statusText: rt.statusText, error: rt.errorMessage ?? null,
    queuedEvents: rt.queuedEvents?.size ?? 0, activeTransfers: engine.activeTransfers?.size ?? 0, pendingDeletion: rt.pendingDeletion?.direction ?? null,
    conflicts: engine.getConflicts().length, errors: engine.index.listErrors(cfg.pairId, 5).map((e: any) => `${e.filePath}: ${e.error}`),
    opsPending: engine.index.countOpsByState?.(cfg.pairId, "pending") ?? null, running: engine.isRunning(),
    notices: [...(rt.notices?.values() ?? [])].map((n: any) => n.kind),
  } : { status: "none", running: engine.isRunning() };
}

process.on("message", async (msg: any) => {
  try {
    switch (msg.cmd) {
      case "status": send({ type: "status", id: msg.id, data: status() }); break;
      case "metrics": send({ type: "metrics", id: msg.id, data: { ...metrics(), status: status(), events: msg.since ? events.filter((e) => e.t >= msg.since) : undefined, logs: msg.logs ? logs.slice(-50) : undefined } }); break;
      case "reset": resetMetrics(); send({ type: "ok", id: msg.id }); break;
      case "logs": send({ type: "logs", id: msg.id, data: logs.slice(msg.from ?? 0) }); break;
      case "syncNow": engine.syncNow(cfg.pairId); send({ type: "ok", id: msg.id }); break;
      case "poll": engine.runtimes.get(cfg.pairId)?.poller?.triggerNow(); send({ type: "ok", id: msg.id }); break;
      // The user's answer to "N files disappeared here - delete them from the cloud too?"
      case "confirmDeletion": await engine.confirmPendingDeletion(cfg.pairId); send({ type: "ok", id: msg.id }); break;
      case "dismissDeletion": await engine.dismissPendingDeletion(cfg.pairId); send({ type: "ok", id: msg.id }); break;
      case "stop": { const t = performance.now(); await engine.stop(); closeSyncIndex(); send({ type: "stopped", id: msg.id, data: { stopMs: Math.round(performance.now() - t) } }); setTimeout(() => process.exit(0), 50); break; }
    }
  } catch (err: any) { send({ type: "error", id: msg.id, error: err?.stack ?? String(err) }); }
});

const tStart = performance.now();
await engine.start();
send({ type: "ready", startMs: Math.round(performance.now() - tStart) });
