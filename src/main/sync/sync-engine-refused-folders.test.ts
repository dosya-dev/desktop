// @vitest-environment node
//
// A folder the server does not take (its name is too long, the folder above it
// is locked) costs that folder and nothing else. In an upload pair it used to
// end the run, every time: nothing at all was backed up, and nothing watched.
import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeCloud, LivePair, until } from "./live-pair.testing";
import { MaintenanceError, RateLimitError } from "./remote-client";
import type { SyncMode } from "./types";

vi.setConfig({ testTimeout: 60_000 }); // real folders, watchers and settle times

const UPLOADING: SyncMode[] = ["two-way", "push", "push-safe"];
const LONG = "How we moved the whole archive to the new building without losing a single page of it, and what we would do differently";
const TOO_LONG = `Folder name "${LONG}" is too long (max 100 chars)`;
const AT_THE_FOLDER = `Could not create the folder on the server: ${TOO_LONG}`;

let live: LivePair;
let cloud: FakeCloud;
/** The names the server was asked for one by one. */
let asked: string[];

async function open(mode: SyncMode): Promise<void> {
  cloud = new FakeCloud();
  cloud.refusesFolder = (name) => (name.length > 100 ? { status: 400, error: `Folder name "${name}" is too long (max 100 chars)` } : null);
  asked = [];
  cloud.before.createFolder = (name: string) => { asked.push(name); };
  live = await LivePair.create(cloud, mode);
}
afterEach(async () => { await live.close(); });

/** Path to message of every row on the Sync page. */
const rows = (): Record<string, string> => Object.fromEntries(live.errors().map((e) => [e.filePath, e.error]));
const timesAsked = (name: string): number => asked.filter((n) => n === name).length;

/** Starts the pair and waits until its first run is over, however it ended. */
async function start(): Promise<void> {
  await live.start();
  await until("the first run to end", () => !live.rt.syncing && live.status() !== "syncing");
}

describe("a folder the server does not take", () => {
  it.each(UPLOADING)("%s: costs only that folder, and says why at the folder and at its files", async (mode) => {
    await open(mode);
    await live.save("top.txt", "top");
    await live.save("good/a.txt", "a");
    await live.save("good/deeper/b.txt", "b");
    await live.save(`${LONG}/c.txt`, "c");
    await live.save(`${LONG}/sub/d.txt`, "d");
    await live.save(`${LONG}/sub/deep/e.txt`, "e");
    await start();
    await live.idle();

    expect(cloud.tree()).toEqual({ "good/a.txt": "a", "good/deeper/b.txt": "b", "top.txt": "top" });
    expect(rows()[LONG]).toBe(AT_THE_FOLDER);
    for (const file of [`${LONG}/c.txt`, `${LONG}/sub/d.txt`, `${LONG}/sub/deep/e.txt`]) {
      expect(rows()[file]).toContain("was not created on the server: ");
      expect(rows()[file]).toContain(TOO_LONG);
    }
    // One question for the folder, none for what is below it.
    expect(timesAsked(LONG)).toBe(1);
    expect(asked).not.toContain("sub");
    expect(asked).not.toContain("deep");

    // The pair is awake: the next file is sent as well.
    await live.save("good/later.txt", "later");
    await until("the file saved afterwards", () => "good/later.txt" in cloud.tree());
    await live.idle();
    expect(live.rt.watcher.isWatching()).toBe(true);
  });

  it.each(UPLOADING)("%s: is not asked for again until the user retries", async (mode) => {
    await open(mode);
    await live.save("top.txt", "top");
    await live.save(`${LONG}/c.txt`, "c");
    await start();
    await live.idle();
    await live.twoMoreCycles();
    await live.restart();
    await live.twoMoreCycles();
    expect(timesAsked(LONG)).toBe(1);
    expect(rows()[LONG]).toBe(AT_THE_FOLDER);
    expect(rows()[`${LONG}/c.txt`]).toContain(TOO_LONG);

    cloud.refusesFolder = () => null; // the server takes longer names by now
    await live.engine.retryFileErrors(live.pair.id);
    await until("its file to be sent", () => `${LONG}/c.txt` in cloud.tree());
    await live.idle();
    expect(rows()).toEqual({});
  });

  it.each<SyncMode>(["push", "push-safe"])("%s: every folder is asked for by itself when the batch says nothing about it", async (mode) => {
    await open(mode);
    live.prepare = (engine) => {
      const client = engine.client;
      engine.client = new Proxy(client, { get: (t, key) => (key === "createFoldersBatch" ? async () => new Map() : t[key]) });
    };
    await live.save("a/b/1.txt", "1");
    await live.save("c/2.txt", "2");
    await start();
    await live.idle();

    expect(cloud.tree()).toEqual({ "a/b/1.txt": "1", "c/2.txt": "2" });
    expect(rows()).toEqual({});
  });

  it.each(UPLOADING)("%s: a new one does not hold up what was saved with it", async (mode) => {
    await open(mode);
    await live.save("good/a.txt", "a");
    await start();
    await live.idle();

    await live.save(`${LONG}/sub/d.txt`, "d");
    await live.save("good/b.txt", "b");
    await live.save("fresh/c.txt", "c");
    await until("the other files to be sent", () => "good/b.txt" in cloud.tree() && "fresh/c.txt" in cloud.tree());
    await live.twoMoreCycles();

    expect(cloud.tree()).toEqual({ "fresh/c.txt": "c", "good/a.txt": "a", "good/b.txt": "b" });
    expect(rows()[LONG]).toBe(AT_THE_FOLDER);
    expect(rows()[`${LONG}/sub/d.txt`]).toContain(TOO_LONG);
  });

  it.each(UPLOADING)("%s: syncs under a shorter name, and nothing is said about the old one any more", async (mode) => {
    await open(mode);
    await live.save("top.txt", "top");
    await live.save(`${LONG}/c.txt`, "c");
    await live.save(`${LONG}/sub/d.txt`, "d");
    await start();
    await live.idle();
    expect(rows()[LONG]).toBe(AT_THE_FOLDER);

    await rename(join(live.root, LONG), join(live.root, "The new building"));
    await live.twoMoreCycles();

    expect(cloud.tree()).toEqual({ "The new building/c.txt": "c", "The new building/sub/d.txt": "d", "top.txt": "top" });
    expect(rows()).toEqual({});
  });

  it.each(UPLOADING)("%s: is not mentioned any more once it was removed here", async (mode) => {
    await open(mode);
    await live.save("top.txt", "top");
    await live.save(`${LONG}/c.txt`, "c");
    await start();
    await live.idle();

    await rm(join(live.root, LONG), { recursive: true });
    await live.twoMoreCycles();

    expect(rows()).toEqual({});
    expect(cloud.trash).toEqual([]);
  });

  it.each(UPLOADING)("%s: and its files go up when it is taken after all, however long that took", async (mode) => {
    await open(mode);
    let locked = true;
    cloud.refusesFolder = (name) => (locked && name === "drafts" ? { status: 403, error: "folder_locked" } : null);
    await live.save("top.txt", "top");
    await live.save("project/drafts/a.txt", "a");
    await live.save("project/drafts/old/b.txt", "b");
    await start();
    await live.idle();
    // Nobody can make sense of the bare code.
    expect(rows()["project/drafts"]).toMatch(/^Could not create the folder on the server: .*locked on dosya\.dev$/);
    expect(rows()["project/drafts/a.txt"]).toMatch(/locked on dosya\.dev$/);

    for (let i = 0; i < 3; i++) await live.twoMoreCycles();
    expect(cloud.tree()).toEqual({ "top.txt": "top" });

    locked = false;
    await live.twoMoreCycles();
    expect(cloud.tree()).toEqual({ "project/drafts/a.txt": "a", "project/drafts/old/b.txt": "b", "top.txt": "top" });
    expect(rows()).toEqual({});
  });

  it.each(UPLOADING)("%s: is named at a large file as well", async (mode) => {
    await open(mode);
    await live.save("top.txt", "top");
    await live.save(`${LONG}/film.bin`, "x".repeat(5 * 1024 * 1024 + 1));
    await start();
    await live.idle();

    expect(cloud.tree()).toEqual({ "top.txt": "top" });
    expect(rows()[`${LONG}/film.bin`]).toContain(TOO_LONG);
  });
});

describe("a problem that is not about one folder", () => {
  const PROBLEMS: [string, () => Error, string, RegExp][] = [
    ["signed out", () => new Error("SESSION_EXPIRED"), "error", /^Session expired/],
    ["too many requests", () => new RateLimitError(60_000), "rate-limited", /./],
    ["maintenance", () => new MaintenanceError("desktop", "back soon"), "offline", /maintenance/],
    ["no connection", () => new Error("connect ECONNREFUSED 127.0.0.1:443"), "offline", /^Cannot connect/],
  ];
  for (const [name, problem, status, says] of PROBLEMS) {
    it.each(UPLOADING)(`%s, ${name}: ends the run without a word at the folders`, async (mode) => {
      await open(mode);
      cloud.before.createFoldersBatch = cloud.before.createFolder = () => { throw problem(); };
      await live.save("a/1.txt", "1");
      await live.save("b/2.txt", "2");
      await start();

      expect(live.status()).toBe(status);
      expect(live.rt.errorMessage).toMatch(says);
      expect(rows()).toEqual({});
    });
  }
});
