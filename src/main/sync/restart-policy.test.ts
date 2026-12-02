import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RestartPolicy,
  CRASH_WINDOW_MS,
  MAX_CRASHES_IN_WINDOW,
  HEALTHY_AFTER_MS,
  OomLadder,
  OOM_RESTART_DELAYS_MS,
  OOM_DECAY_AFTER_MS,
  OOM_STDERR_WINDOW_MS,
  isOutOfMemoryExit,
  stderrLineSaysOutOfMemory,
  OomStderrWatch,
  EngineSupervisor,
  answerWhileRestarting,
  RESTARTING_MESSAGE,
  AutoRetryGate,
  AUTO_RETRY_CALM_MS,
  AUTO_RETRY_REARM_AFTER_MS,
  ManualRetryGate,
  MANUAL_RETRY_COOLDOWN_MS,
  GONE_MATCH_MS,
} from "./restart-policy.ts";

test("the first crash restarts immediately", () => {
  const p = new RestartPolicy();
  const d = p.recordCrash(1000);
  assert.equal(d.action, "restart");
  assert.equal(d.delayMs, 0);
  assert.equal(d.recentCrashes, 1);
});

test("backoff grows with each crash inside the window", () => {
  const p = new RestartPolicy();
  assert.equal(p.recordCrash(1000).delayMs, 0);
  assert.equal(p.recordCrash(2000).delayMs, 1000);
});

test("the third crash inside the window parks the engine", () => {
  const p = new RestartPolicy();
  p.recordCrash(1000);
  p.recordCrash(2000);
  const third = p.recordCrash(3000);
  assert.equal(third.action, "park");
  assert.equal(third.recentCrashes, MAX_CRASHES_IN_WINDOW);
  assert.equal(p.parked, true);
});

test("crashes that age out of the window do not count", () => {
  const p = new RestartPolicy();
  p.recordCrash(1000);
  p.recordCrash(2000);
  const later = p.recordCrash(2000 + CRASH_WINDOW_MS + 1);
  assert.equal(later.action, "restart", "two old crashes must not park a healthy engine");
  assert.equal(later.recentCrashes, 1);
  assert.equal(later.delayMs, 0);
});

test("a crash exactly at the window edge is still outside it", () => {
  const p = new RestartPolicy();
  p.recordCrash(1000);
  const edge = p.recordCrash(1000 + CRASH_WINDOW_MS);
  assert.equal(edge.recentCrashes, 1, "the boundary must not double-count");
});

test("a healthy run resets the ladder", () => {
  const p = new RestartPolicy();
  p.recordCrash(1000);
  p.recordCrash(2000);
  p.recordHealthy(3000);
  const next = p.recordCrash(4000);
  assert.equal(next.delayMs, 0);
  assert.equal(next.recentCrashes, 1);
});

test("a parked policy stays parked until reset", () => {
  const p = new RestartPolicy();
  p.recordCrash(1000);
  p.recordCrash(2000);
  p.recordCrash(3000);
  assert.equal(p.parked, true);
  assert.equal(p.recordCrash(4000).action, "park", "a parked engine must not keep forking");
  p.reset();
  assert.equal(p.parked, false);
  assert.equal(p.recordCrash(5000).action, "restart");
});

test("recordHealthy un-parks nothing on its own - only an explicit reset does", () => {
  const p = new RestartPolicy();
  p.recordCrash(1000);
  p.recordCrash(2000);
  p.recordCrash(3000);
  p.recordHealthy(4000);
  assert.equal(p.parked, true, "a parked engine never ran long enough to be healthy");
});

test("the delay ladder never exceeds its last rung", () => {
  const p = new RestartPolicy();
  // Two crashes, reset, repeated: the second crash always gets the same delay.
  for (let i = 0; i < 3; i++) {
    p.reset();
    p.recordCrash(1000);
    assert.equal(p.recordCrash(2000).delayMs, 1000);
  }
});

// ── Out of memory ───────────────────────────────────────────────────

test("out of memory: at once, then 5 minutes, then 30, then parked", () => {
  const l = new OomLadder();
  assert.deepEqual(l.recordOom(), { action: "restart-pinned", delayMs: 0, ooms: 1 });
  assert.deepEqual(l.recordOom(), { action: "restart-pinned", delayMs: 5 * 60_000, ooms: 2 });
  assert.deepEqual(l.recordOom(), { action: "restart-pinned", delayMs: 30 * 60_000, ooms: 3 });
  assert.deepEqual(l.recordOom(), { action: "park", delayMs: 0, ooms: 4 });
  assert.equal(l.parked, true);
  assert.equal(l.recordOom().action, "park", "parked stays parked");
  assert.deepEqual(OOM_RESTART_DELAYS_MS, [0, 300_000, 1_800_000]);
});

test("out of memory is told apart from an ordinary crash", () => {
  assert.equal(isOutOfMemoryExit({ reason: "oom", exitCode: 0 }), true);
  assert.equal(isOutOfMemoryExit({ reason: "crashed", exitCode: 0xe0000008 }), true, "Windows, unsigned");
  assert.equal(isOutOfMemoryExit({ reason: "crashed", exitCode: -536870904 }), true, "Windows, signed");
  assert.equal(isOutOfMemoryExit({ reason: "crashed", exitCode: 11 }), false);
  assert.equal(isOutOfMemoryExit({ reason: "crashed", exitCode: 5, stderrSawOom: true }), true);
  assert.equal(isOutOfMemoryExit({ reason: "clean-exit", exitCode: 0 }), false);
  assert.equal(isOutOfMemoryExit({}), false);
  assert.equal(stderrLineSaysOutOfMemory("FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory"), true);
  assert.equal(stderrLineSaysOutOfMemory("[sync] uploaded 3 files"), false);
});

test("Linux: a killed engine is a crash, not out of memory", () => {
  // Chromium maps SIGKILL (the OOM killer's signal) to `killed` outside ChromeOS.
  assert.equal(isOutOfMemoryExit({ reason: "killed", exitCode: 9 }), false);
});

// ── Out-of-memory decay ─────────────────────────────────────────────

test("out of memory: uptime forgives one exit per six hours, never all at once", () => {
  const l = new OomLadder();
  l.recordOom();
  l.recordOom();
  l.recordHealthyPeriod();
  assert.equal(l.ooms, 1, "one healthy period takes one off");
  assert.deepEqual(l.recordOom(), { action: "restart-pinned", delayMs: 5 * 60_000, ooms: 2 });
  assert.equal(OOM_DECAY_AFTER_MS, 6 * 60 * 60_000);
});

test("out of memory: a leak that dies every 31 minutes parks", () => {
  // The old rule cleared the count after 30 minutes of uptime, so this
  // engine restarted forever. Under six hours per death, nothing decays.
  const s = new EngineSupervisor();
  let t = 0;
  let last;
  for (let i = 0; i < 4; i++) {
    const { gen } = s.fork();
    t += 31 * 60_000;
    s.stderrData(gen, "OOM error in V8: Reached heap limit Allocation failed - JavaScript heap out of memory\n", t);
    s.childGone({ reason: "crashed", exitCode: 5 }, t);
    s.healthyMinute(gen, t);
    s.childExit(gen, t);
    last = s.decide(t);
  }
  assert.equal(last!.action, "park");
  assert.equal(last!.oom, true);
});

test("out of memory: a parked ladder does not decay", () => {
  const l = new OomLadder();
  for (let i = 0; i < 4; i++) l.recordOom();
  for (let i = 0; i < 10; i++) l.recordHealthyPeriod();
  assert.equal(l.parked, true);
  l.reset();
  assert.equal(l.parked, false);
  assert.equal(l.ooms, 0);
});

// ── stderr ──────────────────────────────────────────────────────────

test("stderr: V8's own lines count only at the start of a line", () => {
  assert.equal(stderrLineSaysOutOfMemory("OOM error in V8: Reached heap limit Allocation failed - JavaScript heap out of memory"), true);
  assert.equal(stderrLineSaysOutOfMemory("<--- Last few GCs --->"), true);
  assert.equal(stderrLineSaysOutOfMemory("FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed"), true);
  assert.equal(stderrLineSaysOutOfMemory("FATAL ERROR: v8::ToLocalChecked Empty MaybeLocal"), false, "not every fatal error is memory");
  assert.equal(stderrLineSaysOutOfMemory("[sync] upload failed: /Users/me/JavaScript heap out of memory.html"), false);
  assert.equal(stderrLineSaysOutOfMemory("  OOM error in V8: indented is not V8's line"), false);
});

test("stderr: a file named like the error does not mark the engine out of memory", () => {
  const w = new OomStderrWatch();
  w.push("[sync] upload failed: JavaScript heap out of memory.html\n", 1000);
  w.push("[sync] Reached heap limit Allocation failed.txt\n", 1001);
  assert.equal(w.sawOomBefore(1002), false);
});

test("stderr: a V8 line split across chunks still counts", () => {
  const w = new OomStderrWatch();
  w.push("[sync] working\nOOM err", 1000);
  w.push("or in V8: Reached heap limit\n", 1001);
  assert.equal(w.sawOomBefore(1002), true);
  const tail = new OomStderrWatch();
  tail.push("ok\nOOM error in V8: Reached heap limit", 2000); // no newline before death
  assert.equal(tail.sawOomBefore(2001), true);
  const mid = new OomStderrWatch();
  mid.push("[sync] a file called ", 3000);
  mid.push("OOM error in V8: x.html\n", 3001);
  assert.equal(mid.sawOomBefore(3002), false, "a continuation is not a line start");
});

test("stderr: a V8 line older than five seconds before the exit is dropped", () => {
  const w = new OomStderrWatch();
  w.push("OOM error in V8: Reached heap limit\n", 1000);
  assert.equal(w.sawOomBefore(1000 + OOM_STDERR_WINDOW_MS + 1), false);
  assert.equal(w.sawOomBefore(1001), false, "and stays cleared");
});

test("supervisor: the 11-27 macOS OOM (crashed, exit 5, V8 line) restarts pinned", () => {
  const s = new EngineSupervisor();
  const { gen, pinned } = s.fork();
  assert.equal(pinned, false);
  s.stderrData(gen, "OOM error in V8: Reached heap limit Allocation failed - JavaScript heap out of memory\n", 1000);
  assert.equal(s.childExit(gen, 1001), "settle");
  assert.equal(s.childGone({ reason: "crashed", exitCode: 5 }, 1002), true);
  const d = s.decide(1200);
  assert.deepEqual(d, { action: "restart", delayMs: 0, oom: true, count: 1 });
  assert.equal(s.fork().pinned, true);
});

test("supervisor: a crash with a scary file name in stderr is an ordinary crash", () => {
  const s = new EngineSupervisor();
  const { gen } = s.fork();
  s.stderrData(gen, "[sync] skipped JavaScript heap out of memory.html\n", 1000);
  s.childGone({ reason: "crashed", exitCode: 11 }, 1001);
  s.childExit(gen, 1002);
  assert.equal(s.decide(1200).oom, false);
});

// ── Pinning ─────────────────────────────────────────────────────────

test("supervisor: every fork stays pinned while an OOM is on the count", () => {
  const s = new EngineSupervisor();
  let { gen } = s.fork();
  s.childGone({ reason: "oom", exitCode: 0 }, 10);
  s.childExit(gen, 10);
  s.decide(10);
  // A stop and start (sign-out and in) after the OOM.
  ({ gen } = s.fork());
  s.markStopping();
  assert.equal(s.childExit(gen, 20), "stopped");
  const afterStop = s.fork();
  assert.equal(afterStop.pinned, true, "stop/start keeps the pin");
  // A non-OOM crash after the OOM.
  s.childGone({ reason: "crashed", exitCode: 11 }, 30);
  s.childExit(afterStop.gen, 30);
  assert.equal(s.decide(30).oom, false);
  assert.equal(s.fork().pinned, true, "an ordinary crash after an OOM keeps the pin");
  // Decay to zero lifts it for the next fork.
  s.healthyPeriod(s.generation);
  assert.equal(s.fork().pinned, false);
});

// ── Generations ─────────────────────────────────────────────────────

test("supervisor: a stopped engine's late exit and gone do not touch its replacement", () => {
  const s = new EngineSupervisor();
  const old = s.fork();
  s.markStopping();
  const next = s.fork(); // started again before the old process exited
  // The old process reports gone (as an OOM, even) before its exit.
  assert.equal(s.childGone({ reason: "oom", exitCode: 0 }, 100), false);
  assert.equal(s.childExit(old.gen, 101), "stopped");
  s.stderrData(old.gen, "OOM error in V8: Reached heap limit\n", 102);
  // The new one now crashes plainly: not out of memory.
  s.childExit(next.gen, 200);
  assert.equal(s.decide(400).oom, false);
});

test("supervisor: an older process's late exit is stale, and its gone is matched to it", () => {
  const s = new EngineSupervisor();
  const first = s.fork();
  const second = s.fork();
  assert.equal(s.childExit(first.gen, 100), "stale");
  assert.equal(s.childGone({ reason: "oom", exitCode: 0 }, 101), false, "taken by the older process");
  s.childExit(second.gen, 200);
  assert.equal(s.decide(400).oom, false);
});

test("supervisor: healthy timers of an older process do nothing", () => {
  const s = new EngineSupervisor();
  const first = s.fork();
  s.childGone({ reason: "oom", exitCode: 0 }, 1);
  s.childExit(first.gen, 1);
  s.decide(1);
  s.fork();
  s.healthyPeriod(first.gen);
  assert.equal(s.oom.ooms, 1);
});

test("supervisor: retry resets both ladders", () => {
  const s = new EngineSupervisor();
  for (let i = 0; i < 4; i++) {
    const { gen } = s.fork();
    s.childGone({ reason: "oom", exitCode: 0 }, i);
    s.childExit(gen, i);
    s.decide(i);
  }
  assert.equal(s.oom.parked, true);
  s.retry("manual");
  assert.equal(s.oom.parked, false);
  assert.equal(s.oom.ooms, 0);
  assert.equal(s.crashes.parked, false);
  assert.equal(s.fork().pinned, true, "the first fork after an out-of-memory park stays pinned");
  assert.equal(s.fork().pinned, false, "the one after it does not");
});

test("supervisor: a manual retry after a crash park does not pin", () => {
  const s = new EngineSupervisor();
  for (let i = 0; i < 3; i++) {
    const { gen } = s.fork();
    s.childGone({ reason: "crashed", exitCode: 11 }, i);
    s.childExit(gen, i, 11);
    s.decide(i);
  }
  assert.equal(s.crashes.parked, true);
  s.retry("manual");
  assert.equal(s.fork().pinned, false);
});

/** Run the current engine into out-of-memory exits until it parks; returns how many it took. */
function oomUntilParked(s: InstanceType<typeof EngineSupervisor>, at: number): number {
  for (let i = 1; i <= 10; i++) {
    const { gen, pinned } = s.fork();
    assert.equal(pinned, s.oom.ooms > 0 || i > 1, "every respawn after an exit is pinned");
    s.childGone({ reason: "oom", exitCode: 0 }, at + i);
    s.childExit(gen, at + i, 5);
    if (s.decide(at + i).action === "park") return i;
  }
  throw new Error("never parked");
}

test("supervisor: an automatic retry keeps the out-of-memory history and stays pinned", () => {
  const s = new EngineSupervisor();
  assert.equal(oomUntilParked(s, 0), 4);
  s.retry("auto");
  assert.equal(s.oom.parked, false);
  assert.ok(s.oom.ooms >= 1, "history kept");
  const first = s.fork();
  assert.equal(first.pinned, true, "the retried engine is forked pinned");
  s.childGone({ reason: "oom", exitCode: 0 }, 100);
  s.childExit(first.gen, 100, 5);
  assert.equal(s.decide(100).action, "park", "one more out-of-memory exit parks it again");
});

test("auto retry cycle: park, wake retry, out of memory again, park, wake: no retry until six healthy hours", () => {
  const s = new EngineSupervisor();
  const g = new AutoRetryGate();
  oomUntilParked(s, 0);
  g.parked(10);
  // Wake: the one automatic retry.
  assert.equal(g.takeResume(), true);
  g.unparked();
  s.retry("auto");
  // The retried engine runs a healthy minute and more, then runs out of memory again.
  s.healthyMinute(s.generation, 20 + 60_000);
  g.uptime(60 * 60_000);
  oomUntilParked(s, 100_000);
  g.parked(200_000);
  assert.equal(g.takeResume(), false, "the next wake does not retry");
  g.uptime(AUTO_RETRY_REARM_AFTER_MS - 1);
  assert.equal(g.takeResume(), false, "nor after less than six hours of uptime");
  // Six hours of continuous uptime (or a manual retry) re-arms it.
  g.uptime(AUTO_RETRY_REARM_AFTER_MS);
  assert.equal(g.takeResume(), true);
});

test("auto retry: a manual retry re-arms the automatic ones", () => {
  const g = new AutoRetryGate();
  g.parked(0);
  assert.equal(g.takeResume(), true);
  g.unparked();
  g.parked(10);
  assert.equal(g.takeResume(), false);
  g.rearm();
  assert.equal(g.takeResume(), true);
});

// ── Manual retry ────────────────────────────────────────────────────

test("try again: only when parked or a restart is pending, at most every 10 s", () => {
  const m = new ManualRetryGate();
  assert.equal(m.take({ parked: false, restartPending: false }, 0), "not-needed");
  assert.equal(m.take({ parked: true, restartPending: false }, 0), "retry");
  assert.equal(m.take({ parked: true, restartPending: false }, MANUAL_RETRY_COOLDOWN_MS - 1), "cooldown");
  assert.equal(m.take({ parked: false, restartPending: true }, MANUAL_RETRY_COOLDOWN_MS), "retry");
  assert.equal(m.take({ parked: false, restartPending: false }, MANUAL_RETRY_COOLDOWN_MS * 5), "not-needed");
});

// ── Ready timeout ───────────────────────────────────────────────────

test("supervisor: an engine that never reports ready is timed out, killed and goes through the crash ladder", () => {
  const s = new EngineSupervisor();
  for (let i = 1; i <= 3; i++) {
    const { gen } = s.fork();
    assert.equal(s.readyTimedOut(gen), true, "no ready yet");
    // The kill: Electron reports it as killed, not out of memory.
    s.childGone({ reason: "killed", exitCode: 15 }, i * 1000);
    assert.equal(s.childExit(gen, i * 1000, 15), "settle");
    const d = s.decide(i * 1000 + 200);
    assert.equal(d.oom, false);
    assert.equal(d.action, i < 3 ? "restart" : "park");
  }
});

test("supervisor: a ready engine, or an older one, is never timed out", () => {
  const s = new EngineSupervisor();
  const first = s.fork();
  s.ready(first.gen);
  assert.equal(s.readyTimedOut(first.gen), false);
  const second = s.fork();
  assert.equal(s.readyTimedOut(first.gen), false, "an older process");
  assert.equal(s.readyTimedOut(second.gen), true);
});

// ── Matching child-process-gone ─────────────────────────────────────

test("supervisor: a clean exit owes no gone, so it cannot absorb the next engine's out-of-memory gone", () => {
  const s = new EngineSupervisor();
  const first = s.fork();
  const second = s.fork();
  // The older process exits cleanly: Chromium sends no gone for that.
  assert.equal(s.childExit(first.gen, 100, 0), "stale");
  // The current one runs out of memory within five seconds.
  assert.equal(s.childGone({ reason: "oom", exitCode: 0 }, 1000), true, "matched to the current process");
  s.childExit(second.gen, 1001, 5);
  assert.equal(s.decide(1200).oom, true);
});

test("supervisor: an owed gone expires after a few seconds", () => {
  const s = new EngineSupervisor();
  const first = s.fork();
  const second = s.fork();
  assert.equal(s.childExit(first.gen, 100, 11), "stale");
  assert.equal(s.childGone({ reason: "oom", exitCode: 0 }, 100 + GONE_MATCH_MS + 1), true, "the stale entry has expired");
  s.childExit(second.gen, 100 + GONE_MATCH_MS + 2, 5);
  assert.equal(s.decide(100 + GONE_MATCH_MS + 200).oom, true);
});

// ── While a restart is pending ──────────────────────────────────────

test("while restarting: config and conflicts answer from the snapshot, the rest is refused", () => {
  const snap = { pairs: [] };
  assert.deepEqual(answerWhileRestarting("getConfig", snap), { kind: "value", value: snap });
  assert.deepEqual(answerWhileRestarting("getConfig", null), { kind: "reject", message: RESTARTING_MESSAGE });
  assert.deepEqual(answerWhileRestarting("listConflicts", snap), { kind: "value", value: { conflicts: [], total: 0 } });
  assert.deepEqual(answerWhileRestarting("addPair", snap), { kind: "reject", message: RESTARTING_MESSAGE });
  assert.deepEqual(answerWhileRestarting("syncNow", snap), { kind: "reject", message: RESTARTING_MESSAGE });
});

// ── Automatic retries ───────────────────────────────────────────────

test("auto retry: once on wake, only while parked", () => {
  const g = new AutoRetryGate();
  assert.equal(g.takeResume(), false, "not parked");
  g.parked(0);
  assert.equal(g.takeResume(), true);
  g.unparked();
  g.parked(10);
  assert.equal(g.takeResume(), false, "once until the engine proves itself");
  g.rearm();
  assert.equal(g.takeResume(), true);
});

test("auto retry: six hours of normal pressure while parked, once", () => {
  const g = new AutoRetryGate();
  g.pressure("normal", 0);
  g.parked(1000);
  assert.equal(g.calmDueAt(), 1000 + AUTO_RETRY_CALM_MS, "counted from the park");
  assert.equal(g.takeCalm(1000 + AUTO_RETRY_CALM_MS - 1), false);
  g.pressure("elevated", 5000);
  assert.equal(g.calmDueAt(), null, "pressure resets the clock");
  g.pressure("normal", 9000);
  assert.equal(g.calmDueAt(), 9000 + AUTO_RETRY_CALM_MS);
  assert.equal(g.takeCalm(9000 + AUTO_RETRY_CALM_MS), true);
  assert.equal(g.takeCalm(9000 + AUTO_RETRY_CALM_MS * 2), false, "once");
});
