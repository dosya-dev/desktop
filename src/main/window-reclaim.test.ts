import { test } from "node:test";
import assert from "node:assert/strict";

import { createWindowReclaimer } from "./window-reclaim.ts";

/**
 * Run with `npm run test:unit` - Node's own test runner, no Electron. The
 * reclaimer is the decision logic behind destroy-on-hide: WHEN a hidden
 * window's renderer should be torn down to give its memory back. It takes the
 * clock and the window probes as injected functions so the timing can be
 * driven synchronously here; src/main/index.ts wires the real setTimeout and
 * BrowserWindow.
 */

/** Manual clock: timers fire only when the test says so. */
function fakeClock() {
  let nextId = 1;
  const pending = new Map<number, { fn: () => void; ms: number }>();
  return {
    schedule: (fn: () => void, ms: number): number => {
      const id = nextId++;
      pending.set(id, { fn, ms });
      return id;
    },
    cancel: (id: number): void => {
      pending.delete(id);
    },
    /** Fire every pending timer, as if its delay elapsed. */
    fire(): void {
      const entries = [...pending.values()];
      pending.clear();
      for (const { fn } of entries) fn();
    },
    pendingCount: () => pending.size,
    pendingDelays: () => [...pending.values()].map((p) => p.ms),
  };
}

function makeReclaimer(overrides: Partial<Parameters<typeof createWindowReclaimer>[0]> = {}) {
  const clock = fakeClock();
  let destroyed = 0;
  const reclaimer = createWindowReclaimer({
    delayMs: 5_000,
    isQuitting: () => false,
    isHidden: () => true,
    destroy: () => {
      destroyed++;
    },
    schedule: clock.schedule,
    cancel: clock.cancel,
    ...overrides,
  });
  return { clock, reclaimer, destroyedCount: () => destroyed };
}

test("destroys the window once the delay elapses while it is still hidden", () => {
  const { clock, reclaimer, destroyedCount } = makeReclaimer();

  reclaimer.onHide();
  assert.equal(destroyedCount(), 0, "must not destroy before the delay");
  assert.deepEqual(clock.pendingDelays(), [5_000], "timer must use the configured delay");

  clock.fire();
  assert.equal(destroyedCount(), 1);
});

test("a show before the delay cancels the destroy", () => {
  const { clock, reclaimer, destroyedCount } = makeReclaimer();

  reclaimer.onHide();
  reclaimer.onShow();
  clock.fire();

  assert.equal(destroyedCount(), 0);
  assert.equal(clock.pendingCount(), 0, "no timer may be left behind");
});

test("hide-show-hide destroys only after the LAST hide's delay", () => {
  const { clock, reclaimer, destroyedCount } = makeReclaimer();

  reclaimer.onHide();
  reclaimer.onShow();
  reclaimer.onHide();

  assert.equal(clock.pendingCount(), 1, "exactly one live timer");
  clock.fire();
  assert.equal(destroyedCount(), 1);
});

test("a duplicate hide never stacks a second destroy", () => {
  const { clock, reclaimer, destroyedCount } = makeReclaimer();

  reclaimer.onHide();
  reclaimer.onHide();

  assert.equal(clock.pendingCount(), 1, "second hide must replace the timer, not add one");
  clock.fire();
  assert.equal(destroyedCount(), 1);
});

test("never destroys while the app is quitting", () => {
  // before-quit's own shutdown owns the window then - a destroy underneath it
  // would race the sync-state flush.
  const { clock, reclaimer, destroyedCount } = makeReclaimer({ isQuitting: () => true });

  reclaimer.onHide();
  clock.fire();

  assert.equal(destroyedCount(), 0);
});

test("never destroys a window that became visible again without a show event", () => {
  // Belt-and-braces for visibility paths that bypass our listeners
  // (e.g. win.showInactive, or an OS-level restore).
  let hidden = true;
  const { clock, reclaimer, destroyedCount } = makeReclaimer({ isHidden: () => hidden });

  reclaimer.onHide();
  hidden = false;
  clock.fire();

  assert.equal(destroyedCount(), 0);
});

test("dispose cancels a pending destroy for good", () => {
  // Wired to the window's own "closed" event: a window closed for any other
  // reason must not leave a timer that later destroys its successor.
  const { clock, reclaimer, destroyedCount } = makeReclaimer();

  reclaimer.onHide();
  reclaimer.dispose();
  clock.fire();

  assert.equal(destroyedCount(), 0);
  assert.equal(clock.pendingCount(), 0);
});

test("hide after dispose is inert", () => {
  const { clock, reclaimer, destroyedCount } = makeReclaimer();

  reclaimer.dispose();
  reclaimer.onHide();

  assert.equal(clock.pendingCount(), 0);
  clock.fire();
  assert.equal(destroyedCount(), 0);
});

test("delayMs of zero disables reclaim entirely", () => {
  // DOSYA_WINDOW_RECLAIM_MS=0 is the documented off switch.
  const { clock, reclaimer, destroyedCount } = makeReclaimer({ delayMs: 0 });

  reclaimer.onHide();

  assert.equal(clock.pendingCount(), 0, "disabled reclaimer must schedule nothing");
  clock.fire();
  assert.equal(destroyedCount(), 0);
});

// ── The backstop ───────────────────────────────────────────────────
//
// Electron's "hide" event is NOT reliably delivered. On macOS 24.6 with
// Electron 43, `win.hide()` flips `isVisible()` to false without ever emitting
// it - verified against the real app, with the app forced frontmost. Wiring
// reclaim solely to that event means a hidden window's renderer is never torn
// down and the memory is never given back, silently. `verifyIntervalMs` is the
// belt to that braces: re-check visibility periodically and start the destroy
// timer for a hide we were never told about.

/** A reclaimer whose window really does disappear when destroyed. */
function makeBackstopReclaimer(overrides: Partial<Parameters<typeof createWindowReclaimer>[0]> = {}) {
  const clock = fakeClock();
  let destroyed = 0;
  let hidden = true;
  const reclaimer = createWindowReclaimer({
    delayMs: 5_000,
    verifyIntervalMs: 5_000,
    isQuitting: () => false,
    isHidden: () => hidden && destroyed === 0,
    destroy: () => {
      destroyed++;
    },
    schedule: clock.schedule,
    cancel: clock.cancel,
    ...overrides,
  });
  return {
    clock,
    reclaimer,
    destroyedCount: () => destroyed,
    setHidden: (v: boolean) => {
      hidden = v;
    },
  };
}

test("a hide the OS never told us about is still reclaimed", () => {
  const { clock, reclaimer, destroyedCount } = makeBackstopReclaimer();

  // onHide() is deliberately NEVER called - this is the missed-event case.
  assert.equal(clock.pendingCount(), 1, "the backstop must be armed from creation");

  clock.fire(); // backstop notices the window is hidden and arms the destroy
  assert.equal(destroyedCount(), 0, "the window must still wait out the full delay");

  clock.fire(); // the delay elapses
  assert.equal(destroyedCount(), 1);
});

test("the backstop never destroys a visible window", () => {
  const { clock, reclaimer, destroyedCount, setHidden } = makeBackstopReclaimer();
  setHidden(false);

  for (let i = 0; i < 5; i++) clock.fire();

  assert.equal(destroyedCount(), 0);
});

test("the backstop respects a quitting app", () => {
  const { clock, destroyedCount } = makeBackstopReclaimer({ isQuitting: () => true });

  for (let i = 0; i < 5; i++) clock.fire();

  assert.equal(destroyedCount(), 0);
});

test("the backstop does not stack a second destroy on top of a real hide", () => {
  const { clock, reclaimer, destroyedCount } = makeBackstopReclaimer();

  reclaimer.onHide();
  // One destroy timer plus the backstop, not two destroy timers.
  assert.equal(clock.pendingCount(), 2);

  clock.fire();
  assert.equal(destroyedCount(), 1, "exactly one destroy, not one per timer");
});

test("a show cancels a destroy the backstop armed", () => {
  const { clock, reclaimer, destroyedCount, setHidden } = makeBackstopReclaimer();

  clock.fire(); // backstop arms the destroy
  setHidden(false);
  reclaimer.onShow();
  clock.fire();

  assert.equal(destroyedCount(), 0);
});

test("dispose stops the backstop for good", () => {
  const { clock, reclaimer, destroyedCount } = makeBackstopReclaimer();

  reclaimer.dispose();

  assert.equal(clock.pendingCount(), 0, "a disposed reclaimer must leave no timer behind");
  clock.fire();
  assert.equal(destroyedCount(), 0);
});

test("delayMs of zero disables the backstop too", () => {
  const { clock, destroyedCount } = makeBackstopReclaimer({ delayMs: 0 });

  assert.equal(clock.pendingCount(), 0, "the off switch must stay off");
  clock.fire();
  assert.equal(destroyedCount(), 0);
});

test("without verifyIntervalMs there is no backstop timer", () => {
  // Opt-in, so the existing single-timer behaviour is unchanged for callers
  // that do not ask for it.
  const { clock } = makeReclaimer();

  assert.equal(clock.pendingCount(), 0);
});

// ── Minimize must NOT be reclaimed (DSK-003, second pass) ────────────
//
// Electron's isVisible() for a minimized window is documented to differ per
// platform. On macOS 15.7.4 it happens to return false while minimized,
// which is the only reason this reclaimer ever covered minimize - nothing in
// the code said so.
//
// A first pass at DSK-003 "fixed" that by widening index.ts's predicate to
// `!win.isVisible() || win.isMinimized()`, so minimize was reclaimed on
// every platform. That was wrong, and this test is the guard against it
// coming back: minimizing is not closing. On Windows and Linux the window is
// still on the taskbar, and destroying it five minutes later takes that
// button away with no route back but the tray - and on a Linux desktop with
// no system tray, `windowReclaimed` keeps the process alive with no window,
// no taskbar entry and no tray icon at all.
//
// So index.ts passes `!win.isDestroyed() && !win.isVisible()`, and
// `win.on("minimize")` does not arm the timer. The work that minimize SHOULD
// stop (rendering, poller cadence) is handled by `shouldReceiveStatus`, which
// does check `isMinimized()`, and by setAppVisible - neither of which
// destroys anything.

test("a window that stays 'visible' while minimized is NOT reclaimed", () => {
  let now = 0;
  const timers: { fn: () => void; at: number }[] = [];
  let destroyed = false;
  // The Windows/Linux shape: minimized, but isVisible() stays true - so the
  // predicate index.ts supplies reports NOT hidden, and nothing may be armed
  // even if onHide() were called by mistake.
  const r = createWindowReclaimer({
    delayMs: 1000,
    isQuitting: () => false,
    isHidden: () => false,
    destroy: () => { destroyed = true; },
    schedule: (fn, ms) => { const h = { fn, at: now + ms }; timers.push(h); return h; },
    cancel: (h) => { const i = timers.indexOf(h as never); if (i >= 0) timers.splice(i, 1); },
  });
  r.onHide();
  now = 1000;
  timers.splice(0).forEach((t) => t.fn());
  assert.equal(destroyed, false, "a minimized, still-visible window must keep its taskbar entry");
});

test("a window hidden to the tray IS still reclaimed", () => {
  // The other half of the same decision: reverting the minimize behaviour
  // must not have disarmed the case the reclaimer exists for.
  let now = 0;
  const timers: { fn: () => void; at: number }[] = [];
  let destroyed = false;
  const r = createWindowReclaimer({
    delayMs: 1000,
    isQuitting: () => false,
    isHidden: () => true,
    destroy: () => { destroyed = true; },
    schedule: (fn, ms) => { const h = { fn, at: now + ms }; timers.push(h); return h; },
    cancel: (h) => { const i = timers.indexOf(h as never); if (i >= 0) timers.splice(i, 1); },
  });
  r.onHide();
  now = 1000;
  timers.splice(0).forEach((t) => t.fn());
  assert.equal(destroyed, true);
});

test("reclaim held while playing", () => {
  // Music keeps playing from the tray: the renderer IS the player, so
  // destroying it would stop the song. While main has been told playback is
  // running, the hidden window survives WINDOW_RECLAIM_MS; once it stops, the
  // next timer reclaims it as usual.
  const { clock, reclaimer, destroyedCount } = makeReclaimer();

  reclaimer.setPlaying(true);
  reclaimer.onHide();
  clock.fire();
  assert.equal(destroyedCount(), 0, "a playing window must not be reclaimed");
  assert.equal(clock.pendingCount(), 1, "the hold re-arms the timer instead of dropping it");
  clock.fire();
  assert.equal(destroyedCount(), 0, "still playing, still held");

  reclaimer.setPlaying(false);
  assert.equal(destroyedCount(), 0, "stopping never destroys on the spot");
  clock.fire();
  assert.equal(destroyedCount(), 1, "reclaimed on the next timer once playback stopped");
});

test("stopping playback while hidden waits a full delay before reclaiming", () => {
  const { clock, reclaimer, destroyedCount } = makeReclaimer();

  reclaimer.setPlaying(true);
  reclaimer.onHide();
  reclaimer.setPlaying(false);
  assert.deepEqual(clock.pendingDelays(), [5_000], "one timer, the full delay, never stacked");
  clock.fire();
  assert.equal(destroyedCount(), 1);
});

test("playback state changes on a visible window arm nothing", () => {
  const { clock, reclaimer, destroyedCount } = makeReclaimer({ isHidden: () => false });

  reclaimer.setPlaying(true);
  reclaimer.setPlaying(false);
  assert.equal(clock.pendingCount(), 0);
  assert.equal(destroyedCount(), 0);
});

test("the verify backstop does not reclaim a playing window", () => {
  const { clock, reclaimer, destroyedCount } = makeReclaimer({ verifyIntervalMs: 5_000 });

  reclaimer.setPlaying(true);
  // Hidden without a hide event: the backstop arms the destroy timer...
  clock.fire();
  // ...which then fires and must hold.
  clock.fire();
  clock.fire();
  assert.equal(destroyedCount(), 0);
  reclaimer.dispose();
});
