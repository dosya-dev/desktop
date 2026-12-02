// @vitest-environment node
//
// Runs on vitest, not Node's own test runner: LocalWatcher's constructor uses
// TS parameter properties (`private localPath: string`), which type-stripping
// mode refuses with ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX. Same reason and same
// precedent as remote-client.maintenance.test.ts and
// sync-engine-maintenance.test.ts - see vitest.config.ts's include list.
import { describe, expect, test, vi } from "vitest";
import { EventEmitter } from "events";
import type { FSWatcher } from "chokidar";
import { LocalWatcher } from "./local-watcher";

/**
 * `stop()`'s contract: it never rejects, and it resets the watcher's state
 * whatever `close()` does.
 *
 * This is not a style preference. `stop()` became async so the engine could
 * await the fd release before re-arming (OBS-2), and chokidar's `close()` can
 * reject - the EMFILE path is exactly where another fs call is most likely to
 * hit a resource limit too. While the rejection propagated, it took out four
 * separate things, each worse than the failed close it was reporting:
 *
 *  - `this.watcher` stayed set, so `start()` early-returned for the rest of
 *    the session and live watching for that pair was silently off;
 *  - `pauseForRateLimit` never armed its resume timer, so the folder never
 *    synced again;
 *  - `stopPair` skipped `releaseFolderAccess()` and left the runtime alive;
 *  - `runInitialScan` fell THROUGH its own catch (which handles only
 *    SESSION_EXPIRED and rate limits) into `rt.syncing = true`, running a
 *    full scan-and-upload against a folder the server had just said was no
 *    longer synced.
 *
 * So these assertions stand in for all four, which is why they are worth
 * their own file and their own seam.
 */

/** A watcher whose close() does what the test needs. The real FSWatcher has a
 *  large surface and these two members are all `startWatcher`/`stop` touch, so
 *  the fake implements those and is cast once, here, rather than in the class. */
function fakeWatcher(close: () => Promise<void>): FSWatcher {
  return {
    on() {
      return this;
    },
    close,
  } as unknown as FSWatcher;
}

class TestWatcher extends LocalWatcher {
  closeCalls = 0;
  constructor(private readonly close: () => Promise<void>) {
    super("/tmp/does-not-need-to-exist");
  }
  protected override openWatcher(): FSWatcher {
    return fakeWatcher(() => {
      this.closeCalls++;
      return this.close();
    });
  }
}

describe("LocalWatcher.stop()", () => {
  test("resolves and resets even when close() rejects", async () => {
    const w = new TestWatcher(() => Promise.reject(new Error("EMFILE: too many open files")));
    w.start();
    expect(w.isWatching()).toBe(true);

    // Must not reject. Resolving without closing would pass for the wrong
    // reason, so the close count is checked too.
    await expect(w.stop()).resolves.toBeUndefined();
    expect(w.closeCalls).toBe(1);

    // The state reset is the half that kept the pair wedged: start() refuses
    // to re-arm while `watcher` is set.
    expect(w.isWatching()).toBe(false);
    w.start();
    expect(w.isWatching()).toBe(true);
  });

  test("resolves and resets on a normal close", async () => {
    const w = new TestWatcher(() => Promise.resolve());
    w.start();
    await w.stop();
    expect(w.closeCalls).toBe(1);
    expect(w.isWatching()).toBe(false);
  });

  test("is safe to call when nothing was ever started", async () => {
    const w = new TestWatcher(() => Promise.resolve());
    await expect(w.stop()).resolves.toBeUndefined();
    expect(w.closeCalls).toBe(0);
    expect(w.isWatching()).toBe(false);
  });

  test("a close() that throws synchronously is caught too", async () => {
    // `await` on a thrown-not-rejected call lands in the same catch, but only
    // because the call is inside the try - a `const p = close(); await p`
    // shape would escape it.
    const w = new TestWatcher(() => {
      throw new Error("sync throw");
    });
    w.start();
    await expect(w.stop()).resolves.toBeUndefined();
    expect(w.isWatching()).toBe(false);
  });
});

describe("LocalWatcher native stream re-arm", () => {
  class FakeBackend extends EventEmitter { async close(): Promise<void> {} }
  class NativeTestWatcher extends LocalWatcher {
    backends: FakeBackend[] = [];
    constructor() { super("/tmp/dosya-watch-rearm", 1000, 5000, [], { backend: "native" }); }
    protected override openWatcher(): any {
      const b = new FakeBackend();
      this.backends.push(b);
      return b;
    }
  }

  test("asks for a walk when the stream breaks AND again once it is re-armed", async () => {
    vi.useFakeTimers();
    try {
      const w = new NativeTestWatcher();
      const log: string[] = [];
      w.on("overflow", () => log.push("overflow"));
      w.start();
      w.backends[0].emit("error", new Error("stream broke"));
      expect(log).toEqual(["overflow"]);
      log.length = 0;
      // The walk for that overflow finishes quickly; a change in the gap
      // before the re-arm is seen by neither.
      await vi.advanceTimersByTimeAsync(5_100);
      expect(w.isWatching()).toBe(true);
      expect(w.backends).toHaveLength(2);
      expect(log).toEqual(["overflow"]);
      await w.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("LocalWatcher chokidar entry cap (Linux)", () => {
  class FakeChokidar extends EventEmitter {
    constructor(private watched: Record<string, string[]>) { super(); }
    getWatched() { return this.watched; }
    async close(): Promise<void> {}
  }
  class ChokidarTestWatcher extends LocalWatcher {
    backend: FakeChokidar;
    constructor(watched: Record<string, string[]>, opts: { maxWatchedFiles: number; trackedFiles?: number }) {
      super("/tmp/dosya-entry-cap", 1000, 5000, [], { backend: "chokidar", maxWatchedDirs: 1_000, ...opts });
      this.backend = new FakeChokidar(watched);
    }
    protected override openWatcher(): any { return this.backend; }
  }

  test("degrades once the crawl finds more files than the cap, however few folders", () => {
    const w = new ChokidarTestWatcher({ "/tmp/dosya-entry-cap": Array.from({ length: 12 }, (_, i) => `f${i}`) }, { maxWatchedFiles: 10 });
    const reasons: string[] = [];
    w.on("degraded", (r: string) => reasons.push(r));
    w.start();
    w.backend.emit("ready");
    expect(reasons).toEqual(["file-cap"]);
    expect(w.isDegraded()).toBe(true);
  });

  test("files added after the crawl count too", () => {
    const w = new ChokidarTestWatcher({ "/tmp/dosya-entry-cap": ["a", "b"] }, { maxWatchedFiles: 3 });
    const reasons: string[] = [];
    w.on("degraded", (r: string) => reasons.push(r));
    w.start();
    w.backend.emit("ready");
    w.backend.emit("add", "/tmp/dosya-entry-cap/c");
    expect(reasons).toEqual([]);
    w.backend.emit("add", "/tmp/dosya-entry-cap/d");
    expect(reasons).toEqual(["file-cap"]);
  });

  test("a pair already tracking more files than the cap never opens chokidar", () => {
    const w = new ChokidarTestWatcher({}, { maxWatchedFiles: 10, trackedFiles: 11 });
    const reasons: string[] = [];
    w.on("degraded", (r: string) => reasons.push(r));
    w.start();
    expect(reasons).toEqual(["file-cap"]);
    expect(w.isWatching()).toBe(false);
  });
});
