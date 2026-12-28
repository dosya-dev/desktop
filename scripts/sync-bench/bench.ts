/**
 * Sync-engine benchmark orchestrator (Phase 3 of the sync audit).
 *
 *   node node_modules/vite-node/vite-node.mjs scripts/sync-bench/bench.ts \
 *     --scale smoke|small|full --runs 5 --only s1-small,s2-restart --out bench-results
 *
 * Runs the REAL engine (scripts/sync-bench/worker.ts, one process per device,
 * 1 GiB heap like the packaged utility process) against the in-process API
 * stand-in (fake-api.ts). Every scenario is repeated --runs times and saved as
 * JSON with median / worst / spread. Nothing here touches application code.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat, utimes, writeFile, readFile, open } from "node:fs/promises";
import { cpus, totalmem, release, arch } from "node:os";
import { join, dirname, resolve } from "node:path";
import { FakeApi, PART_SIZE } from "./fake-api";
import { request as httpRequest } from "node:http";

// ── CLI ───────────────────────────────────────────────────────────────
const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i++) { const a = process.argv[i]; if (a.startsWith("--")) { const v = process.argv[i + 1]; if (v && !v.startsWith("--")) { args.set(a.slice(2), v); i++; } else args.set(a.slice(2), "1"); } }
const SCALE = args.get("scale") ?? "smoke";
const RUNS = Number(args.get("runs") ?? 5);
const ONLY = args.get("only")?.split(",").filter(Boolean) ?? null;
const OUT = resolve(args.get("out") ?? "bench-results");
const WORK = resolve(args.get("work") ?? "/private/tmp/claude-501/s/617863507560/scratchpad/sync-bench");
const POLL_MS = Number(args.get("poll") ?? 30_000);
const IDLE_MIN = Number(args.get("idle-min") ?? 30);

const SCALES: Record<string, { small: number; bigTree: number; midTree: number; rawCount: number; rawBytes: number; video: number; changed: number; renameFolderFiles: number; label: string }> = {
  smoke: { small: 300, bigTree: 300, midTree: 200, rawCount: 3, rawBytes: 1 << 20, video: 12 << 20, changed: 50, renameFolderFiles: 100, label: "smoke (tiny, to check the harness)" },
  small: { small: 10_000, bigTree: 10_000, midTree: 2_000, rawCount: 10, rawBytes: 50 << 20, video: 256 << 20, changed: 500, renameFolderFiles: 1_000, label: "small (1/10 of the asked sizes)" },
  full: { small: 100_000, bigTree: 100_000, midTree: 10_000, rawCount: 100, rawBytes: 50 << 20, video: 2048 * 1024 * 1024, changed: 5_000, renameFolderFiles: 10_000, label: "full-as-run (100k small files; RAW 100x50 MB = 1/20 of 2,000; video 2 GB = 1/10 of 20 GB)" },
};
const S = SCALES[SCALE]; if (!S) throw new Error(`unknown --scale ${SCALE}`);

// ── Helpers ───────────────────────────────────────────────────────────
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nowMs = () => Date.now();
function stats(xs: number[]) { const s = [...xs].sort((a, b) => a - b); const n = s.length; const med = n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; const mean = s.reduce((a, b) => a + b, 0) / n; const sd = Math.sqrt(s.reduce((a, b) => a + (b - mean) ** 2, 0) / n); return { n, median: med, min: s[0], max: s[n - 1], spread: s[n - 1] - s[0], stdev: sd, mean }; }
const mb = (b: number) => Math.round((b / 1048576) * 10) / 10;

/** Fast deterministic pseudo-random content (xorshift32), 4 MiB chunks. */
async function writePattern(path: string, bytes: number, seed = 1): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const chunk = Buffer.allocUnsafe(Math.min(bytes, 4 << 20));
  let x = seed >>> 0 || 1;
  const ws = createWriteStream(path);
  let left = bytes;
  while (left > 0) {
    const n = Math.min(left, chunk.length);
    for (let i = 0; i < n; i += 4) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; chunk.writeUInt32LE(x, i); }
    if (!ws.write(n === chunk.length ? chunk : chunk.subarray(0, n))) await new Promise((r) => ws.once("drain", r));
    left -= n;
  }
  await new Promise<void>((res, rej) => ws.end(() => res()).on("error", rej));
}

/** n small files of ~1 KB (or `bytes`) in folders of 100 (dir-0000/f-00000.txt ...). Reused across runs. */
async function genSmallTree(root: string, n: number, perDir = 100, prefix = "dir", bytes = 1024): Promise<void> {
  const stamp = bytes === 1024 ? `${prefix}:${n}:${perDir}` : `${prefix}:${n}:${perDir}:${bytes}`;
  const marker = `${root}.generated`; try { if ((await readFile(marker, "utf8")) === stamp && Object.keys(await diskTreeSizes(root)).length === n) return; } catch {}
  log(`  generating ${n} small files of ${bytes} B in ${root}`);
  await rm(root, { recursive: true, force: true }); await mkdir(root, { recursive: true });
  const body = Buffer.alloc(bytes);
  for (let i = 0; i < n; i++) {
    const d = join(root, `${prefix}-${String(Math.floor(i / perDir)).padStart(4, "0")}`);
    if (i % perDir === 0) await mkdir(d, { recursive: true });
    body.write(`file ${i} of ${n}\n`.padEnd(64, " "), 0);
    body.writeUInt32LE(i, bytes - 24);
    await writeFile(join(d, `f-${String(i).padStart(6, "0")}.txt`), body);
  }
  await writeFile(marker, stamp);
}

interface TreeEntry { size: number; sha256: string }
async function diskTree(root: string): Promise<Record<string, TreeEntry>> {
  const out: Record<string, TreeEntry> = {};
  async function walk(dir: string, rel: string) {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (e.name.startsWith(".")) continue; // .dosya-trash, .dosya-sync-tmp, .generated
      const abs = join(dir, e.name); const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(abs, r);
      else if (e.isFile()) { if (e.name.endsWith(".dosya-sync-tmp") || e.name.endsWith(".meta")) continue; out[r] = { size: (await stat(abs)).size, sha256: await sha256File(abs) }; }
    }
  }
  await walk(root, ""); return out;
}
async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256"); const fh = await open(path, "r"); const buf = Buffer.allocUnsafe(4 << 20);
  try { for (;;) { const { bytesRead } = await fh.read(buf, 0, buf.length, null); if (!bytesRead) break; h.update(buf.subarray(0, bytesRead)); } } finally { await fh.close(); }
  return h.digest("hex");
}
function compareTrees(local: Record<string, TreeEntry>, remote: Record<string, { size: number; sha256: string }>) {
  const onlyLocal: string[] = [], onlyRemote: string[] = [], differ: string[] = [];
  for (const [p, e] of Object.entries(local)) { const r = remote[p]; if (!r) onlyLocal.push(p); else if (r.size !== e.size || r.sha256 !== e.sha256) differ.push(p); }
  for (const p of Object.keys(remote)) if (!local[p]) onlyRemote.push(p);
  return { ok: !onlyLocal.length && !onlyRemote.length && !differ.length, local: Object.keys(local).length, remote: Object.keys(remote).length, onlyLocal: onlyLocal.slice(0, 20), onlyRemote: onlyRemote.slice(0, 20), differ: differ.slice(0, 20), onlyLocalCount: onlyLocal.length, onlyRemoteCount: onlyRemote.length, differCount: differ.length };
}

// ── Device (worker process) ──────────────────────────────────────────
class Device {
  proc!: ChildProcess; private seq = 0; private waiters = new Map<number, (m: any) => void>();
  stderr: string[] = []; startMs = 0; exited = false; exitCode: number | null = null;
  constructor(readonly name: string, readonly cfg: { root: string; dataDir: string; apiBase: string; mode: string; pollIntervalMs: number; pairId: string; remoteFolderId: string; maxConcurrentTransfers?: number }) {}
  async start(): Promise<void> {
    const t0 = nowMs();
    this.proc = spawn(process.execPath, ["--max-old-space-size=1024", "node_modules/vite-node/vite-node.mjs", "scripts/sync-bench/worker.ts"], {
      cwd: process.cwd(), stdio: ["ignore", "ignore", "pipe", "ipc"], env: { ...process.env, BENCH_WORKER_CONFIG: JSON.stringify(this.cfg), NODE_NO_WARNINGS: "1" },
    });
    this.exited = false;
    this.proc.stderr!.on("data", (d) => { const s = String(d); this.stderr.push(s); if (this.stderr.length > 200) this.stderr.splice(0, 100); if (process.env.BENCH_VERBOSE) process.stderr.write(`[${this.name}] ${s}`); });
    this.proc.on("exit", (code) => { this.exited = true; this.exitCode = code; for (const w of this.waiters.values()) w({ type: "error", error: `worker exited (${code})` }); this.waiters.clear(); });
    this.proc.on("message", (m: any) => { if (m.type === "ready") { this.startMs = m.startMs; this.waiters.get(-1)?.(m); return; } const w = this.waiters.get(m.id); if (w) { this.waiters.delete(m.id); w(m); } });
    await new Promise<void>((res, rej) => { const t = setTimeout(() => rej(new Error(`${this.name}: no ready in 120 s\n${this.stderr.join("")}`)), 120_000); this.waiters.set(-1, () => { clearTimeout(t); this.waiters.delete(-1); res(); }); });
    this.startMs = nowMs() - t0;
  }
  private call(cmd: string, extra: Record<string, unknown> = {}, timeoutMs = 60_000): Promise<any> {
    if (this.exited) return Promise.reject(new Error(`${this.name}: worker exited`));
    const id = ++this.seq;
    return new Promise((res, rej) => { const t = setTimeout(() => { this.waiters.delete(id); rej(new Error(`${this.name}: ${cmd} timed out`)); }, timeoutMs); this.waiters.set(id, (m) => { clearTimeout(t); if (m.type === "error") rej(new Error(m.error)); else res(m); }); this.proc.send({ cmd, id, ...extra }); });
  }
  status = () => this.call("status").then((m) => m.data);
  metrics = (opts: { since?: number; logs?: boolean } = {}) => this.call("metrics", opts).then((m) => m.data);
  resetMetrics = () => this.call("reset");
  confirmDeletion = () => this.call("confirmDeletion", {}, 120_000);
  /** Mass-deletion questions answered by waitIdle (answerDeletions) since the device started. */
  answered = 0;
  syncNow = () => this.call("syncNow");
  poll = () => this.call("poll");
  async stop(): Promise<number> { if (this.exited) return 0; const m = await this.call("stop", {}, 120_000); await new Promise<void>((r) => { if (this.exited) r(); else this.proc.once("exit", () => r()); }); return m.data.stopMs; }
  kill(): void { this.proc.kill("SIGKILL"); }
  /** Idle = engine says idle, nothing queued or in flight, and `settled()` true, all stable for quietMs. */
  async waitIdle(settled: () => boolean | Promise<boolean>, { timeoutMs = 3_600_000, quietMs = 2_000, label = "", answerDeletions = false } = {}): Promise<{ ms: number; lastStatus: any }> {
    const t0 = nowMs(); let quietSince = 0; let last: any = null; let lastLog = t0;
    for (;;) {
      last = await this.status();
      // The "user" of the device, for scenarios that may trip the mass-deletion hold (a folder rename seen as
      // deletions): answer the question the way someone who renamed the folder would, and count it.
      if (answerDeletions && (last.pendingDeletion || last.status === "needs-confirmation")) { this.answered++; log(`  ${this.name} asks about a mass deletion (${last.pendingDeletion ?? "local"}) -> answered: confirm`); await this.confirmDeletion(); continue; }
      // The engine reports "idle" between cycles while manifest downloads are still running, so also require the server to have seen no request for a second.
      const idle = last.running && last.status === "idle" && !last.syncing && last.queuedEvents === 0 && last.activeTransfers === 0 && !last.pendingDeletion && nowMs() - api.lastRequestAt > 1000 && (await settled());
      const t = nowMs();
      if (idle) { if (!quietSince) quietSince = t; if (t - quietSince >= quietMs) return { ms: quietSince - t0, lastStatus: last }; } else quietSince = 0;
      if (last.status === "error" && !last.syncing) { /* let it retry, but record */ }
      if (t - t0 > timeoutMs) { let dump = ""; try { const m = await this.metrics({ logs: true }); dump = `\nstages=${JSON.stringify(m.stages)}\nserver=${JSON.stringify(api.snapshotCounters())}\nlogs:\n${(m.logs ?? []).join("\n")}`; } catch {} throw new Error(`${this.name}: not idle after ${Math.round((t - t0) / 1000)} s ${label}: ${JSON.stringify(last)}${dump}`); }
      if (t - lastLog > 30_000) { lastLog = t; log(`  …${this.name} ${label} ${Math.round((t - t0) / 1000)}s status=${last.status} phase=${last.phase} q=${last.queuedEvents} xfers=${last.activeTransfers} server=${api.files.size} settled=${await settled()} notices=${JSON.stringify(last.notices)} ${last.statusText ?? ""}`); }
      await sleep(idle ? 200 : 300);
    }
  }
}

// ── Run bookkeeping ───────────────────────────────────────────────────
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const outDir = join(OUT, `${stamp}-${SCALE}`);
const logLines: string[] = [];
function log(s: string): void { const line = `${new Date().toISOString().slice(11, 19)} ${s}`; console.log(line); logLines.push(line); }

interface RunResult { scenario: string; run: number; wallMs: number; verify?: any; worker?: any; server?: any; extra?: Record<string, unknown>; error?: string }
const results: RunResult[] = [];
async function saveAll(): Promise<void> {
  await mkdir(outDir, { recursive: true });
  const byScenario: Record<string, any> = {};
  for (const r of results) {
    const b = (byScenario[r.scenario] ??= { runs: [], metrics: {} });
    b.runs.push(r);
  }
  for (const [name, b] of Object.entries(byScenario)) {
    const good = b.runs.filter((r: RunResult) => !r.error);
    const pick = (f: (r: RunResult) => number | undefined) => { const xs = good.map(f).filter((x: any) => typeof x === "number" && !Number.isNaN(x)); return xs.length ? stats(xs) : null; };
    b.metrics = {
      wallMs: pick((r) => r.wallMs),
      cpuMs: pick((r) => r.worker ? r.worker.cpuUserMs + r.worker.cpuSystemMs : undefined),
      peakRssMb: pick((r) => r.worker?.peakRssMb),
      eventLoopP99Ms: pick((r) => r.worker?.eventLoop?.p99Ms),
      eventLoopMaxMs: pick((r) => r.worker?.eventLoop?.maxMs),
      readMb: pick((r) => r.worker ? mb(r.worker.readBytes) : undefined),
      hashedMb: pick((r) => r.worker ? mb(Object.values(r.worker.hashedBytes as Record<string, number>).reduce((a, b) => a + b, 0)) : undefined),
      sentMb: pick((r) => r.server ? mb(r.server.bytesIn) : undefined),
      receivedMb: pick((r) => r.server ? mb(r.server.bytesOut) : undefined),
      requests: pick((r) => r.server ? Object.values(r.server.requests as Record<string, number>).reduce((a, b) => a + b, 0) : undefined),
      r2Ops: pick((r) => r.server ? Object.values(r.server.r2 as Record<string, number>).reduce((a, b) => a + b, 0) : undefined),
      d1Writes: pick((r) => r.server?.d1Writes),
      verifyOk: good.every((r: RunResult) => !r.verify || r.verify.ok),
      failedRuns: b.runs.length - good.length,
    };
    for (const k of Object.keys(good[0]?.extra ?? {})) { const st = pick((r) => (r.extra as any)?.[k]); if (st) b.metrics[`extra.${k}`] = st; }
  }
  const doc = { startedAt: stamp, scale: SCALE, scaleLabel: S.label, sizes: S, runs: RUNS, pollIntervalMs: POLL_MS, machine: { platform: process.platform, release: release(), arch: arch(), cpus: cpus().length, cpuModel: cpus()[0]?.model, memGb: Math.round(totalmem() / 1073741824), node: process.version }, build: "NOT the packaged build: real SyncEngine + RemoteClient under vite-node in a 1 GiB-heap child (packaged build cannot be pointed at a local API, see src/main/dev-env.ts)", server: "scripts/sync-bench/fake-api.ts on 127.0.0.1 (loopback; no real network, no D1/R2 — D1 writes and R2 ops are modelled counts)", scenarios: byScenario, log: logLines.slice(-400) };
  await writeFile(join(outDir, "results.json"), JSON.stringify(doc, null, 2));
  await writeFile(join(outDir, "summary.md"), renderSummary(doc));
}
function fmt(st: any, unit = "", div = 1): string { if (!st) return "–"; const f = (x: number) => { const v = x / div; return (Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 10) / 10).toLocaleString("en-US"); }; return `${f(st.median)}${unit} (worst ${f(st.max)}${unit}, spread ${f(st.spread)}${unit}, n=${st.n})`; }
function renderSummary(doc: any): string {
  const L: string[] = [`# Sync bench ${doc.startedAt} — scale ${doc.scale}`, "", `${doc.scaleLabel}. ${doc.runs} runs per scenario. ${doc.build}. Server: ${doc.server}.`, "", `Machine: ${doc.machine.cpuModel}, ${doc.machine.cpus} cores, ${doc.machine.memGb} GB, ${doc.machine.platform} ${doc.machine.release}, node ${doc.machine.node}.`, ""];
  L.push("| Scenario | Wall | CPU | Peak RSS | Loop p99 | Read | Hashed | Sent | Received | Requests | R2 ops | Verified | Failed runs |", "|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const [name, b] of Object.entries<any>(doc.scenarios)) { const m = b.metrics; L.push(`| ${name} | ${fmt(m.wallMs, " s", 1000)} | ${fmt(m.cpuMs, " s", 1000)} | ${fmt(m.peakRssMb, " MB")} | ${fmt(m.eventLoopP99Ms, " ms")} | ${fmt(m.readMb, " MB")} | ${fmt(m.hashedMb, " MB")} | ${fmt(m.sentMb, " MB")} | ${fmt(m.receivedMb, " MB")} | ${fmt(m.requests)} | ${fmt(m.r2Ops)} | ${m.verifyOk ? "yes" : "NO"} | ${m.failedRuns} |`); }
  L.push("", "## Extra measurements", "");
  for (const [name, b] of Object.entries<any>(doc.scenarios)) { const ex = Object.entries(b.metrics).filter(([k]) => k.startsWith("extra.")); if (ex.length) { L.push(`### ${name}`); for (const [k, st] of ex) L.push(`- ${k.slice(6)}: ${fmt(st)}`); L.push(""); } }
  L.push("## Stage timings (median run, ms busy / count)", "");
  for (const [name, b] of Object.entries<any>(doc.scenarios)) {
    const good = b.runs.filter((r: any) => !r.error && r.worker?.stages); if (!good.length) continue;
    const med = [...good].sort((a: any, b: any) => a.wallMs - b.wallMs)[Math.floor((good.length - 1) / 2)];
    L.push(`### ${name} (run ${med.run})`); L.push("| stage | calls | busy ms | sum ms | errors |", "|---|---|---|---|---|");
    for (const [st, v] of Object.entries<any>(med.worker.stages).sort((a: any, b: any) => b[1].busyMs - a[1].busyMs)) if (v.count) L.push(`| ${st} | ${v.count} | ${v.busyMs} | ${v.sumMs} | ${v.errors} |`);
    L.push(""); const req = med.server?.requests; if (req) { L.push("Requests by route (median run):", ""); for (const [r, n] of Object.entries<number>(req).sort((a, b) => b[1] - a[1])) L.push(`- ${r}: ${n}`); L.push(""); }
  }
  const failed = Object.values<any>(doc.scenarios).flatMap((b) => b.runs.filter((r: any) => r.error)); if (failed.length) { L.push("## Failed runs", ""); for (const r of failed) L.push(`- ${r.scenario} run ${r.run}: ${r.error}`); }
  return L.join("\n");
}

// ── Scenario context ──────────────────────────────────────────────────
const api = new FakeApi(join(WORK, "blobs"));
let apiBase = "";
const deviceDir = (n: string) => join(WORK, "devices", n);
async function freshDevice(name: string, root: string, mode = "two-way", extra: Partial<Device["cfg"]> = {}): Promise<Device> {
  const dataDir = join(deviceDir(name), "data"); await rm(dataDir, { recursive: true, force: true }); await mkdir(dataDir, { recursive: true });
  return new Device(name, { root, dataDir, apiBase, mode, pollIntervalMs: POLL_MS, pairId: `pair-${name}`, remoteFolderId: "root", ...extra });
}
const sameDevice = (d: Device) => new Device(d.name, d.cfg);
const serverHas = (n: number) => () => api.files.size === n;
/** Server path+size set equals the disk's (no hashing): the cheap "settled" test for moves and renames. */
const pathsMatchDisk = (root: string) => async () => { const disk = await diskTreeSizes(root); const remote = api.tree(); const dk = Object.keys(disk); if (dk.length !== Object.keys(remote).length) return false; for (const p of dk) if (!remote[p] || remote[p].size !== disk[p]) return false; return true; };
async function measure(dev: Device, settled: () => boolean | Promise<boolean>, label: string, opts: { timeoutMs?: number; quietMs?: number; answerDeletions?: boolean } = {}) {
  const t0 = nowMs(); const idle = await dev.waitIdle(settled, { ...opts, label }); const worker = await dev.metrics({ logs: true }); return { ms: idle.ms, wall: nowMs() - t0, worker, server: api.snapshotCounters(), status: idle.lastStatus };
}
let livePids: Device[] = [];
async function record(name: string, run: number, fn: () => Promise<Omit<RunResult, "scenario" | "run">>): Promise<void> {
  log(`▶ ${name} run ${run}/${RUNS}`);
  const t0 = nowMs();
  try { const r = await fn(); results.push({ scenario: name, run, ...r }); log(`✓ ${name} run ${run}: ${Math.round(r.wallMs / 1000)} s${r.verify && !r.verify.ok ? " VERIFY FAILED" : ""}`); }
  catch (err: any) { log(`✗ ${name} run ${run}: ${err?.message ?? err}`); results.push({ scenario: name, run, wallMs: nowMs() - t0, error: String(err?.stack ?? err).slice(0, 2000) }); }
  await saveAll();
}
const track = (d: Device) => { livePids.push(d); return d; };
const verifyAgainst = async (root: string) => compareTrees(await diskTree(root), api.tree());

// ── Scenarios ─────────────────────────────────────────────────────────
type Scenario = { name: string; run: (run: number) => Promise<void> };
const scenarios: Scenario[] = [];

// S1a first sync, many small files + S2 restart + S3 one edit + S5 bulk change + S4 rename — chained on the same tree.
scenarios.push({ name: "big-tree-chain", run: async (run) => {
  const root = join(WORK, "trees", `small-${S.bigTree}`); await genSmallTree(root, S.bigTree);
  await api.reset();
  const a = track(await freshDevice("A", root));
  await record("s1-first-sync-small-files", run, async () => {
    const diskCount = Object.keys(await diskTreeSizes(root)).length;
    await a.start(); const m = await measure(a, serverHas(diskCount), "first sync", { timeoutMs: 3 * 3_600_000 });
    return { wallMs: m.ms + a.startMs, worker: m.worker, server: m.server, verify: await verifyAgainst(root), extra: { files: S.bigTree, filesPerSec: Math.round(S.bigTree / ((m.ms + a.startMs) / 1000)), startMs: a.startMs } };
  });
  if (a.exited) return;
  // S2 restart, nothing changed
  await record("s2-restart-unchanged", run, async () => {
    const stopMs = await a.stop(); api.resetCounters();
    const a2 = track(sameDevice(a)); await a2.start();
    const m = await measure(a2, pathsMatchDisk(root), "restart");
    (a as any).proc = a2.proc; Object.assign(a, { exited: a2.exited, startMs: a2.startMs }); (a as any).waiters = (a2 as any).waiters; (a as any).seq = (a2 as any).seq; (a as any).stderr = a2.stderr;
    return { wallMs: m.ms + a2.startMs, worker: m.worker, server: m.server, verify: await verifyAgainst(root), extra: { stopMs, startMs: a2.startMs, requestsTotal: Object.values(m.server.requests).reduce((x: number, y: any) => x + y, 0) } };
  });
  if (a.exited) return;
  // S3 one small edit → remote commit latency
  await record("s3-one-edit-latency", run, async () => {
    api.resetCounters(); await a.resetMetrics();
    const rel = `dir-0000/f-000001.txt`; const abs = join(root, rel); const before = api.find(rel)!.version;
    const t0 = nowMs(); await writeFile(abs, `edited at ${t0} run ${run}\n`.padEnd(1024, "x"));
    const m = await measure(a, () => (api.find(rel)?.version ?? 0) > before, "one edit", { timeoutMs: 600_000 });
    const committed = api.committedAt.get(rel) ?? 0;
    return { wallMs: m.ms, worker: m.worker, server: m.server, verify: await verifyAgainst(root), extra: { saveToCommitMs: committed - t0 } };
  });
  if (a.exited) return;
  // S5 many files changed at once
  await record("s5-bulk-change", run, async () => {
    api.resetCounters(); await a.resetMetrics();
    const versions = new Map<string, number>(); const rels: string[] = [];
    for (let i = 0; i < S.changed; i++) { const rel = `dir-${String(Math.floor(i / 100) + 1).padStart(4, "0")}/f-${String(i + 100).padStart(6, "0")}.txt`; rels.push(rel); versions.set(rel, api.find(rel)?.version ?? 0); }
    const t0 = nowMs(); await Promise.all(rels.map((rel) => writeFile(join(root, rel), `bulk ${t0} run ${run} ${rel}\n`.padEnd(1024, "y"))));
    const m = await measure(a, () => rels.every((rel) => (api.find(rel)?.version ?? 0) > versions.get(rel)!), "bulk change", { timeoutMs: 1_800_000 });
    const commits = rels.map((rel) => api.committedAt.get(rel) ?? 0); const last = Math.max(...commits);
    return { wallMs: m.ms, worker: m.worker, server: m.server, verify: await verifyAgainst(root), extra: { changed: S.changed, saveToLastCommitMs: last - t0, changedBytesMb: mb(S.changed * 1024) } };
  });
  if (a.exited) return;
  // S4 rename a folder containing N files
  await record("s4-rename-folder", run, async () => {
    api.resetCounters(); await a.resetMetrics();
    // Gather the first N files into one folder "big" first (dirs 0..N/100-1 are moved under it in a previous run? keep it simple: rename dir-0001 subtree holder)
    const holder = join(root, "holder"); const renamed = join(root, `holder-renamed-${run}`);
    const want = Math.min(S.renameFolderFiles, S.bigTree - 200);
    const prevRenamed = (await readdir(root)).find((n) => n.startsWith("holder-renamed-"));
    if (prevRenamed) await rename(join(root, prevRenamed), holder);
    else { await mkdir(holder); const dirs = Math.ceil(want / 100); for (let d = 0; d < dirs; d++) await rename(join(root, `dir-${String(d + 2).padStart(4, "0")}`), join(holder, `dir-${String(d + 2).padStart(4, "0")}`)); await a.waitIdle(pathsMatchDisk(root), { label: "gather", timeoutMs: 1_800_000 }); api.resetCounters(); await a.resetMetrics(); }
    const t0 = nowMs(); await rename(holder, renamed);
    const m = await measure(a, pathsMatchDisk(root), "rename", { timeoutMs: 1_800_000 });
    return { wallMs: m.ms, worker: m.worker, server: m.server, verify: await verifyAgainst(root), extra: { filesInFolder: want, reuploadedMb: mb(m.server.bytesIn), r2Puts: m.server.r2.put } };
  });
  await a.stop().catch(() => {});
}});

// S4b rename a folder whose files sit ABOVE the rename floor (RENAME_MIN_SIZE, 4 KiB): the big-tree s4 uses
// 1 KB files, which the planner never pairs as renames by design, so it cannot show the two-way move path (F23).
scenarios.push({ name: "rename-chain", run: async (run) => {
  const want = S.renameFolderFiles; const bytes = 8192;
  const root = join(WORK, "trees", `rename-${want}x${bytes}`); await genSmallTree(root, want, 100, "holder/dir", bytes);
  await api.reset();
  const a = track(await freshDevice("A", root));
  await a.start(); await a.waitIdle(serverHas(want), { label: "first sync", timeoutMs: 3_600_000 });
  if (a.exited) return;
  await record("s4b-rename-folder-8k", run, async () => {
    api.resetCounters(); await a.resetMetrics();
    const cur = (await readdir(root)).find((n) => n.startsWith("holder"))!;
    const t0 = nowMs(); await rename(join(root, cur), join(root, `holder-renamed-${run}-${t0}`));
    const asked = a.answered;
    const m = await measure(a, pathsMatchDisk(root), "rename", { timeoutMs: 1_800_000, answerDeletions: true });
    const req = m.server.requests as Record<string, number>;
    return { wallMs: m.ms, worker: m.worker, server: m.server, verify: await verifyAgainst(root), extra: { filesInFolder: want, fileBytes: bytes, questionsAnswered: a.answered - asked, reuploadedMb: mb(m.server.bytesIn), r2Puts: m.server.r2.put, fileMoves: req["files.move"] ?? 0, fileDeletes: req["files.delete"] ?? 0, hashedMb: mb(Object.values(m.worker.hashedBytes as Record<string, number>).reduce((x, y) => x + y, 0)) } };
  });
  await a.stop().catch(() => {});
}});

// S1b first sync RAW files (50 MB each) + S6 metadata-only touch
scenarios.push({ name: "raw-chain", run: async (run) => {
  const root = join(WORK, "trees", `raw-${S.rawCount}x${S.rawBytes}`);
  const marker = `${root}.generated`; let ok = false; try { ok = (await readFile(marker, "utf8")) === `${S.rawCount}:${S.rawBytes}`; } catch {}
  if (!ok) { await rm(root, { recursive: true, force: true }); for (let i = 0; i < S.rawCount; i++) await writePattern(join(root, `shoot-${String(Math.floor(i / 25)).padStart(2, "0")}`, `IMG_${String(i).padStart(4, "0")}.CR3`), S.rawBytes, i + 7); await writeFile(marker, `${S.rawCount}:${S.rawBytes}`); }
  await api.reset();
  const a = track(await freshDevice("A", root));
  await record("s1-first-sync-raw", run, async () => {
    await a.start(); const m = await measure(a, serverHas(S.rawCount), "raw first sync", { timeoutMs: 3 * 3_600_000 });
    const total = S.rawCount * S.rawBytes; const secs = (m.ms + a.startMs) / 1000;
    return { wallMs: m.ms + a.startMs, worker: m.worker, server: m.server, verify: await verifyAgainst(root), extra: { totalMb: mb(total), mbPerSec: Math.round(mb(total) / secs), sentOverChangedRatio: m.server.bytesIn / total, hashedOverChangedRatio: Object.values(m.worker.hashedBytes as Record<string, number>).reduce((x, y) => x + y, 0) / total, readOverChangedRatio: m.worker.readBytes / total } };
  });
  if (a.exited) return;
  await record("s6-metadata-only-touch-raw", run, async () => {
    api.resetCounters(); await a.resetMetrics();
    const rel = "shoot-00/IMG_0000.CR3"; const abs = join(root, rel); const before = api.find(rel)!;
    const t = new Date(); await utimes(abs, t, t);
    // Give the engine its debounce + a reconcile; "settled" = any request happened and nothing in flight for a while
    await sleep(12_000);
    const m = await measure(a, () => true, "touch", { quietMs: 5_000 });
    const after = api.find(rel)!;
    return { wallMs: m.ms, worker: m.worker, server: m.server, verify: await verifyAgainst(root), extra: { reuploaded: after.version !== before.version ? 1 : 0, sentMb: mb(m.server.bytesIn), readMb: mb(m.worker.readBytes), hashedMb: mb(Object.values(m.worker.hashedBytes as Record<string, number>).reduce((x, y) => x + y, 0)) } };
  });
  await a.stop().catch(() => {});
}});

// S1c one large video (multipart) + S6b touch + S8 network loss at 50 % + S8b app kill at 50 %
scenarios.push({ name: "video-chain", run: async (run) => {
  const root = join(WORK, "trees", `video-${S.video}`); const vid = join(root, "clips", "A001_C001.MOV");
  const marker = `${root}.generated`; let ok = false; try { ok = (await readFile(marker, "utf8")) === `${S.video}`; } catch {}
  if (!ok) { await rm(root, { recursive: true, force: true }); await writePattern(vid, S.video, 99); await writeFile(marker, `${S.video}`); }
  await api.reset();
  let a = track(await freshDevice("A", root));
  await record("s1-first-sync-video", run, async () => {
    await a.start(); const m = await measure(a, serverHas(1), "video first sync", { timeoutMs: 3 * 3_600_000 });
    const secs = (m.ms + a.startMs) / 1000;
    return { wallMs: m.ms + a.startMs, worker: m.worker, server: m.server, verify: await verifyAgainst(root), extra: { sizeMb: mb(S.video), mbPerSec: Math.round(mb(S.video) / secs), sentOverChangedRatio: m.server.bytesIn / S.video, hashedOverChangedRatio: Object.values(m.worker.hashedBytes as Record<string, number>).reduce((x, y) => x + y, 0) / S.video, readOverChangedRatio: m.worker.readBytes / S.video, parts: m.server.r2.part } };
  });
  if (a.exited) return;
  await record("s6-metadata-only-touch-video", run, async () => {
    api.resetCounters(); await a.resetMetrics(); const before = api.find("clips/A001_C001.MOV")!;
    const t = new Date(); await utimes(vid, t, t); await sleep(12_000);
    const m = await measure(a, () => true, "touch video", { quietMs: 5_000 }); const after = api.find("clips/A001_C001.MOV")!;
    return { wallMs: m.ms, worker: m.worker, server: m.server, verify: await verifyAgainst(root), extra: { reuploaded: after.version !== before.version ? 1 : 0, sentMb: mb(m.server.bytesIn), readMb: mb(m.worker.readBytes), hashedMb: mb(Object.values(m.worker.hashedBytes as Record<string, number>).reduce((x, y) => x + y, 0)) } };
  });
  await a.stop().catch(() => {});
  // S8a: network loss at 50 % of a large upload (connection dropped by the server once), fresh device state
  await api.reset(); a = track(await freshDevice("A", root));
  await record("s8-network-loss-at-50pct", run, async () => {
    api.faults.abortUploadAtBytes = Math.floor(Math.min(S.video, PART_SIZE) / 2); // half of the first part (or of the file, when it fits in one request)
    await a.start(); const m = await measure(a, serverHas(1), "netloss", { timeoutMs: 3 * 3_600_000 });
    return { wallMs: m.ms + a.startMs, worker: m.worker, server: m.server, verify: await verifyAgainst(root), extra: { sentOverSizeRatio: m.server.bytesIn / S.video, uploadErrors: m.worker.stages["client.uploadFile"]?.errors ?? 0, faultsFired: api.log.filter((l) => l.startsWith("fault")).length } };
  });
  await a.stop().catch(() => {});
  // S8b: app killed at 50 % of a large upload, then restarted
  await api.reset(); a = track(await freshDevice("A", root));
  await record("s8-app-kill-at-50pct", run, async () => {
    await a.start(); const half = S.video / 2; const t0 = nowMs();
    while (api.counters.bytesIn < half) { if (a.exited) throw new Error("worker died before 50 %"); if (nowMs() - t0 > 3_600_000) throw new Error("never reached 50 %"); await sleep(50); }
    const atKill = api.counters.bytesIn; a.kill(); await sleep(500);
    const a2 = track(sameDevice(a)); await a2.start(); const m = await measure(a2, serverHas(1), "after kill", { timeoutMs: 3 * 3_600_000 });
    a = a2;
    return { wallMs: nowMs() - t0, worker: m.worker, server: m.server, verify: await verifyAgainst(root), extra: { bytesAtKillMb: mb(atKill), totalSentMb: mb(m.server.bytesIn), sentOverSizeRatio: m.server.bytesIn / S.video, resumedFromKilledSession: m.server.requests["upload.init"] === 1 ? 1 : 0 } };
  });
  await a.stop().catch(() => {});
}});

// S3b two devices: edit on A → remote commit → B's disk. S7 reconnect after offline with changes on both sides. S9 idle.
scenarios.push({ name: "two-device-chain", run: async (run) => {
  const rootA = join(WORK, "trees", `mid-${S.midTree}`); await genSmallTree(rootA, S.midTree);
  const rootB = join(WORK, "devices", "B", "root"); await rm(rootB, { recursive: true, force: true }); await mkdir(rootB, { recursive: true });
  await api.reset();
  const a = track(await freshDevice("A", rootA)); const b = track(await freshDevice("B", rootB));
  await a.start(); await a.waitIdle(serverHas(S.midTree), { label: "A seed", timeoutMs: 3_600_000 });
  await record("s1-first-sync-pull", run, async () => {
    api.resetCounters(); await b.start(); const m = await measure(b, async () => Object.keys(await diskTreeSizes(rootB)).length === S.midTree, "B pull", { timeoutMs: 3_600_000 });
    return { wallMs: m.ms + b.startMs, worker: m.worker, server: m.server, verify: await verifyAgainst(rootB), extra: { files: S.midTree, filesPerSec: Math.round(S.midTree / ((m.ms + b.startMs) / 1000)) } };
  });
  if (a.exited || b.exited) return;
  // Let both settle fully (sync flags, echoes) before measuring latency
  await sleep(3_000); await a.waitIdle(() => true, { label: "A settle" }); await b.waitIdle(() => true, { label: "B settle" });
  for (let k = 0; k < 3; k++) await record("s3-edit-a-to-b-latency", run * 10 + k, async () => {
    api.resetCounters(); await a.resetMetrics(); await b.resetMetrics();
    const rel = `dir-0001/f-00010${k}.txt`; const content = `latency ${nowMs()} run ${run} k ${k}\n`.padEnd(1024, "z"); const before = api.find(rel)!.version;
    const t0 = nowMs(); await writeFile(join(rootA, rel), content);
    let committed = 0, arrived = 0;
    while (!arrived) { if (nowMs() - t0 > 600_000) throw new Error("edit never reached B"); if (!committed && (api.find(rel)?.version ?? 0) > before) committed = api.committedAt.get(rel) ?? nowMs(); try { const got = await readFile(join(rootB, rel), "utf8"); if (got === content) arrived = nowMs(); } catch {} if (!arrived) await sleep(50); }
    await a.waitIdle(() => true, { label: "A after edit" }); await b.waitIdle(() => true, { label: "B after edit" });
    const wa = await a.metrics(); const wb = await b.metrics();
    return { wallMs: arrived - t0, worker: wa, server: api.snapshotCounters(), verify: await verifyAgainst(rootB), extra: { saveToCommitMs: committed - t0, commitToDeviceBMs: arrived - committed, requestsA: Object.values(wa.stages as Record<string, any>).filter((_, i) => false).length, bRequests: Object.values(api.counters.requests).reduce((x, y) => x + y, 0), pollIntervalMs: POLL_MS, echoDownloadsOnA: wa.stages["engine.downloadRemoteFile"]?.count ?? 0, echoUploadsOnB: wb.stages["engine.uploadLocalFile"]?.count ?? 0 } };
  });
  if (a.exited || b.exited) return;
  // S7 reconnect after offline: stop A, change 50 files on A's disk and 50 others on the server (via B's disk), one file on both sides
  await record("s7-reconnect-both-sides", run, async () => {
    await a.stop(); api.resetCounters();
    const nA = Math.min(50, S.midTree / 4), nB = nA; const t0 = nowMs();
    for (let i = 0; i < nA; i++) await writeFile(join(rootA, `dir-0000/f-${String(i).padStart(6, "0")}.txt`), `offline A ${run} ${i} ${t0}\n`.padEnd(1024, "a"));
    for (let i = 0; i < nB; i++) await writeFile(join(rootB, `dir-0001/f-${String(100 + i).padStart(6, "0")}.txt`), `offline B ${run} ${i} ${t0}\n`.padEnd(1024, "b"));
    await writeFile(join(rootA, "dir-0000/f-000099.txt"), `conflict A ${run} ${t0}\n`.padEnd(1024, "A"));
    await writeFile(join(rootB, "dir-0000/f-000099.txt"), `conflict B ${run} ${t0}\n`.padEnd(1024, "B"));
    await b.waitIdle(() => [...Array(nB).keys()].every((i) => (api.find(`dir-0001/f-${String(100 + i).padStart(6, "0")}.txt`)?.version ?? 0) >= 2) && (api.find("dir-0000/f-000099.txt")?.version ?? 0) >= 2, { label: "B pushes offline edits", timeoutMs: 600_000 });
    api.resetCounters(); await b.resetMetrics();
    const t1 = nowMs(); const a2 = track(sameDevice(a)); await a2.start();
    const m = await measure(a2, () => [...Array(nA).keys()].every((i) => (api.find(`dir-0000/f-${String(i).padStart(6, "0")}.txt`)?.version ?? 0) >= 2), "A reconnect", { timeoutMs: 1_800_000 });
    // B must also receive A's changes
    await b.waitIdle(async () => { for (let i = 0; i < nA; i++) { try { if (!(await readFile(join(rootB, `dir-0000/f-${String(i).padStart(6, "0")}.txt`), "utf8")).startsWith(`offline A ${run} ${i}`)) return false; } catch { return false; } } return true; }, { label: "B receives A", timeoutMs: 600_000 });
    await a2.waitIdle(() => true, { label: "A settle" });
    const treeA = await diskTree(rootA), treeB = await diskTree(rootB); const same = compareTrees(treeA, treeB); const conflicts = Object.keys(treeA).filter((p) => /conflict/i.test(p));
    Object.assign(a, { proc: a2.proc, exited: a2.exited, startMs: a2.startMs, waiters: (a2 as any).waiters, seq: (a2 as any).seq, stderr: a2.stderr });
    return { wallMs: nowMs() - t1, worker: m.worker, server: m.server, verify: { ...await verifyAgainst(rootA), devicesAgree: same.ok, deviceDiff: same }, extra: { convergeMs: m.ms + a2.startMs, conflictCopies: conflicts.length, changedEachSide: nA, filesInTree: S.midTree, requestsOnReconnect: Object.values(m.server.requests).reduce((x: number, y: any) => x + y, 0) } };
  });
  if (a.exited || b.exited) return;
  // S9 idle: nothing changes; measure what the engines cost per minute
  const idleMinutes = run === 1 ? IDLE_MIN : Math.min(IDLE_MIN, 3);
  await record("s9-idle", run, async () => {
    await a.waitIdle(() => true, { label: "pre-idle" }); await b.waitIdle(() => true, { label: "pre-idle" });
    api.resetCounters(); await a.resetMetrics(); await b.resetMetrics(); const t0 = nowMs();
    await sleep(idleMinutes * 60_000);
    const wa = await a.metrics(); const wb = await b.metrics(); const srv = api.snapshotCounters(); const mins = (nowMs() - t0) / 60_000;
    return { wallMs: nowMs() - t0, worker: wa, server: srv, verify: await verifyAgainst(rootA), extra: { minutes: Math.round(mins * 10) / 10, cpuMsPerMinA: Math.round((wa.cpuUserMs + wa.cpuSystemMs) / mins), cpuMsPerMinB: Math.round((wb.cpuUserMs + wb.cpuSystemMs) / mins), requestsPerMinBoth: Math.round(Object.values(srv.requests).reduce((x, y) => x + y, 0) / mins * 10) / 10, kbPerMinBoth: Math.round((srv.bytesIn + srv.bytesOut) / 1024 / mins), rssMbA: wa.peakRssMb, rssMbB: wb.peakRssMb, readMbA: mb(wa.readBytes), fullListings: srv.requests["snapshot.full"] ?? 0, deltaPolls: srv.requests["snapshot.delta"] ?? 0 } };
  });
  await a.stop().catch(() => {}); await b.stop().catch(() => {});
}});
async function diskTreeSizes(root: string): Promise<Record<string, number>> { const out: Record<string, number> = {}; async function walk(d: string, rel: string) { for (const e of await readdir(d, { withFileTypes: true })) { if (e.name.startsWith(".")) continue; const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) await walk(join(d, e.name), r); else if (!e.name.endsWith(".dosya-sync-tmp") && !e.name.endsWith(".meta")) out[r] = (await stat(join(d, e.name))).size; } } await walk(root, ""); return out; }

// Raw baseline: same bytes straight to the blob store on the same loopback, no engine.
scenarios.push({ name: "raw-baseline", run: async (run) => {
  await record("baseline-put-small-files", run, async () => {
    await api.reset(); const n = Math.min(S.bigTree, 20_000); const body = Buffer.alloc(1024, 1); const t0 = nowMs(); let i = 0;
    await Promise.all([...Array(8)].map(async () => { while (i < n) { const k = i++; const r = await fetch(`${apiBase}/r2/base-${k}`, { method: "PUT", body }); await r.arrayBuffer(); } }));
    const ms = nowMs() - t0; return { wallMs: ms, server: api.snapshotCounters(), extra: { files: n, filesPerSec: Math.round(n / (ms / 1000)), concurrency: 8 } };
  });
  await record("baseline-put-large", run, async () => {
    await api.reset(); const size = S.video; const path = join(WORK, "trees", `video-${S.video}`, "clips", "A001_C001.MOV"); try { await stat(path); } catch { await writePattern(path, size, 99); }
    const t0 = nowMs(); const fh = await open(path, "r");
    await new Promise<void>((res, rej) => { const u = new URL(`${apiBase}/r2/base-large`); const rq = httpRequest({ host: u.hostname, port: u.port, path: u.pathname, method: "PUT", headers: { "content-length": String(size) } }, (r) => { r.resume(); r.on("end", () => r.statusCode === 200 ? res() : rej(new Error(`status ${r.statusCode}`))); }); rq.on("error", rej); fh.createReadStream().pipe(rq); });
    await fh.close();
    const ms = nowMs() - t0; return { wallMs: ms, server: api.snapshotCounters(), extra: { sizeMb: mb(size), mbPerSec: Math.round(mb(size) / (ms / 1000)) } };
  });
}});

// ── Main ──────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  await mkdir(WORK, { recursive: true }); await mkdir(outDir, { recursive: true });
  apiBase = await api.start();
  log(`sync bench scale=${SCALE} runs=${RUNS} out=${outDir} api=${apiBase} work=${WORK}`);
  log(S.label);
  const chosen = scenarios.filter((s) => !ONLY || ONLY.includes(s.name));
  for (let run = 1; run <= RUNS; run++) for (const s of chosen) { log(`━━ ${s.name} run ${run}`); try { await s.run(run); } catch (err: any) { log(`chain ${s.name} run ${run} aborted: ${err?.message ?? err}`); } for (const d of livePids) { try { if (!d.exited) d.kill(); } catch {} } livePids = []; }
  await saveAll(); await api.stop();
  log(`done → ${outDir}/summary.md`);
}
main().catch(async (err) => { log(`FATAL ${err?.stack ?? err}`); await saveAll().catch(() => {}); process.exit(1); });
