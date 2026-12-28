/**
 * Sync-engine fuzz harness (audit Phase 8).
 *
 * Two or more "devices" (the real SyncEngine + RemoteClient, one child process
 * each, see ../sync-bench/worker.ts) share one in-memory server
 * (../sync-bench/fake-api.ts, the routes and quirks of api.dosya.dev on
 * loopback). A seeded random walk applies file operations on the devices and
 * on the server, drops the network, takes one device offline, kills and
 * restarts a device, and skews clocks. When everything has settled it checks:
 *
 *   1. convergence: every device's folder equals the server, path by path, byte by byte;
 *   2. the model: the tree the operations should have produced is what is there,
 *      with keep-both conflict copies allowed where two devices edited one file;
 *   3. no resurrection: a path the operations deleted or moved away never comes back;
 *   4. no loss: every piece of content the model still holds is present;
 *   5. a clean engine: no sync errors left, no pending ops, no runaway requests.
 *
 * What is fake: the server, the network (loopback + injected faults), the
 * device clocks (Date.now offset in the worker + mtimes set by this script) and
 * the server clock. What is real: the engine, its SQLite index, the watcher
 * and the file system (a scratch folder per device). A fake file system would
 * need the engine, chokidar and better-sqlite3 to take one, which is a change
 * to every layer; the scratch folder keeps the harness honest instead.
 *
 * The same seed replays the same operation list; timing between the engine's
 * threads is not replayed, so a failure may need a few runs of one seed. Every
 * run saves ops.json (replayable), result.json and the engine logs.
 *
 *   node node_modules/vite-node/vite-node.mjs scripts/sync-fuzz/fuzz.ts \
 *     --seed 7 --ops 60 --devices 2 --out fuzz-results --work /tmp/fuzz
 *   # --seeds 1-20   run several seeds in a row    --poll 1000   --quiet 4000
 *   # --skew A=-90000,server=30000   clock offsets in ms   FUZZ_VERBOSE=1
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { FakeApi } from "../sync-bench/fake-api";

// ── Arguments ─────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const arg = (name: string, dflt: string): string => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : dflt; };
const SEEDS: number[] = (() => { const s = arg("seeds", ""); if (!s) return [Number(arg("seed", "1"))]; const m = /^(\d+)-(\d+)$/.exec(s); if (m) return Array.from({ length: Number(m[2]) - Number(m[1]) + 1 }, (_, i) => Number(m[1]) + i); return s.split(",").map(Number); })();
const OPS = Number(arg("ops", "60"));
const DEVICES = Number(arg("devices", "2"));
const POLL_MS = Number(arg("poll", "1000"));
const QUIET_MS = Number(arg("quiet", "4000"));
const OUT = arg("out", "fuzz-results");
const WORK = arg("work", join(tmpdir(), "dosya-sync-fuzz"));
const SKEW: Record<string, number> = Object.fromEntries(arg("skew", "").split(",").filter(Boolean).map((kv) => { const [k, v] = kv.split("="); return [k, Number(v)]; }));
const SETTLE_TIMEOUT_MS = Number(arg("settle-timeout", "300000"));
const VERBOSE = !!process.env.FUZZ_VERBOSE;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const sha = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");
const log = (s: string): void => { console.log(`${new Date().toISOString().slice(11, 23)} ${s}`); };

// ── Seeded random ─────────────────────────────────────────────────────
class Rng {
  private s: number;
  constructor(seed: number) { this.s = seed >>> 0 || 1; }
  next(): number { let t = (this.s += 0x6d2b79f5); t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }
  int(lo: number, hi: number): number { return lo + Math.floor(this.next() * (hi - lo + 1)); }
  pick<T>(xs: T[]): T { return xs[Math.floor(this.next() * xs.length)]; }
  chance(p: number): boolean { return this.next() < p; }
  weighted<T extends string>(table: Record<T, number>): T { const entries = Object.entries(table) as [T, number][]; let r = this.next() * entries.reduce((n, [, w]) => n + w, 0); for (const [k, w] of entries) { r -= w; if (r <= 0) return k; } return entries[entries.length - 1][0]; }
}

// ── Device (worker process) ───────────────────────────────────────────
interface DeviceCfg { root: string; dataDir: string; apiBase: string; mode: string; pollIntervalMs: number; pairId: string; remoteFolderId: string; cookie: string; keepLogs: boolean }
class Device {
  proc!: ChildProcess; private seq = 0; private waiters = new Map<number, (m: any) => void>();
  stderr: string[] = []; exited = true; logsRead = 0; readonly logs: string[] = [];
  constructor(readonly name: string, readonly cfg: DeviceCfg, readonly clockOffsetMs: number) {}
  async start(): Promise<void> {
    this.proc = spawn(process.execPath, ["--max-old-space-size=1024", "node_modules/vite-node/vite-node.mjs", "scripts/sync-bench/worker.ts"], {
      cwd: process.cwd(), stdio: ["ignore", "ignore", "pipe", "ipc"],
      env: { ...process.env, BENCH_WORKER_CONFIG: JSON.stringify(this.cfg), FUZZ_CLOCK_OFFSET_MS: String(this.clockOffsetMs), NODE_NO_WARNINGS: "1" },
    });
    this.exited = false;
    this.proc.stderr!.on("data", (d) => { const s = String(d); this.stderr.push(s); if (this.stderr.length > 200) this.stderr.splice(0, 100); if (VERBOSE) process.stderr.write(`[${this.name}] ${s}`); });
    this.proc.on("exit", () => { this.exited = true; for (const w of this.waiters.values()) w({ type: "error", error: "worker exited" }); this.waiters.clear(); });
    this.proc.on("message", (m: any) => { if (m.type === "ready") { this.waiters.get(-1)?.(m); return; } const w = this.waiters.get(m.id); if (w) { this.waiters.delete(m.id); w(m); } });
    await new Promise<void>((res, rej) => { const t = setTimeout(() => rej(new Error(`${this.name}: no ready in 120 s\n${this.stderr.join("")}`)), 120_000); this.waiters.set(-1, () => { clearTimeout(t); this.waiters.delete(-1); res(); }); });
    this.logsRead = 0;
  }
  private call(cmd: string, extra: Record<string, unknown> = {}, timeoutMs = 60_000): Promise<any> {
    if (this.exited) return Promise.reject(new Error(`${this.name}: worker exited`));
    const id = ++this.seq;
    return new Promise((res, rej) => { const t = setTimeout(() => { this.waiters.delete(id); rej(new Error(`${this.name}: ${cmd} timed out`)); }, timeoutMs); this.waiters.set(id, (m) => { clearTimeout(t); if (m.type === "error") rej(new Error(m.error)); else res(m); }); this.proc.send({ cmd, id, ...extra }); });
  }
  status = () => this.call("status").then((m) => m.data);
  metrics = () => this.call("metrics", { logs: false }).then((m) => m.data);
  syncNow = () => this.call("syncNow");
  confirmDeletion = () => this.call("confirmDeletion", {}, 120_000);
  /** Pull the engine's log lines written since the last pull into this.logs. */
  async pullLogs(): Promise<void> { if (this.exited) return; const m = await this.call("logs", { from: this.logsRead }).catch(() => null); if (m) { this.logs.push(...m.data.map((l: string) => `[${this.name}] ${l}`)); this.logsRead += m.data.length; } }
  async stop(): Promise<void> { if (this.exited) return; await this.pullLogs(); await this.call("stop", {}, 120_000).catch(() => {}); await new Promise<void>((r) => { if (this.exited) r(); else { this.proc.once("exit", () => r()); setTimeout(() => { this.proc.kill("SIGKILL"); r(); }, 10_000); } }); }
  /** The app dies without a word (power loss, force quit). */
  async kill(): Promise<void> { await this.pullLogs(); this.logs.push(`[${this.name}] *** KILLED (SIGKILL) ***`); this.proc.kill("SIGKILL"); await new Promise<void>((r) => { if (this.exited) r(); else this.proc.once("exit", () => r()); }); }
}

// ── Trees ─────────────────────────────────────────────────────────────
type Tree = Record<string, string>; // path -> sha256
async function diskTree(root: string): Promise<Tree> {
  const out: Tree = {};
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [] as any[])) {
      const r = rel ? `${rel}/${e.name}` : e.name; const abs = join(dir, e.name);
      if (e.isDirectory()) { if (e.name === ".dosya-trash") continue; await walk(abs, r); }
      else if (e.isFile()) { if (e.name.endsWith(".dosya-sync-tmp") || e.name.endsWith(".meta") || e.name.startsWith("._") || e.name === ".DS_Store") continue; const b = await readFile(abs).catch(() => null); if (b) out[r] = sha(b); }
    }
  };
  await walk(root, ""); return out;
}
function diffTrees(a: Tree, b: Tree): { onlyA: string[]; onlyB: string[]; differ: string[] } {
  const onlyA: string[] = [], onlyB: string[] = [], differ: string[] = [];
  for (const [p, h] of Object.entries(a)) { if (!(p in b)) onlyA.push(p); else if (b[p] !== h) differ.push(p); }
  for (const p of Object.keys(b)) if (!(p in a)) onlyB.push(p);
  return { onlyA: onlyA.sort(), onlyB: onlyB.sort(), differ: differ.sort() };
}
const CONFLICT_COPY = /\(conflict copy \d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2} from [^)]*\)/;

// ── The model: what the operations should leave behind ───────────────
/**
 * A path maps to the set of contents that may legitimately be at it (one
 * content normally; several after concurrent edits, where keep-both puts the
 * others into conflict copies). `gone` holds paths whose last operation removed
 * them; if one is back at the end, something resurrected it.
 */
class Model {
  readonly files = new Map<string, Set<string>>();
  readonly gone = new Set<string>();
  /** sha -> the bytes, so a missing content can be named. */
  readonly contents = new Map<string, number>();
  set(path: string, hash: string, size: number): void { this.files.set(path, new Set([hash])); this.gone.delete(path); this.contents.set(hash, size); }
  /** A concurrent edit: `hash` joins the possible contents of `path`. */
  also(path: string, hash: string, size: number): void { const s = this.files.get(path) ?? new Set(); s.add(hash); this.files.set(path, s); this.gone.delete(path); this.contents.set(hash, size); }
  remove(path: string): void { this.files.delete(path); this.gone.add(path); }
  move(from: string, to: string): void { const s = this.files.get(from); this.files.delete(from); this.gone.add(from); if (s) { this.files.set(to, s); this.gone.delete(to); } }
  dirs(): string[] { const out = new Set<string>([""]); for (const p of this.files.keys()) { let d = dirname(p); while (d !== ".") { out.add(d); d = dirname(d); } } return [...out]; }
  under(dir: string): string[] { return [...this.files.keys()].filter((p) => dir === "" || p.startsWith(`${dir}/`)); }
  /** Rename or move a whole folder. */
  moveDir(from: string, to: string): void { for (const p of this.under(from)) this.move(p, `${to}${p.slice(from.length)}`); }
  removeDir(dir: string): void { for (const p of this.under(dir)) this.remove(p); }
}

// ── One run ───────────────────────────────────────────────────────────
interface Op { n: number; t: number; device?: string; kind: string; path?: string; to?: string; size?: number; hash?: string; ms?: number; note?: string }
interface RunResult { seed: number; ops: number; devices: number; ok: boolean; failures: string[]; races: string[]; settleMs: number | null; counts: Record<string, number>; server: unknown; outDir: string }

async function runSeed(seed: number): Promise<RunResult> {
  const rng = new Rng(seed);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const outDir = join(OUT, `${stamp}-seed${seed}`);
  await mkdir(outDir, { recursive: true });
  const work = join(WORK, `seed${seed}`);
  await rm(work, { recursive: true, force: true }); await mkdir(work, { recursive: true });

  const api = new FakeApi(join(work, "blobs"));
  api.keepReplacedBlobs = true; // like R2: an older version's object stays readable (seed 10)
  api.clockOffsetMs = SKEW.server ?? 0;
  const apiBase = await api.start();
  const names = ["A", "B", "C", "D"].slice(0, DEVICES);
  const devices = new Map<string, Device>();
  for (const n of names) {
    const root = join(work, n, "files"); const dataDir = join(work, n, "data");
    await mkdir(root, { recursive: true }); await mkdir(dataDir, { recursive: true });
    devices.set(n, new Device(n, { root, dataDir, apiBase, mode: "two-way", pollIntervalMs: POLL_MS, pairId: `pair-${n}`, remoteFolderId: "root", cookie: `dev-${n}`, keepLogs: true }, SKEW[n] ?? 0));
  }
  const model = new Model();
  const ops: Op[] = [];
  // Operations between two successful waits are concurrent with each other. A
  // delete on one device that races a move or edit of the same file on another
  // may legitimately leave the file alive (keeping is the safe side), so such
  // outcomes are reported as races, not failures.
  let epoch = 0;
  const deletedAt = new Map<string, { epoch: number; device: string }>();
  const editedAt = new Map<string, { epoch: number; device: string }>();
  const dirMoves: { from: string; to: string; epoch: number; device: string }[] = [];
  /** A file renamed or moved away from a path, by whom and when (audit F23: a folder move on the other device in the same epoch carries the old copy along). */
  const movedAt = new Map<string, { epoch: number; device: string; to: string }>();
  /** The path a file rename or move landed on, by whom and when. */
  const movedTo = new Map<string, { epoch: number; device: string; from: string }>();
  const raceOutcomes: string[] = [];
  const failures: string[] = [];
  const t0 = Date.now();
  const record = (op: Omit<Op, "n" | "t">): void => { const o = { n: ops.length + 1, t: Date.now() - t0, ...op }; ops.push(o); log(`#${o.n} ${o.device ?? "server"} ${o.kind} ${o.path ?? ""}${o.to ? ` -> ${o.to}` : ""}${o.size !== undefined ? ` ${o.size} B` : ""}${o.ms ? ` ${o.ms} ms` : ""}${o.note ? ` (${o.note})` : ""}`); };

  // Content: random bytes of a size that is mostly small, sometimes a few MB.
  const makeContent = (sizeHint?: number): Buffer => {
    const size = sizeHint ?? (rng.chance(0.08) ? rng.int(1 << 20, 3 << 20) : rng.int(0, 64 << 10));
    const b = Buffer.allocUnsafe(size);
    for (let i = 0; i < size; i += 4) { const v = (rng.next() * 4294967296) >>> 0; for (let k = 0; k < 4 && i + k < size; k++) b[i + k] = (v >>> (8 * k)) & 255; }
    return b;
  };
  let nameSeq = 0;
  const newName = (): string => `${rng.pick(["note", "photo", "report", "data", "draft", "Ünïcödé", "a b c", "x"])}-${++nameSeq}.${rng.pick(["txt", "md", "bin", "jpg", "pdf"])}`;
  const newDirName = (): string => `${rng.pick(["dir", "folder", "Projects", "2026", "ar chive"])}-${++nameSeq}`;
  /** Write bytes on a device with that device's clock on the mtime. */
  const writeOn = async (d: Device, rel: string, bytes: Buffer): Promise<void> => {
    const abs = join(d.cfg.root, rel); await mkdir(dirname(abs), { recursive: true }); await writeFile(abs, bytes);
    if (d.clockOffsetMs) { const t = (Date.now() + d.clockOffsetMs) / 1000; await utimes(abs, t, t); }
  };
  const existing = (): string[] => [...model.files.keys()];
  /** True when every modelled file under `dir` is on this device: moving or deleting the folder then means the whole folder. */
  const hasWholeDir = async (d: Device, dir: string): Promise<boolean> => { for (const p of model.under(dir)) if ((await onDisk(d, p)) === null) return false; return true; };
  /** sha256 of `rel` on this device, null when it is not there. */
  const onDisk = async (d: Device, rel: string): Promise<string | null> => readFile(join(d.cfg.root, rel)).then((b) => sha(b), () => null);
  /** Files this device has AND that match what the model expects: editing those is a plain edit, anything else a concurrent one. */
  const upToDate = async (d: Device): Promise<string[]> => { const out: string[] = []; for (const p of existing()) { const h = await onDisk(d, p); if (h && model.files.get(p)!.has(h)) out.push(p); } return out; };
  const dirsWithFiles = (): string[] => [...new Set(existing().map((p) => dirname(p)).filter((d) => d !== "."))];

  // The operations, with their weights.
  const WEIGHTS = { create: 18, edit: 12, editSameSize: 4, touch: 4, delete: 8, renameFile: 6, moveFile: 5, burst: 5, renameDir: 5, moveDir: 3, deleteDir: 3, serverEdit: 5, serverDelete: 3, serverRename: 3, concurrentEdit: 4, netBlip: 4, deviceOffline: 3, crash: 3, waitIdle: 6 };

  // The "user" of every device: a question about a mass deletion is answered
  // "delete them from the cloud too" (or, for one that arrived from the
  // server, "delete them here too"), since every deletion here was meant.
  const questions: string[] = [];
  const allIdle = async (): Promise<boolean> => {
    for (const d of devices.values()) {
      if (d.exited) return false;
      const s = await d.status().catch(() => null);
      if (!s) return false;
      if (s.status === "needs-confirmation" || s.pendingDeletion) {
        questions.push(`${d.name}@${Date.now() - t0} ms`); log(`  ${d.name} asks about a mass deletion ${s.pendingDeletion === "remote" ? "from the server -> answered: delete them here too" : "-> answered: delete them from the cloud too"}`);
        await d.confirmDeletion().catch((e) => failures.push(`${d.name}: confirmDeletion failed: ${e?.message ?? e}`));
        return false;
      }
      // An op waiting for its retry (a failed upload after the line came back) is work still to come, not idle: seed 8's
      // edit sat in that state through a wait, and the folder move on the other device then read as a later epoch.
      if (!s.running || s.status !== "idle" || s.syncing || s.queuedEvents > 0 || s.activeTransfers > 0 || (s.opsPending ?? 0) > 0) return false;
    }
    return Date.now() - api.lastBusyRequestAt > 1000;
  };
  const waitIdle = async (label: string, timeoutMs: number): Promise<number | null> => {
    const start = Date.now(); let quietSince = 0; let lastLog = start;
    for (;;) {
      const idle = await allIdle(); const t = Date.now();
      if (idle) { if (!quietSince) quietSince = t; if (t - quietSince >= QUIET_MS) return quietSince - start; } else quietSince = 0;
      if (t - start > timeoutMs) { const st: Record<string, unknown> = {}; for (const [n, d] of devices) st[n] = d.exited ? "exited" : await d.status().catch((e) => String(e)); failures.push(`${label}: not idle after ${Math.round((t - start) / 1000)} s: ${JSON.stringify(st)}`); return null; }
      if (t - lastLog > 20_000) { lastLog = t; const st: Record<string, unknown> = {}; for (const [n, d] of devices) st[n] = d.exited ? "exited" : await d.status().then((s) => `${s.status}/${s.phase ?? ""} q=${s.queuedEvents} x=${s.activeTransfers} ${s.statusText ?? ""}`).catch(() => "?"); log(`  …${label} ${Math.round((t - start) / 1000)} s server=${api.files.size} ${JSON.stringify(st)}`); }
      await sleep(250);
    }
  };

  let settleMs: number | null = null;
  const counts: Record<string, number> = {};
  try {
    for (const d of devices.values()) await d.start();
    log(`seed ${seed}: ${names.length} devices up, api ${apiBase}, work ${work}`);

    let skipped = 0;
    for (let i = 0; i < OPS; i++) {
      if (++skipped > OPS * 20) { failures.push("harness: too many operations skipped (nothing applicable)"); break; }
      const kind = rng.weighted(WEIGHTS);
      counts[kind] = (counts[kind] ?? 0) + 1;
      const d = devices.get(rng.pick(names))!;
      const dev = d.exited ? [...devices.values()].find((x) => !x.exited) ?? d : d;
      switch (kind) {
        case "create": { const dir = rng.chance(0.6) ? rng.pick(model.dirs()) : ""; const rel = dir ? `${dir}/${newName()}` : newName(); const b = makeContent(); await writeOn(dev, rel, b); model.set(rel, sha(b), b.length); editedAt.set(rel, { epoch, device: dev.name }); record({ device: dev.name, kind, path: rel, size: b.length }); break; }
        case "edit": case "editSameSize": {
          const xs = existing(); if (!xs.length) { i--; break; }
          const rel = rng.pick(xs); const have = await onDisk(dev, rel);
          const fresh = have !== null && model.files.get(rel)!.has(have);
          const cur = model.contents.get([...model.files.get(rel)!][0]) ?? 0; const b = makeContent(kind === "editSameSize" ? Math.max(cur, 4) : undefined);
          await writeOn(dev, rel, b);
          // Editing a copy that is not yet the newest (or not there yet) races another device's write: both contents may survive.
          // A fresh copy that is one of SEVERAL allowed contents (a concurrent edit still in flight) supersedes only its own
          // branch: the other device's concurrent content stays allowed (skew seed 3, 2026-12-28: an offline device edited
          // its own concurrent write again and the model wrongly demanded that it beat the other device's write).
          const branches = model.files.get(rel)!;
          if (fresh && branches.size > 1) { branches.delete(have!); model.also(rel, sha(b), b.length); }
          else if (fresh) model.set(rel, sha(b), b.length); else model.also(rel, sha(b), b.length);
          { const prev = editedAt.get(rel); editedAt.set(rel, { epoch, device: prev && prev.epoch === epoch && prev.device !== dev.name && !prev.device.split("+").includes(dev.name) ? `${prev.device}+${dev.name}` : dev.name }); }
          record({ device: dev.name, kind, path: rel, size: b.length, note: fresh ? undefined : (have === null ? "device had no copy yet: concurrent create" : "device copy was stale: concurrent edit") }); break;
        }
        case "touch": { const xs = existing(); if (!xs.length) { i--; break; } const rel = rng.pick(xs); if ((await onDisk(dev, rel)) === null) { i--; break; } const abs = join(dev.cfg.root, rel); const t = (Date.now() + dev.clockOffsetMs) / 1000 + rng.int(1, 5); await utimes(abs, t, t).catch(() => {}); record({ device: dev.name, kind, path: rel }); break; }
        case "delete": { const xs = existing(); if (!xs.length) { i--; break; } const rel = rng.pick(xs); if ((await onDisk(dev, rel)) === null) { i--; break; } await rm(join(dev.cfg.root, rel), { force: true }); model.remove(rel); deletedAt.set(rel, { epoch, device: dev.name }); record({ device: dev.name, kind, path: rel }); break; }
        case "renameFile": { const xs = existing(); if (!xs.length) { i--; break; } const rel = rng.pick(xs); const to = join(dirname(rel), newName()).replace(/^\.\//, ""); const ok = await rename(join(dev.cfg.root, rel), join(dev.cfg.root, to)).then(() => true, () => false); if (!ok) { i--; break; } model.move(rel, to); movedAt.set(rel, { epoch, device: dev.name, to }); movedTo.set(to, { epoch, device: dev.name, from: rel }); record({ device: dev.name, kind, path: rel, to }); break; }
        case "moveFile": { const xs = existing(); const ds = model.dirs(); if (!xs.length) { i--; break; } const rel = rng.pick(xs); const dir = rng.pick(ds.length > 1 ? ds : [newDirName()]); const to = dir ? `${dir}/${rel.split("/").pop()}` : rel.split("/").pop()!; if (to === rel || model.files.has(to)) { i--; break; } if ((await onDisk(dev, rel)) === null) { i--; break; } await mkdir(join(dev.cfg.root, dirname(to)), { recursive: true }); const ok = await rename(join(dev.cfg.root, rel), join(dev.cfg.root, to)).then(() => true, () => false); if (!ok) { i--; break; } model.move(rel, to); movedAt.set(rel, { epoch, device: dev.name, to }); movedTo.set(to, { epoch, device: dev.name, from: rel }); record({ device: dev.name, kind, path: rel, to }); break; }
        case "burst": { const dir = newDirName(); const n = rng.int(5, 40); for (let k = 0; k < n; k++) { const rel = `${dir}/${newName()}`; const b = makeContent(rng.int(0, 4096)); await writeOn(dev, rel, b); model.set(rel, sha(b), b.length); } record({ device: dev.name, kind, path: dir, size: n, note: `${n} files` }); break; }
        case "renameDir": case "moveDir": { const ds = dirsWithFiles(); if (!ds.length) { i--; break; } const from = rng.pick(ds); if (!(await hasWholeDir(dev, from))) { i--; break; } let to: string; if (kind === "renameDir") to = join(dirname(from), newDirName()).replace(/^\.\//, ""); else { const parents = model.dirs().filter((p) => p !== from && !p.startsWith(`${from}/`) && dirname(from) !== p); if (!parents.length) { i--; break; } const parent = rng.pick(parents); to = parent ? `${parent}/${from.split("/").pop()}` : from.split("/").pop()!; } if (to === from || model.dirs().includes(to)) { i--; break; } await mkdir(join(dev.cfg.root, dirname(to)), { recursive: true }); const ok = await rename(join(dev.cfg.root, from), join(dev.cfg.root, to)).then(() => true, () => false); if (!ok) { i--; break; } model.moveDir(from, to); dirMoves.push({ from, to, epoch, device: dev.name }); record({ device: dev.name, kind, path: from, to, size: model.under(to).length }); break; }
        case "deleteDir": { const ds = dirsWithFiles(); if (!ds.length) { i--; break; } const dir = rng.pick(ds); if (!(await hasWholeDir(dev, dir))) { i--; break; } const n = model.under(dir).length; for (const p of model.under(dir)) deletedAt.set(p, { epoch, device: dev.name }); await rm(join(dev.cfg.root, dir), { recursive: true, force: true }); model.removeDir(dir); record({ device: dev.name, kind, path: dir, size: n, note: `${n} files` }); break; }
        case "serverEdit": { const xs = existing().filter((p) => api.find(p)); if (!xs.length) { i--; break; } const rel = rng.pick(xs); const b = makeContent(); await api.putFile(rel, b); model.set(rel, sha(b), b.length); editedAt.set(rel, { epoch, device: "server" }); record({ kind, path: rel, size: b.length }); break; }
        case "serverDelete": { const xs = existing().filter((p) => api.find(p)); if (!xs.length) { i--; break; } const rel = rng.pick(xs); api.deleteByPath(rel); model.remove(rel); deletedAt.set(rel, { epoch, device: "server" }); record({ kind, path: rel }); break; }
        case "serverRename": { const xs = existing().filter((p) => api.find(p)); if (!xs.length) { i--; break; } const rel = rng.pick(xs); const nn = newName(); const to = join(dirname(rel), nn).replace(/^\.\//, ""); api.renameByPath(rel, nn); model.move(rel, to); movedAt.set(rel, { epoch, device: "server", to }); movedTo.set(to, { epoch, device: "server", from: rel }); record({ kind, path: rel, to }); break; }
        case "concurrentEdit": { const live = [...devices.values()].filter((x) => !x.exited); const xs = existing(); if (live.length < 2 || !xs.length) { i--; break; } const rel = rng.pick(xs); const hashes: string[] = []; let first = true; for (const x of live) { const b = makeContent(rng.int(16, 2048)); await writeOn(x, rel, b); /* the content both devices overwrote need not survive: the first write replaces the set, the others join it */ if (first) model.set(rel, sha(b), b.length); else model.also(rel, sha(b), b.length); first = false; hashes.push(sha(b).slice(0, 8)); } editedAt.set(rel, { epoch, device: live.map((x) => x.name).join("+") }); record({ device: live.map((x) => x.name).join("+"), kind, path: rel, note: hashes.join("/") }); break; }
        case "netBlip": { const ms = rng.int(300, 3000); api.faults.offline = true; setTimeout(() => { api.faults.offline = false; }, ms); record({ kind, ms }); break; }
        case "deviceOffline": { const ms = rng.int(2000, 8000); (api.faults.offlineCookies ??= new Set()).add(dev.cfg.cookie); setTimeout(() => api.faults.offlineCookies?.delete(dev.cfg.cookie), ms); record({ device: dev.name, kind, ms }); break; }
        case "crash": { if (dev.exited) { i--; break; } await dev.kill(); const ms = rng.int(200, 3000); record({ device: dev.name, kind, ms, note: "SIGKILL, restart after ms" }); await sleep(ms); await dev.start(); break; }
        case "waitIdle": { const ms = await waitIdle(`op ${i + 1} wait`, 120_000); if (ms !== null) epoch++; record({ kind, ms: ms ?? -1, note: ms === null ? "TIMEOUT" : `epoch ${epoch}` }); break; }
      }
      await sleep(rng.chance(0.3) ? 0 : rng.int(50, 1200));
    }

    // ── Settle ──
    api.faults.offline = false; api.faults.offlineCookies?.clear();
    for (const d of devices.values()) if (d.exited) await d.start();
    settleMs = await waitIdle("settle", SETTLE_TIMEOUT_MS);
    // Two more cycles, the way the Sync now button runs them, so a held action gets its retry.
    for (let k = 0; k < 2; k++) { for (const d of devices.values()) await d.syncNow().catch(() => {}); await waitIdle(`settle+${k + 1}`, 120_000); }
    const reqBefore = Object.values(api.counters.requests).reduce((a, b) => a + b, 0);
    await sleep(Math.max(3000, POLL_MS * 3));
    const reqAfter = Object.values(api.counters.requests).reduce((a, b) => a + b, 0);
    const pollsAllowed = devices.size * (Math.ceil(Math.max(3000, POLL_MS * 3) / POLL_MS) + 2);
    if (reqAfter - reqBefore > pollsAllowed) failures.push(`runaway: ${reqAfter - reqBefore} requests in ${Math.max(3000, POLL_MS * 3)} ms while idle (polls alone would be ≤ ${pollsAllowed})`);

    // ── Check ──
    const server: Tree = Object.fromEntries(Object.entries(api.tree()).map(([p, v]) => [p, v.sha256]));
    const disks: Record<string, Tree> = {};
    for (const [n, d] of devices) disks[n] = await diskTree(d.cfg.root);
    // Audit S3b: a mass deletion that arrives FROM the server is asked about
    // now (and answered above). A device that still holds files behind the
    // deletions-held notice at the end (both directions in one cycle: the
    // cloud-side question went first and the rescan has not re-asked yet) is
    // reported under knownGaps, not as a failure.
    const knownGaps: string[] = [];
    const statuses: Record<string, any> = {};
    for (const [n, d] of devices) statuses[n] = d.exited ? null : await d.status().catch(() => null);
    for (const [n, t] of Object.entries(disks)) {
      const df = diffTrees(t, server);
      if (statuses[n]?.notices?.includes("deletions-held") && df.onlyA.length) {
        knownGaps.push(`S3b: ${n} kept ${df.onlyA.length} file(s) the server deleted (held behind the deletions-held notice, nobody asked): ${JSON.stringify(df.onlyA.slice(0, 5))}`);
        df.onlyA = [];
      }
      if (df.onlyA.length || df.onlyB.length || df.differ.length) failures.push(`convergence ${n} vs server: only on ${n} ${JSON.stringify(df.onlyA.slice(0, 10))}${df.onlyA.length > 10 ? `… (${df.onlyA.length})` : ""}; only on server ${JSON.stringify(df.onlyB.slice(0, 10))}${df.onlyB.length > 10 ? `… (${df.onlyB.length})` : ""}; differ ${JSON.stringify(df.differ.slice(0, 10))}`);
    }
    /** The paths a file at `p` had before each folder move that carried it, newest first, with the move. */
    const priorPaths = (p: string): { path: string; mv: typeof dirMoves[number] }[] => {
      const out: { path: string; mv: typeof dirMoves[number] }[] = []; let cur = p;
      for (let i = dirMoves.length - 1; i >= 0; i--) { const mv = dirMoves[i]; if (cur.startsWith(`${mv.to}/`)) { cur = `${mv.from}${cur.slice(mv.to.length)}`; out.push({ path: cur, mv }); } }
      return out;
    };
    /** Why a file the model does not expect may be alive: a same-epoch race on another device. */
    const race = (p: string): string | null => {
      const del = deletedAt.get(p); const ed = editedAt.get(p);
      if (del && ed && del.epoch === ed.epoch && del.device !== ed.device) return `${p}: deleted on ${del.device} while ${ed.device} edited it (epoch ${del.epoch}); kept`;
      const mvd = movedAt.get(p); if (mvd && ed && mvd.epoch === ed.epoch && mvd.device !== ed.device) return `${p}: moved to ${mvd.to} on ${mvd.device} while ${ed.device} edited it (epoch ${mvd.epoch}); the edit stays at the old path`;
      const landed = movedTo.get(p); if (landed && del && landed.epoch === del.epoch && landed.device !== del.device) return `${p}: deleted on ${del.device} while ${landed.device} renamed ${landed.from} to it (epoch ${landed.epoch}); the renamed file stays`;
      for (const { path: old, mv } of priorPaths(p)) {
        const d = deletedAt.get(old); if (d && d.epoch === mv.epoch && d.device !== mv.device) return `${old}: deleted on ${d.device} while ${mv.device} moved its folder to ${mv.to} (epoch ${mv.epoch}); kept at ${p}`;
        const e = editedAt.get(old); if (e && e.epoch === mv.epoch && e.device !== mv.device) return `${old}: edited on ${e.device} while ${mv.device} moved its folder to ${mv.to} (epoch ${mv.epoch}); the copy at ${p} may be the older one`;
        const m = movedAt.get(old); if (m && m.epoch === mv.epoch && m.device !== mv.device) return `${old}: moved to ${m.to} on ${m.device} while ${mv.device} moved its folder to ${mv.to} (epoch ${mv.epoch}); the folder move carried a copy to ${p}`;
      }
      for (const mv of dirMoves) if (p.startsWith(`${mv.from}/`) && ed && ed.epoch === mv.epoch && ed.device !== mv.device) return `${p}: edited on ${ed.device} while ${mv.device} moved its folder to ${mv.to} (epoch ${mv.epoch}); stays at the old path`;
      return null;
    };
    /** Why a file may hold older content than the model says: its edit raced a folder move on another device. */
    const contentRace = (p: string): string | null => {
      const ed = editedAt.get(p);
      const landed = movedTo.get(p); const fromEd = landed ? editedAt.get(landed.from) : undefined;
      if (landed && fromEd && fromEd.epoch === landed.epoch && fromEd.device !== landed.device) return `${landed.from}: edited on ${fromEd.device} while ${landed.device} moved it to ${p} (epoch ${landed.epoch}); the move carried the older copy`;
      for (const { path: old, mv } of priorPaths(p)) { const e = editedAt.get(old) ?? ed; if (e && e.epoch === mv.epoch && e.device !== mv.device) return `${old}: edited on ${e.device} while ${mv.device} moved its folder to ${mv.to} (epoch ${mv.epoch}); the move re-sent the older copy to ${p}`; }
      return null;
    };
    const explain = (paths: string[]): string[] => paths.filter((p) => { const why = race(p); if (why) { raceOutcomes.push(why); return false; } return true; });
    // The model against the server (the devices equal it if convergence passed).
    const serverHashes = new Set(Object.values(server));
    const trashHashes = new Set<string>();
    for (const d of devices.values()) for (const h of Object.values(await diskTree(join(d.cfg.dataDir, "trash")))) trashHashes.add(h);
    const missing: string[] = []; const wrong: string[] = []; const lostContent: string[] = [];
    for (const [p, set] of model.files) {
      const h = server[p];
      if (h === undefined) { missing.push(p); continue; }
      if (!set.has(h)) {
        const why = contentRace(p);
        if (why) raceOutcomes.push(why); else wrong.push(`${p} (has ${h.slice(0, 8)}, expected ${[...set].map((x) => x.slice(0, 8)).join("|")})`);
        // The newer bytes must still exist somewhere, or they are lost.
        for (const x of set) if (!serverHashes.has(x) && !trashHashes.has(x) && !api.trashHashes.has(x)) lostContent.push(`${p}: ${x.slice(0, 8)} (${model.contents.get(x)} B)`);
      }
      // Every other candidate must survive somewhere: a conflict copy, a trash, or the server's version history.
      for (const x of set) if (x !== h && !serverHashes.has(x) && !trashHashes.has(x) && !api.trashHashes.has(x)) lostContent.push(`${p}: ${x.slice(0, 8)} (${model.contents.get(x)} B)`);
    }
    if (missing.length) failures.push(`missing on server (model says present): ${JSON.stringify(missing.slice(0, 20))}${missing.length > 20 ? `… (${missing.length})` : ""}`);
    if (wrong.length) failures.push(`wrong content: ${JSON.stringify(wrong.slice(0, 20))}`);
    if (lostContent.length) failures.push(`LOST content (not at its path, not a conflict copy, not in any trash or server version): ${JSON.stringify(lostContent.slice(0, 20))}`);
    const resurrected = explain(Object.keys(server).filter((p) => model.gone.has(p)));
    if (resurrected.length) failures.push(`RESURRECTED (deleted or moved away, yet back): ${JSON.stringify(resurrected.slice(0, 20))}${resurrected.length > 20 ? `… (${resurrected.length})` : ""}`);
    const unexpected = explain(Object.keys(server).filter((p) => !model.files.has(p) && !model.gone.has(p) && !CONFLICT_COPY.test(p)));
    if (unexpected.length) failures.push(`unexpected files on server: ${JSON.stringify(unexpected.slice(0, 20))}`);
    const copies = Object.keys(server).filter((p) => CONFLICT_COPY.test(p));
    for (const p of copies) { const base = p.replace(/ \(conflict copy [^)]*\)(#\d+)?/, ""); if (!model.files.has(base) && !model.gone.has(base)) failures.push(`conflict copy of a file the model never had: ${p}`); }
    // Engine state.
    for (const [n, d] of devices) {
      if (d.exited) { failures.push(`${n}: worker exited`); continue; }
      const s = await d.status().catch(() => null);
      if (s?.errors?.length) failures.push(`${n}: sync errors left: ${JSON.stringify(s.errors)}`);
      if (s?.opsPending) failures.push(`${n}: ${s.opsPending} ops still pending`);
      if (s?.conflicts) failures.push(`${n}: ${s.conflicts} conflicts waiting for the user (keep-both should have settled them)`);
      if (s?.notices?.includes("deletions-held") && !knownGaps.some((g) => g.startsWith(`S3b: ${n} `))) knownGaps.push(`S3b: ${n} holds deletions behind a notice, nobody asked`);
      if (s?.pendingDeletion) failures.push(`${n}: a deletion question is open (the harness answers none)`);
    }
    counts.knownGaps = knownGaps.length; raceOutcomes.push(...knownGaps);
    counts.conflictCopies = copies.length; counts.serverFiles = Object.keys(server).length; counts.modelFiles = model.files.size; counts.raceOutcomes = raceOutcomes.length; counts.deletionQuestions = questions.length;
  } catch (err: any) {
    failures.push(`harness: ${err?.stack ?? err}`);
  } finally {
    for (const d of devices.values()) await d.stop().catch(() => {});
    await api.stop().catch(() => {});
  }
  const result: RunResult = { seed, ops: OPS, devices: DEVICES, ok: failures.length === 0, failures, races: raceOutcomes, settleMs, counts, server: api.snapshotCounters(), outDir };
  await writeFile(join(outDir, "ops.json"), JSON.stringify({ seed, ops: OPS, devices: names, poll: POLL_MS, skew: SKEW, list: ops }, null, 2));
  await writeFile(join(outDir, "result.json"), JSON.stringify({ ...result, gone: [...model.gone], model: Object.fromEntries([...model.files].map(([p, s]) => [p, [...s]])) }, null, 2));
  for (const [n, d] of devices) await writeFile(join(outDir, `engine-${n}.log`), d.logs.join("\n"));
  await writeFile(join(outDir, "server.log"), api.log.join("\n"));
  return result;
}

// ── Main ──────────────────────────────────────────────────────────────
const results: RunResult[] = [];
for (const seed of SEEDS) {
  log(`━━━ seed ${seed} (${OPS} ops, ${DEVICES} devices) ━━━`);
  const r = await runSeed(seed);
  results.push(r);
  log(r.ok ? `seed ${seed}: OK (settled in ${r.settleMs} ms; ${JSON.stringify(r.counts)})` : `seed ${seed}: FAILED\n  - ${r.failures.join("\n  - ")}`);
  if (r.races.length) log(`  races (not failures): ${r.races.join("; ")}`);
  log(`  saved ${r.outDir}`);
}
await mkdir(OUT, { recursive: true });
await writeFile(join(OUT, "last-run.json"), JSON.stringify({ at: new Date().toISOString(), ops: OPS, devices: DEVICES, poll: POLL_MS, skew: SKEW, results }, null, 2));
const bad = results.filter((r) => !r.ok);
log(`${results.length - bad.length}/${results.length} seeds passed${bad.length ? `; failed: ${bad.map((r) => r.seed).join(", ")}` : ""}`);
process.exit(bad.length ? 1 : 0);
