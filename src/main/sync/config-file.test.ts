// @vitest-environment node
// The pair list (sync-config.json) is the only record of what is synced where.
// Taking a list that cannot be read for an empty one lost every pair in it
// with the next save, so these tests read the file afterwards, not the calls.
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig, saveConfig, setSyncDataDir } from "./config-file";
import { FakeCloud, LivePair, sleep, until } from "./live-pair.testing";
import { DEFAULT_SYNC_CONFIG, type SyncConfig, type SyncPair } from "./types";

vi.setConfig({ testTimeout: 60_000 }); // real folders, watchers and settle times

// Root reads every file whatever its permissions say.
const canLock = process.platform !== "win32" && process.getuid?.() !== 0;

const pairAt = (localPath: string, id = "pair"): SyncPair => ({
  id, workspaceId: "ws", workspaceName: "Workspace", remoteFolderId: "root", remoteFolderName: "Root", localPath,
  selectiveFolders: [], excludedPatterns: ["node_modules"], region: "auto", pollIntervalMs: 30_000,
  syncMode: "two-way", conflictStrategy: "keep-both", enabled: true, createdAt: 1,
});
const listOf = (...pairs: SyncPair[]): SyncConfig => ({ ...DEFAULT_SYNC_CONFIG, userId: "usr", pairs });

describe("the pair list file", () => {
  let base: string;
  let dir: string;
  let file: string;
  let logged: string[];

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "dosya-pair-list-"));
    dir = join(base, "sync");
    file = join(dir, "sync-config.json");
    await mkdir(dir);
    setSyncDataDir(base);
    logged = [];
    for (const level of ["error", "warn", "log"] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => { logged.push(args.join(" ")); });
    }
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await chmod(file, 0o600).catch(() => {});
    await rm(base, { recursive: true, force: true });
  });

  const others = async (): Promise<string[]> => (await readdir(dir)).filter((name) => name !== "sync-config.json");

  it("is empty when there is no file, and every reader gets a list of its own", async () => {
    const first = await loadConfig();
    expect(first.pairs).toEqual([]);
    first.pairs.push(pairAt("/a"));
    expect((await loadConfig()).pairs).toEqual([]);
    await saveConfig(first);
    expect((await loadConfig()).pairs.map((p) => p.localPath)).toEqual(["/a"]);
  });

  it.each([["no bytes", ""], ["only white space", " \n"]])("is empty when the file has %s, and nothing needs keeping", async (_what, text) => {
    await writeFile(file, text);
    expect((await loadConfig()).pairs).toEqual([]);
    await saveConfig(listOf(pairAt("/a")));
    expect((await loadConfig()).pairs).toHaveLength(1);
    expect(await others()).toEqual([]);
  });

  it.skipIf(!canLock)("is not empty when it cannot be read, and nothing is written over it", async () => {
    const text = JSON.stringify(listOf(pairAt("/a"), pairAt("/b", "second")));
    await writeFile(file, text);
    await chmod(file, 0o000);

    await expect(loadConfig()).rejects.toThrow(/could not read the list of your sync folders.*nothing was changed/i);
    await expect(saveConfig(listOf())).rejects.toThrow(/could not read the list of your sync folders/i);
    await expect(saveConfig(listOf(pairAt("/c", "third")))).rejects.toThrow(/could not read/i);
    expect(logged.join("\n")).toMatch(/sync-config\.json.*EACCES/);

    await chmod(file, 0o600);
    expect(await readFile(file, "utf8")).toBe(text);
    expect(await others()).toEqual([]);
    expect((await loadConfig()).pairs.map((p) => p.id)).toEqual(["pair", "second"]);
    // And saving works again.
    await saveConfig(listOf(pairAt("/a")));
    expect((await loadConfig()).pairs).toHaveLength(1);
  });

  it("is not empty when something else has its name", async () => {
    await mkdir(file); // cannot be read as a file, on any system and for any user
    await expect(loadConfig()).rejects.toThrow(/could not read the list of your sync folders/i);
    await expect(saveConfig(listOf())).rejects.toThrow(/could not read the list of your sync folders/i);
  });

  it.skipIf(!canLock)("is read once another program lets go of it", async () => {
    await writeFile(file, JSON.stringify(listOf(pairAt("/a"))));
    await chmod(file, 0o000);
    setTimeout(() => void chmod(file, 0o600), 60);
    expect((await loadConfig()).pairs).toHaveLength(1);
  });

  it.each([
    ["cut off", '{"pairs":[{"id":"pair","localPath":"/a"},{"id":"sec'],
    ["zeroes", "\0".repeat(200)],
    ["another kind of file", "<html></html>"],
    ["null", "null"],
    ["a text", '"pairs"'],
    ["a list", "[]"],
    ["pairs that are no list", '{"pairs":{"id":"pair","localPath":"/a"}}'],
  ])("that is damaged (%s) is kept beside the new one", async (_what, text) => {
    await writeFile(file, text);
    expect((await loadConfig()).pairs).toEqual([]);
    expect(await readFile(file, "utf8")).toBe(text); // reading changes nothing
    expect(await others()).toEqual([]);
    expect(logged.join("\n")).toMatch(/sync-config\.json is damaged/);

    await saveConfig(listOf(pairAt("/new")));
    await saveConfig(listOf(pairAt("/new"), pairAt("/new2", "second")));
    expect((await loadConfig()).pairs.map((p) => p.localPath)).toEqual(["/new", "/new2"]);
    const kept = await others();
    expect(kept).toHaveLength(1);
    expect(await readFile(join(dir, kept[0]), "utf8")).toBe(text);
    expect(logged.join("\n")).toContain(kept[0]);
  });

  it("that is damaged comes back once it is repaired", async () => {
    const text = JSON.stringify(listOf(pairAt("/a")));
    await writeFile(file, text.slice(0, -20));
    expect((await loadConfig()).pairs).toEqual([]);
    await writeFile(file, text);
    expect((await loadConfig()).pairs).toHaveLength(1);
  });

  it("with a broken entry keeps the other pairs, and the entry in a copy", async () => {
    const text = JSON.stringify({ userId: "usr", pairs: [null, pairAt("/a"), 5, { id: "lost" }, pairAt("/b", "second")] });
    await writeFile(file, text);
    const config = await loadConfig();
    expect(config.pairs.map((p) => p.localPath)).toEqual(["/a", "/b"]);
    await saveConfig(config);
    const kept = await others();
    expect(kept).toHaveLength(1);
    expect(await readFile(join(dir, kept[0]), "utf8")).toBe(text);
  });

  it("listing a folder twice drops the second one without a copy, as before", async () => {
    await writeFile(file, JSON.stringify(listOf(pairAt("/a"), pairAt("/a", "again"))));
    const config = await loadConfig();
    expect(config.pairs.map((p) => p.id)).toEqual(["pair"]);
    await saveConfig(config);
    expect(await others()).toEqual([]);
  });

  it("saved by an editor that marks UTF-8 reads like any other", async () => {
    await writeFile(file, `\uFEFF${JSON.stringify(listOf(pairAt("/a")))}`);
    expect((await loadConfig()).pairs).toHaveLength(1);
    await saveConfig(listOf(pairAt("/a")));
    expect(await others()).toEqual([]);
  });
});

describe("an engine whose pair list cannot be read", () => {
  let live: LivePair;
  const listFile = (): string => join(live.base, "appdata", "sync", "sync-config.json");

  afterEach(async () => {
    await chmod(listFile(), 0o600).catch(() => {});
    await live.close();
  });

  const running = async (): Promise<string> => {
    const cloud = new FakeCloud();
    cloud.put("from-server.txt", "one");
    live = await LivePair.create(cloud, "two-way");
    await live.save("from-here.txt", "two");
    await live.start();
    await live.idle();
    live.engine.listRetryMs = 50;
    return readFile(listFile(), "utf8");
  };

  it.skipIf(!canLock)("keeps every pair and starts by itself when it can be read again", async () => {
    const text = await running();
    await live.engine.stop();
    await chmod(listFile(), 0o000);
    await live.engine.start();
    expect(live.engine.isRunning()).toBe(false);

    const stranger = { ...live.pair, id: "new", localPath: join(live.base, "new") };
    await mkdir(stranger.localPath);
    await expect(live.engine.addPair(stranger)).rejects.toThrow(/could not read the list of your sync folders/i);
    await expect(live.engine.removePair("pair")).rejects.toThrow(/could not read/i);
    await expect(live.engine.updatePair("pair", { enabled: false })).rejects.toThrow(/could not read/i);
    await expect(live.engine.saveGlobalConfig({ maxConcurrentTransfers: 1 })).rejects.toThrow(/could not read/i);

    await chmod(listFile(), 0o600);
    expect(await readFile(listFile(), "utf8")).toBe(text);
    await until("the engine to start by itself", () => live.engine.isRunning());
    live.cloud.put("later.txt", "three");
    live.engine.syncNow("pair");
    await until("a new file to arrive", async () => (await live.disk())["later.txt"] === "three");
    await live.idle();
    expect(await live.disk()).toEqual({ "from-here.txt": "two", "from-server.txt": "one", "later.txt": "three" });
    expect(live.trashed).toEqual([]);
    expect(live.cloud.trash).toEqual([]);
  });

  it.skipIf(!canLock)("does not start behind the back of a sign-out", async () => {
    await running();
    await live.engine.stop();
    await chmod(listFile(), 0o000);
    await live.engine.start();
    await live.engine.stop();
    await chmod(listFile(), 0o600);
    await sleep(300);
    expect(live.engine.isRunning()).toBe(false);
  });

  it.skipIf(!canLock)("can still pause and resume what is running", async () => {
    const text = await running();
    await chmod(listFile(), 0o000);
    await live.engine.pauseAll();
    expect(live.status()).toBe("paused");
    expect(live.engine.getStatus().globalPaused).toBe(true);
    await live.engine.resumeAll();
    await live.idle();
    expect(live.engine.getStatus().globalPaused).toBe(false);
    await live.engine.pauseAllFor(150);
    expect(live.status()).toBe("paused");
    await until("the short pause to end", () => live.status() !== "paused");
    await chmod(listFile(), 0o600);
    expect(await readFile(listFile(), "utf8")).toBe(text);
  });

  it("starts without pairs from a damaged list, keeps that list, and takes the folder again", async () => {
    await running();
    await live.engine.stop();
    const damaged = (await readFile(listFile(), "utf8")).slice(0, 120);
    await writeFile(listFile(), damaged);
    await live.engine.start();
    expect(live.engine.isRunning()).toBe(true);
    expect(live.engine.getStatus().pairs).toEqual([]);

    await live.engine.addPair({ ...live.pair, id: "again" });
    live.pair.id = "again";
    await live.idle();
    await live.twoMoreCycles();
    expect(await live.disk()).toEqual({ "from-here.txt": "two", "from-server.txt": "one" });
    expect(live.trashed).toEqual([]);
    expect(live.cloud.trash).toEqual([]);
    const beside = (await readdir(join(live.base, "appdata", "sync"))).filter((n) => n.startsWith("sync-config") && n !== "sync-config.json");
    expect(beside).toHaveLength(1);
    expect(await readFile(join(live.base, "appdata", "sync", beside[0]), "utf8")).toBe(damaged);
  });

  it("keeps a pause of everything when a folder is added, and starts that folder on resume", async () => {
    await running();
    await live.engine.pauseAll();
    const localPath = join(live.base, "second");
    await mkdir(localPath);
    await live.engine.addPair({ ...live.pair, id: "second", localPath });
    const paused = live.engine.getStatus();
    expect(paused.globalPaused).toBe(true);
    expect(paused.pairs.map((p: any) => [p.pairId, p.status])).toEqual([["pair", "paused"], ["second", "paused"]]);
    expect(await readdir(localPath)).toEqual([]);

    await live.engine.resumeAll();
    await until("the new folder to fill", async () => (await readdir(localPath)).length === 2);
    expect(live.engine.getStatus().globalPaused).toBe(false);
  });

  it("does not call a folder synced while the server keeps failing, and does again afterwards", async () => {
    await running();
    live.cloud.before.fetchSnapshotFast = () => { throw new Error("HTTP 500"); };
    for (let i = 0; i < 3; i++) {
      expect(live.status()).toBe("idle");
      await live.rt.poller.poll();
      await until("the poll to end", () => !live.rt.poller.polling);
    }
    expect(live.status()).toBe("error");
    expect(live.rt.errorMessage).toMatch(/HTTP 500/);
    delete live.cloud.before.fetchSnapshotFast;
    await live.rt.poller.poll();
    await live.idle();
    expect(live.rt.errorMessage).toBeNull();
  });
});
