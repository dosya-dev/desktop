// @vitest-environment node
//
// A pair that met a problem goes on by itself when the problem is over. It used
// to stop watching and polling for the rest of the session when its first cycle
// failed, or when the server asked for a pause while a cycle ran, and still said
// that everything was in sync.
import { writeFileSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { failedRunPauseMs } from "./index";
import { FakeCloud, LivePair, sleep, until } from "./live-pair.testing";
import { LocalWatcher } from "./local-watcher";
import { RateLimitError } from "./remote-client";
import type { SyncMode, SyncPair } from "./types";

vi.setConfig({ testTimeout: 60_000 }); // real folders, watchers and settle times

const MODES: SyncMode[] = ["two-way", "push", "push-safe", "pull", "pull-safe"];
const uploads = (mode: SyncMode): boolean => !mode.startsWith("pull");
const downloads = (mode: SyncMode): boolean => !mode.startsWith("push");
const LOW_DISK = "Low disk space: 12 MB free, need ~256 MB. Free up space to continue syncing.";

let live: LivePair;
let cloud: FakeCloud;
/** The attempts the engine counted when it asked how long to wait before the next one. */
let attempts: number[];
/** How long a failed run waits here. */
let pause: number;

async function open(mode: SyncMode, opts: { others?: Partial<SyncPair>[]; config?: Record<string, unknown> } = {}): Promise<void> {
  cloud = new FakeCloud();
  live = await LivePair.create(cloud, mode, opts);
  attempts = [];
  pause = 100;
  live.prepare = (engine) => {
    engine.failedRunPause = (n: number) => { attempts.push(n); return pause; };
  };
}
afterEach(async () => { await live.close(); });

const has = (name: string) => async (): Promise<boolean> => name in (await live.disk());
const inCloud = (name: string) => (): boolean => name in cloud.contents();

/** A change on each side the pair looks at arrives on the other one. */
async function expectAlive(mode: SyncMode, name: string): Promise<void> {
  if (uploads(mode)) {
    await live.save(`mine-${name}`, `saved here, ${name}`);
    await until("the new file here to be sent", inCloud(`mine-${name}`));
  }
  if (downloads(mode)) {
    cloud.put(`theirs-${name}`, `saved on the web, ${name}`);
    await until("the new file on the server to arrive", has(`theirs-${name}`));
  }
  await live.idle();
}

/** The disk is too full for a download until it is told otherwise. */
function fillTheDisk(engine: any): { free: () => void } {
  let full = true;
  const check = engine.ensureDiskSpace.bind(engine);
  engine.ensureDiskSpace = async (...args: unknown[]) => { if (full) throw new Error(LOW_DISK); return check(...args); };
  return { free: () => { full = false; } };
}

/** Requests of these kinds hang until they are let go. */
function hold(...methods: string[]): { running: () => boolean; release: () => void } {
  let release!: () => void;
  let running = false;
  const held = new Promise<void>((r) => { release = r; });
  for (const m of methods) cloud.before[m] = async () => { running = true; await held; };
  return {
    running: () => running,
    release: () => { for (const m of methods) cloud.before[m] = undefined; release(); },
  };
}
const UPLOADS = ["requestManifest", "uploadFile"];
const DOWNLOADS = ["downloadFile", "downloadFromPresignedUrl"];

/** The next request of one of these kinds is answered with "too many requests". */
function refuseOnce(retryAfterMs: number, ...methods: string[]): void {
  for (const m of methods) cloud.before[m] = () => { cloud.before[m] = undefined; throw new RateLimitError(retryAfterMs); };
}
const refuseThePoll = (retryAfterMs: number): void => refuseOnce(retryAfterMs, "fetchSnapshotFast");

/** How often a file was offered, sent or fetched. */
const transfers = (name: string): number => cloud.calls.filter((c) => /^(offer|send|fetch) /.test(c) && c.includes(name)).length;

/** How often each file was stored on the server. */
const versions = (): Record<string, number> => Object.fromEntries([...cloud.files.values()].map((f) => [f.name, f.version]));

describe("a pair whose first cycle failed", () => {
  it("two-way: goes on when there is room on the disk again", async () => {
    await open("two-way");
    cloud.put("theirs.txt", "from the server");
    let disk!: { free: () => void };
    const prepare = live.prepare;
    live.prepare = (engine) => { prepare(engine); disk = fillTheDisk(engine); };
    await live.start();
    await until("the first cycle to fail", () => live.status() === "error");
    expect(live.rt.errorMessage).toBe(LOW_DISK);
    disk.free();
    await live.idle();
    expect(await live.disk()).toEqual({ "theirs.txt": "from the server" });
    await expectAlive("two-way", "later.txt");
  });

  it("two-way: watches and polls while it waits for the next attempt", async () => {
    await open("two-way");
    pause = 60_000;
    cloud.put("theirs.txt", "from the server");
    let disk!: { free: () => void };
    const prepare = live.prepare;
    live.prepare = (engine) => { prepare(engine); disk = fillTheDisk(engine); };
    await live.start();
    await until("the first cycle to fail", () => live.status() === "error");
    disk.free();
    await expectAlive("two-way", "later.txt");
    expect(await live.disk()).toMatchObject({ "theirs.txt": "from the server" });
  });

  it.each<SyncMode>(["push", "push-safe"])("%s: goes on when the server answers again", async (mode) => {
    await open(mode);
    await live.save("folder/a.txt", "one");
    cloud.before.createFoldersBatch = cloud.before.createFolder = () => { throw new Error("HTTP 500"); };
    await live.start();
    await until("the first scan to fail", () => live.status() === "error");
    cloud.before.createFoldersBatch = cloud.before.createFolder = undefined;
    await live.idle();
    expect(cloud.contents()).toEqual({ "a.txt": "one" });
    await expectAlive(mode, "later.txt");
  });

  it.each(MODES)("%s: starts when its folder is there again", async (mode) => {
    await open(mode);
    cloud.put("theirs.txt", "from the server");
    await rm(live.root, { recursive: true });
    await live.start();
    expect(live.status()).toBe("error");
    expect(live.rt.errorMessage).toBe(`Sync folder not found: ${live.root}`);
    live.engine.syncNow(live.pair.id);
    await sleep(500);
    expect(live.status()).toBe("error"); // still not there, whoever asks

    await mkdir(live.root);
    await live.idle();
    if (downloads(mode)) expect(await live.disk()).toEqual({ "theirs.txt": "from the server" });
    await expectAlive(mode, "later.txt");
  });
});

describe("a later cycle that failed", () => {
  it("is tried again without waiting for another change, less and less often", async () => {
    await open("two-way");
    await live.start();
    await live.idle();
    const disk = fillTheDisk(live.engine);
    cloud.put("theirs.txt", "from the server");
    await until("four attempts", () => attempts.length >= 4);
    disk.free();
    await live.idle();
    expect(await live.disk()).toEqual({ "theirs.txt": "from the server" });
    expect(attempts.slice(0, 4)).toEqual([0, 1, 2, 3]);

    // It worked, so the next problem starts from the short pause again.
    attempts.length = 0;
    const again = fillTheDisk(live.engine);
    cloud.put("more.txt", "more from the server");
    await until("the next failure", () => attempts.length >= 1);
    again.free();
    await live.idle();
    expect(attempts[0]).toBe(0);
    expect(Object.keys(await live.disk())).toEqual(["more.txt", "theirs.txt"]);
  });

  it("waits a minute first and half an hour at most", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 50].map((n) => failedRunPauseMs(n) / 60_000)).toEqual([1, 2, 4, 8, 16, 30, 30, 30]);
  });

  it("is not tried again while the pair is paused", async () => {
    await open("two-way");
    pause = 300;
    await live.start();
    await live.idle();
    const disk = fillTheDisk(live.engine);
    cloud.put("theirs.txt", "from the server");
    await until("the cycle to fail", () => live.status() === "error");
    await live.engine.pausePair(live.pair.id);
    disk.free();
    const asked = cloud.calls.length;
    await sleep(900);
    expect(live.status()).toBe("paused");
    expect(cloud.calls.length).toBe(asked);
    expect(await live.disk()).toEqual({});
    await live.engine.resumePair(live.pair.id);
    await live.idle();
    expect(await live.disk()).toEqual({ "theirs.txt": "from the server" });
  });

  it.each<SyncMode>(["two-way", "push", "pull"])("%s: does not call a folder that is gone in sync, and goes on when it is back", async (mode) => {
    await open(mode);
    if (uploads(mode)) await live.save("a.txt", "one");
    else cloud.put("a.txt", "one");
    await live.start();
    await until("the first file", async () => inCloud("a.txt")() && (await has("a.txt")()));
    await live.idle();
    await rm(live.root, { recursive: true });
    live.engine.syncNow(live.pair.id);
    if (mode === "pull") cloud.put("b.txt", "two");
    await until("the pair to say so", () => live.status() === "error");
    expect(live.rt.errorMessage).toBe(`Sync folder not found: ${live.root}`);
    expect(inCloud("a.txt")()).toBe(true);

    await mkdir(live.root);
    await live.save("a.txt", "one"); // the drive is plugged in again
    await live.idle();
    expect(cloud.trash).toEqual([]);
    await expectAlive(mode, "later.txt");
    expect(cloud.contents()["a.txt"]).toBe("one");
  });
});

describe("too many requests while a cycle runs", () => {
  it.each<SyncMode>(["two-way", "pull", "pull-safe"])("%s: polls again when the wait is over", async (mode) => {
    await open(mode);
    await live.start();
    await live.idle();
    const download = hold(...DOWNLOADS);
    cloud.put("a.txt", "one");
    await until("the download", download.running);
    refuseThePoll(400);
    await until("the pair to wait", () => live.status() === "rate-limited");
    download.release();
    await until("the file", has("a.txt"));
    await until("the cycle to end", () => !live.rt.syncing);
    expect(live.status()).toBe("rate-limited"); // the wait is not over because a cycle is
    await live.idle();
    await expectAlive(mode, "later.txt");
  });

  it("two-way: looks at the folder again when the cycle outlasts the wait", async () => {
    await open("two-way");
    await live.start();
    await live.idle();
    const download = hold(...DOWNLOADS);
    cloud.put("a.txt", "one");
    await until("the download", download.running);
    refuseThePoll(1);
    await until("the pair to wait", () => live.status() === "rate-limited");
    await live.save("mine.txt", "saved while nobody watched");
    await until("the wait to end", () => live.status() !== "rate-limited");
    expect(live.rt.syncing).toBe(true);
    download.release();
    await until("my file to be sent", inCloud("mine.txt"));
    await live.idle();
    expect(await live.disk()).toEqual({ "a.txt": "one", "mine.txt": "saved while nobody watched" });
  });

  it.each<SyncMode>(["push", "push-safe"])("%s: sends the rest when the wait is over", async (mode) => {
    await open(mode);
    await live.start();
    await live.idle();
    refuseOnce(1, ...UPLOADS);
    await live.save("a.txt", "one");
    await until("the pair to wait", () => live.status() === "rate-limited");
    await live.save("b.txt", "saved while nobody watched");
    await until("both files", () => inCloud("a.txt")() && inCloud("b.txt")());
    await expectAlive(mode, "later.txt");
  });

  it("push: goes on when it happens while the folder is still being read", async () => {
    await open("push");
    const names = Array.from({ length: 30 }, (_, i) => `file-${String(i).padStart(2, "0")}.txt`);
    for (const [i, name] of names.entries()) await live.save(`folder-${i}/${name}`, `content of ${i}`);
    const prepare = live.prepare;
    live.prepare = (engine) => {
      prepare(engine);
      engine.scanWindow = 1;
      engine.setResourceBudget({ ...engine.budget, opsHighWater: 5, opsLowWater: 1 });
    };
    refuseOnce(1, ...UPLOADS);
    await live.start();
    await until("the pair to wait", () => live.status() === "rate-limited");
    await live.idle();
    expect(versions()).toEqual(Object.fromEntries(names.map((name) => [name, 1])));
    await expectAlive("push", "later.txt");
  });

  it.each<SyncMode>(["push", "push-safe"])("%s: sends nothing a second time, also not after a restart", async (mode) => {
    await open(mode);
    for (const name of ["a.txt", "b.txt", "c.txt"]) await live.save(name, `content of ${name}`);
    refuseOnce(1, ...UPLOADS);
    await live.start();
    await until("the pair to wait", () => live.status() === "rate-limited");
    await live.idle();
    expect(versions()).toEqual({ "a.txt": 1, "b.txt": 1, "c.txt": 1 });
    await live.restart();
    await live.idle();
    expect(versions()).toEqual({ "a.txt": 1, "b.txt": 1, "c.txt": 1 });
  });

  it("push: deletes the rest when the wait is over", async () => {
    await open("push");
    const names = Array.from({ length: 12 }, (_, i) => `file-${String(i).padStart(2, "0")}.txt`);
    for (const name of names) await live.save(name, name);
    await live.start();
    await live.idle();
    let asked = 0;
    cloud.before.deleteFile = () => { if (++asked === 2) throw new RateLimitError(1); };
    for (const name of names.slice(0, 3)) await rm(join(live.root, name));
    await until("the pair to wait", () => live.status() === "rate-limited");
    await live.idle();
    expect(Object.keys(cloud.contents())).toEqual(names.slice(3));
    expect(cloud.trash.length).toBe(3);
  });

  it.each<SyncMode>(["two-way", "pull"])("%s: stays paused when the server says so after the pause", async (mode) => {
    await open(mode);
    await live.start();
    await live.idle();
    let asked = false;
    let answer!: () => void;
    const held = new Promise<void>((r) => { answer = r; });
    cloud.before.fetchSnapshotFast = async () => { asked = true; await held; throw new RateLimitError(1); };
    await until("a poll", () => asked);
    await live.engine.pausePair(live.pair.id);
    answer();
    await sleep(1_500);
    expect(live.status()).toBe("paused");
    expect(live.rt.poller.timer).toBeNull();
  });

  it("stays paused when it was paused during the wait", async () => {
    await open("two-way");
    await live.start();
    await live.idle();
    refuseThePoll(1);
    await until("the pair to wait", () => live.status() === "rate-limited");
    await live.engine.pausePair(live.pair.id);
    const asked = cloud.calls.length;
    await sleep(1_500);
    expect(live.status()).toBe("paused");
    expect(cloud.calls.length).toBe(asked);
  });

  it("asks nothing while it waits, whatever is pressed", async () => {
    await open("two-way");
    await live.start();
    await live.idle();
    refuseThePoll(1_500);
    await until("the pair to wait", () => live.status() === "rate-limited");
    const asked = cloud.calls.length;
    live.engine.syncNow(live.pair.id);
    await live.engine.retryFileErrors(live.pair.id);
    await sleep(500);
    expect(cloud.calls.length).toBe(asked);
    expect(live.status()).toBe("rate-limited");
    await live.idle();
    await expectAlive("two-way", "later.txt");
  });
});

describe("a file of an upload pair that was renamed while the app was closed", () => {
  async function renamed(): Promise<void> {
    await open("push");
    await live.save("old.txt", "large enough to be found again".repeat(200));
    await live.start();
    await live.idle();
    await live.engine.stop();
    await rename(join(live.root, "old.txt"), join(live.root, "new.txt"));
  }

  it("is renamed on the server by the next scan when this one could not do it", async () => {
    await renamed();
    let asked = 0;
    cloud.before.renameFile = async () => { asked++; await sleep(5); throw new Error("HTTP 500"); };
    await live.start();
    await sleep(1_000);
    cloud.before.renameFile = undefined;
    // Once with each scan: on Linux a second one follows the start.
    expect(asked).toBeGreaterThan(0);
    expect(asked).toBeLessThan(3);
    await live.idle();
    expect(live.errors()).toMatchObject([{ filePath: "new.txt", error: "HTTP 500" }]);
    expect(versions()).toEqual({ "old.txt": 1 });

    live.engine.syncNow(live.pair.id);
    await live.idle();
    expect(versions()).toEqual({ "new.txt": 1 });
    expect(live.errors()).toEqual([]);
  });

  it("is renamed on the server after the pause it asked for", async () => {
    await renamed();
    refuseOnce(1, "renameFile");
    await live.start();
    await until("the pair to wait", () => live.status() === "rate-limited");
    await live.idle();
    expect(versions()).toEqual({ "new.txt": 1 });
    expect(live.errors()).toEqual([]);
  });
});

describe("a paused pair", () => {
  it.each<SyncMode>(["two-way", "push", "pull"])("%s: stays paused when the connection was being checked", async (mode) => {
    await open(mode);
    await live.start();
    await live.idle();
    live.engine.setOffline(live.rt);
    let answer!: () => void;
    const asked = new Promise<void>((r) => { answer = r; });
    live.engine.client = new Proxy(cloud.client(), {
      get: (client, key: string) => (key === "getWorkspaceRegion" ? async () => { await asked; return "auto"; } : client[key]),
    });
    const recovery = live.engine.checkRecovery();
    await live.engine.pausePair(live.pair.id);
    answer();
    await recovery;
    await sleep(500);
    expect(live.status()).toBe("paused");
    expect(live.rt.watcher?.isWatching() ?? false).toBe(false);
  });

  it("push: stays paused when its scan was still connecting", async () => {
    await open("push");
    await live.start();
    await live.idle();
    let answer!: () => void;
    const asked = new Promise<void>((r) => { answer = r; });
    cloud.before.getFolderSyncFlag = () => asked;
    live.engine.syncNow(live.pair.id);
    await live.engine.pausePair(live.pair.id);
    answer();
    await sleep(500);
    expect(live.status()).toBe("paused");
    expect(live.rt.watcher.isWatching()).toBe(false);
  });

  it("stays paused when the computer wakes up, and the others go on", async () => {
    await open("two-way");
    await live.start();
    await live.idle();
    await live.engine.pauseAllTransient();
    expect(live.status()).toBe("paused");
    await live.engine.resumeAllTransient();
    await live.idle();
    await expectAlive("two-way", "later.txt");

    await live.engine.pausePair(live.pair.id); // by hand this time
    await live.engine.pauseAllTransient();
    await live.engine.resumeAllTransient();
    await sleep(500);
    expect(live.status()).toBe("paused");
    await live.engine.resumePair(live.pair.id);
    await live.idle();
    await expectAlive("two-way", "at-last.txt");
  });
});

describe("a pair that was paused while it waits for an answer about deletions", () => {
  async function asked(): Promise<void> {
    await open("push");
    for (let i = 0; i < 12; i++) await live.save(`folder/file-${i}.txt`, `content of ${i}`);
    await live.start();
    await live.idle();
    await rm(join(live.root, "folder"), { recursive: true });
    await until("the question", () => live.status() === "needs-confirmation");
    await live.engine.pausePair(live.pair.id);
  }

  it.each([
    ["delete them", "confirmPendingDeletion", 0],
    ["keep them", "dismissPendingDeletion", 12],
  ])("stays paused when the answer is: %s", async (_answer, method, left) => {
    await asked();
    await live.engine[method](live.pair.id);
    await sleep(500);
    expect(live.status()).toBe("paused");
    expect(live.rt.watcher.isWatching()).toBe(false);
    expect(cloud.files.size).toBe(left);

    await live.engine.resumePair(live.pair.id);
    await live.idle();
    expect(cloud.files.size).toBe(left);
    await expectAlive("push", "later.txt");
  });
});

describe("a pair that is resumed at once", () => {
  /** Closing the watcher of a folder with many folders in it takes a while. */
  const closeSlowly = (rt: any): void => {
    const stop = rt.watcher.stop.bind(rt.watcher);
    rt.watcher.stop = async () => { await sleep(300); await stop(); };
  };

  it.each<SyncMode>(["two-way", "push"])("%s: watches and polls again", async (mode) => {
    await open(mode);
    await live.start();
    await live.idle();
    closeSlowly(live.rt);
    const pausing = live.engine.pausePair(live.pair.id);
    await live.engine.resumePair(live.pair.id);
    await pausing;
    await live.idle();
    await expectAlive(mode, "later.txt");
  });

  it("goes on when the computer wakes up before everything was paused", async () => {
    await open("two-way", { others: [{ syncMode: "push-safe" }] });
    await live.start();
    await live.idle();
    const other = live.engine.runtimes.get("other-1");
    closeSlowly(other);
    const pausing = live.engine.pauseAllTransient();
    await live.engine.resumeAllTransient();
    await pausing;
    await live.idle();
    expect(other.status).toBe("idle");
    expect(other.watcher.isWatching()).toBe(true);
    await expectAlive("two-way", "later.txt");
  });
});

describe("one cycle at a time", () => {
  it.each(MODES)("%s: a pair that is paused and resumed during a transfer does not start that again", async (mode) => {
    await open(mode);
    await live.start();
    await live.idle();
    const transfer = hold(...UPLOADS, ...DOWNLOADS);
    if (uploads(mode)) await live.save("a.txt", "one");
    else cloud.put("a.txt", "one");
    await until("the transfer", transfer.running);
    await live.engine.pausePair(live.pair.id);
    await live.engine.resumePair(live.pair.id);
    await sleep(1_000);
    expect(live.status()).toBe("syncing");
    transfer.release();
    await live.idle();
    expect(await live.disk()).toEqual({ "a.txt": "one" });
    expect(versions()).toEqual({ "a.txt": 1 });
    expect(transfers("a.txt")).toBe(1);
    await expectAlive(mode, "later.txt");
  });

  it("two-way: a poll without an answer during an upload does not send the file twice", async () => {
    await open("two-way");
    await live.start();
    await live.idle();
    const upload = hold(...UPLOADS);
    await live.save("a.txt", "one");
    await until("the upload", upload.running);
    cloud.before.fetchSnapshotFast = () => { cloud.before.fetchSnapshotFast = undefined; throw new Error("request timed out"); };
    await until("the pair to say so", () => live.status() === "offline");
    await live.engine.checkRecovery();
    await sleep(1_000);
    expect(live.status()).toBe("syncing");
    upload.release();
    await live.idle();
    expect(versions()).toEqual({ "a.txt": 1 });
    expect(transfers("a.txt")).toBe(1);
    expect(await live.disk()).toEqual({ "a.txt": "one" });
    await expectAlive("two-way", "later.txt");
  });

  it.each<SyncMode>(["two-way", "pull"])("%s: what the pause left out is fetched after all", async (mode) => {
    await open(mode, { config: { maxConcurrentTransfers: 1 } });
    await live.start();
    await live.idle();
    const download = hold(...DOWNLOADS);
    const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`file-${String(i).padStart(2, "0")}.txt`, `content of ${i}`]));
    for (const [name, content] of Object.entries(files)) cloud.put(name, content);
    await until("the first download", download.running);
    await live.engine.pausePair(live.pair.id);
    download.release();
    await until("the cycle to notice", () => !live.rt.syncing);
    await live.engine.resumePair(live.pair.id);
    await live.idle();
    expect(await live.disk()).toEqual(files);
  });
});

describe("a scan that is asked for while another run goes on", () => {
  it("push: is made after a batch that started while the scan was connecting", async () => {
    await open("push");
    await live.start();
    await live.idle();
    await live.rt.watcher.stop();
    await live.save("unseen.txt", "saved while nobody watched");
    await sleep(1_500); // old news for a watcher that starts now
    live.rt.watcher.start();
    const connecting = hold("getFolderSyncFlag");
    live.engine.syncNow(live.pair.id);
    await until("the scan to connect", connecting.running);
    const batch = hold(...UPLOADS);
    await live.save("seen.txt", "two");
    await until("the batch", batch.running);
    connecting.release();
    await sleep(300);
    batch.release();
    await until("the file nobody saw", inCloud("unseen.txt"));
    await live.idle();
    expect(versions()).toEqual({ "seen.txt": 1, "unseen.txt": 1 });
  });

  it("two-way: is made when changes were lost during a walk", async () => {
    await open("two-way");
    await live.start();
    await live.idle();
    let walks = 0;
    const walk = live.engine.windowIo.bind(live.engine);
    live.engine.windowIo = (rt: any) => {
      if (++walks === 1) rt.watcher.emit("overflow", "lost");
      return walk(rt);
    };
    live.engine.syncNow(live.pair.id);
    await until("another walk", () => walks >= 2);
    await live.idle();
    expect(walks).toBe(2);
  });

  it("push: a scan that failed is not over before its uploads are", async () => {
    await open("push");
    pause = 3_000;
    await live.save("one/a.txt", "one");
    await live.save("two/b.txt", "two");
    let windows = 0;
    const prepare = live.prepare;
    live.prepare = (engine) => {
      prepare(engine);
      engine.scanWindow = 1;
      const plan = engine.planAndEnqueueScanWindow.bind(engine);
      engine.planAndEnqueueScanWindow = async (...args: unknown[]) => {
        if (++windows === 2) {
          await until("the first upload", upload.running);
          throw new Error("disk I/O error");
        }
        return plan(...args);
      };
    };
    const upload = hold(...UPLOADS);
    await live.start();
    await until("the first upload", upload.running);
    await sleep(500);
    expect(live.status()).toBe("syncing");
    upload.release();
    await live.idle();
    expect(cloud.contents()).toEqual({ "a.txt": "one", "b.txt": "two" });
    expect(versions()).toEqual({ "a.txt": 1, "b.txt": 1 });
  });
});

describe("a file saved while an upload pair scans", () => {
  it.each<SyncMode>(["push", "push-safe"])("%s: is sent when the scan is over, not with the next change", async (mode) => {
    await open(mode);
    await live.start();
    await live.idle();
    await live.save("a.txt", "one");
    const upload = hold(...UPLOADS);
    live.engine.syncNow(live.pair.id);
    await until("the scan to upload", upload.running);
    await live.save("b.txt", "two");
    await sleep(800); // the watcher has reported it by now
    upload.release();
    await until("the other file", inCloud("b.txt"));
    await live.idle();
    expect(cloud.contents()).toEqual({ "a.txt": "one", "b.txt": "two" });
  });

  it("push: is sent as well when it is the very first scan", async () => {
    await open("push");
    await live.save("a.txt", "one");
    const upload = hold(...UPLOADS);
    await live.start();
    await until("the scan to upload", upload.running);
    await live.save("b.txt", "two");
    await sleep(800);
    upload.release();
    await until("the other file", inCloud("b.txt"));
    await live.idle();
    expect(versions()).toEqual({ "a.txt": 1, "b.txt": 1 });
  });

  // Where every folder needs a handle of its own (Linux), the folder is watched
  // only some time after the first scan, and what is there by then is taken as
  // known. Forced here, so that it is checked on every system.
  it.each(["push", "push-safe"] as SyncMode[])("%s: is sent when it was saved between the first scan and the start of the watching", async (mode) => {
    const kind = vi.spyOn(LocalWatcher.prototype, "backendKind").mockReturnValue("chokidar");
    try {
      await open(mode);
      await live.save("a.txt", "one");
      const prepare = live.prepare;
      live.prepare = (engine) => {
        prepare(engine);
        const ensureLive = engine.ensureLive.bind(engine);
        engine.ensureLive = (rt: any) => {
          if (rt.watcher.isWatching()) return ensureLive(rt);
          writeFileSync(join(live.root, "b.txt"), "two");
          setTimeout(ensureLive, 500, rt); // macOS reports a write a little later, also to who came after it
        };
      };
      await live.start();
      await until("the first file", inCloud("a.txt"));
      await until("the file saved in between", inCloud("b.txt"));
      await live.idle();
      expect(versions()).toEqual({ "a.txt": 1, "b.txt": 1 });
    } finally {
      kind.mockRestore();
    }
  });
});
