import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { LazySyncEngine } from "./lazy-sync-engine.ts";
import { computeBudget } from "./resource-budget.ts";

/** A stand-in engine that records what reached it. */
function fakeEngine() {
  const calls: string[] = [];
  const e = new EventEmitter() as EventEmitter & Record<string, unknown>;
  let running = false;
  Object.assign(e, {
    calls,
    start: async () => { calls.push("start"); running = true; },
    stop: async () => { calls.push("stop"); running = false; },
    isRunning: () => running,
    getStatus: () => ({ pairs: [{ pairId: "p1" }], globalPaused: false, activeTransfers: [], unresolvedConflictCount: 0, conflictCountByPair: {}, recentLogs: [], fileErrorCount: 0 }),
    setAppVisible: (v: boolean) => calls.push(`visible:${v}`),
    setResourceBudget: (b: { pressure: string }) => calls.push(`budget:${b.pressure}`),
    getConfig: async () => ({ pairs: [] }),
    syncNow: (id: string) => calls.push(`syncNow:${id}`),
  });
  return e as unknown as EventEmitter & { calls: string[] };
}

test("constructing the handle and handing it state loads nothing", async () => {
  let loads = 0;
  const lazy = new LazySyncEngine(async () => { loads++; return fakeEngine() as never; });
  lazy.setAppVisible(false);
  lazy.setResourceBudget(computeBudget({ totalMemBytes: 16 * 1024 ** 3, cpuCount: 8 }, "elevated"));
  lazy.on("status-changed", () => {});
  lazy.notifyNetworkOnline();
  await lazy.stop();
  assert.equal(loads, 0);
  assert.equal(lazy.loaded, false);
  assert.equal(lazy.isRunning(), false);
});

test("the first real call loads once, replays kept state, then runs", async () => {
  let loads = 0;
  const engine = fakeEngine();
  const lazy = new LazySyncEngine(async () => { loads++; return engine as never; });
  lazy.setAppVisible(false);
  lazy.setResourceBudget(computeBudget({ totalMemBytes: 16 * 1024 ** 3, cpuCount: 8 }, "critical"));
  const started = lazy.start();
  assert.equal(lazy.isRunning(), true, "intent shows before the engine exists");
  await Promise.all([started, lazy.getConfig()]);
  assert.equal(loads, 1);
  assert.deepEqual(engine.calls, ["budget:critical", "visible:false", "start"]);
  assert.equal(lazy.isRunning(), true);
});

test("an early status request answers empty, then the real status arrives as an event", async () => {
  const engine = fakeEngine();
  const lazy = new LazySyncEngine(async () => engine as never);
  const seen: unknown[] = [];
  lazy.on("status-changed", (s) => seen.push(s));
  assert.deepEqual(lazy.getStatus().pairs, []);
  await lazy.load();
  assert.equal((seen[0] as { pairs: unknown[] }).pairs.length, 1);
  assert.equal(lazy.getStatus().pairs.length, 1);
  engine.emit("status-changed", { pairs: [] });
  assert.equal(seen.length, 2, "engine events are forwarded");
});

test("budgets after load go straight to the engine", async () => {
  const engine = fakeEngine();
  const lazy = new LazySyncEngine(async () => engine as never);
  await lazy.load();
  lazy.setResourceBudget(computeBudget({ totalMemBytes: 16 * 1024 ** 3, cpuCount: 8 }, "normal"));
  assert.ok(engine.calls.includes("budget:normal"));
});

test("a failed load rejects callers, reports an error, and can be retried", async () => {
  let attempt = 0;
  const lazy = new LazySyncEngine(async () => {
    attempt++;
    if (attempt === 1) throw new Error("boom");
    return fakeEngine() as never;
  });
  const errors: unknown[] = [];
  lazy.on("error", (e) => errors.push(e));
  const orig = console.error;
  console.error = () => {};
  try {
    await assert.rejects(lazy.getConfig(), /boom/);
  } finally {
    console.error = orig;
  }
  assert.equal(errors.length, 1);
  await lazy.getConfig();
  assert.equal(attempt, 2);
});

test("getStatus never loads the engine", async () => {
  let loads = 0;
  const lazy = new LazySyncEngine(async () => { loads++; return fakeEngine() as never; });
  for (let i = 0; i < 5; i++) assert.deepEqual(lazy.getStatus().pairs, []);
  await new Promise((r) => setImmediate(r));
  assert.equal(loads, 0, "the monitor and the tray poll status; that must not load the engine");
});

test("start() signed out loads nothing and reports not running", async () => {
  let loads = 0;
  const lazy = new LazySyncEngine(async () => { loads++; return fakeEngine() as never; }, async () => "no-session");
  await lazy.start();
  assert.equal(loads, 0);
  assert.equal(lazy.isRunning(), false, "so the login cookie starts it again");
});

test("start() with no folders loads nothing; the first real call loads and starts first", async () => {
  let loads = 0;
  const engine = fakeEngine();
  Object.assign(engine, { addPair: async () => { engine.calls.push("addPair"); } });
  const lazy = new LazySyncEngine(async () => { loads++; return engine as never; }, async () => "no-pairs");
  await lazy.start();
  assert.equal(loads, 0);
  assert.equal(lazy.isRunning(), true);
  await lazy.addPair({} as never);
  assert.equal(loads, 1);
  assert.deepEqual(engine.calls, ["start", "addPair"]);
});

test("tray pause, resume and sync-now with no folders load nothing", async () => {
  let loads = 0;
  const lazy = new LazySyncEngine(async () => { loads++; return fakeEngine() as never; }, async () => "no-pairs");
  await lazy.start();
  await lazy.pauseAll();
  await lazy.resumeAll();
  await lazy.pauseAllFor(1000);
  lazy.syncNow("p1");
  await lazy.pauseAllTransient();
  await new Promise((r) => setImmediate(r));
  assert.equal(loads, 0);
});

test("a transient pause asked for before the engine exists is replayed after it starts", async () => {
  const engine = fakeEngine();
  Object.assign(engine, { pauseAllTransient: async () => { engine.calls.push("pauseTransient"); } });
  const lazy = new LazySyncEngine(async () => engine as never);
  await lazy.pauseAllTransient();
  await lazy.start();
  assert.deepEqual(engine.calls, ["start", "pauseTransient"]);
});

test("getConfig answers from disk while the engine is not loaded", async () => {
  let loads = 0;
  const disk = { pairs: [{ id: "p1" }] };
  const lazy = new LazySyncEngine(async () => { loads++; return fakeEngine() as never; }, async () => null, async () => disk as never);
  assert.equal(await lazy.getConfig(), disk);
  assert.equal(loads, 0, "a Settings visit does not load the engine");
});

test("listConflicts answers an empty page with no folders, without loading", async () => {
  let loads = 0;
  const lazy = new LazySyncEngine(async () => { loads++; return fakeEngine() as never; }, async () => null, async () => ({ pairs: [] }) as never);
  assert.deepEqual(await lazy.listConflicts({ offset: 0, limit: 50 } as never), { conflicts: [], total: 0 });
  assert.equal(loads, 0);
});

test("with folders, or once loaded, config and conflicts come from the engine", async () => {
  const engine = fakeEngine();
  Object.assign(engine, {
    getConfig: async () => ({ pairs: [], fromEngine: true }),
    listConflicts: async () => ({ conflicts: [{ id: "c1" }], total: 1 }),
  });
  let loads = 0;
  const lazy = new LazySyncEngine(async () => { loads++; return engine as never; }, async () => null, async () => ({ pairs: [{ id: "p1" }] }) as never);
  assert.equal((await lazy.listConflicts({ offset: 0, limit: 50 } as never)).total, 1, "folders on disk: the engine is asked");
  assert.equal(loads, 1);
  assert.equal(((await lazy.getConfig()) as unknown as { fromEngine: boolean }).fromEngine, true, "loaded: the engine answers");
});

test("an unreadable config falls back to the engine", async () => {
  const lazy = new LazySyncEngine(async () => fakeEngine() as never, async () => null, async () => { throw new Error("EACCES"); });
  assert.deepEqual(await lazy.getConfig(), { pairs: [] });
  assert.equal(lazy.loaded, true);
});
