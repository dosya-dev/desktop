// @vitest-environment node
//
// A download-only pair, and somebody renames or moves something on the server.
// The file that is here already goes along. It used to be fetched again under
// its new name, and the old one stayed here for ever, known to nobody.
import { writeFileSync } from "node:fs";
import { chmod, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type CloudFile, FakeCloud, LivePair, until } from "./live-pair.testing";
import type { SyncMode } from "./types";

vi.setConfig({ testTimeout: 60_000 }); // real folders, watchers and settle times

const ALL = { "a.txt": "one", "b.txt": "two", "c.txt": "three", "work/d.txt": "four", "work/deep/e.txt": "five" };

let live: LivePair;
let cloud: FakeCloud;
afterEach(async () => { await live.close(); });

const file = (relPath: string): CloudFile => [...cloud.files.values()].find((f) => [cloud.pathOf(f.folderId), f.name].filter(Boolean).join("/") === relPath)!;
const folder = (relPath: string): string => [...cloud.folders.keys()].find((id) => cloud.pathOf(id) === relPath)!;
const fetched = (): string[] => cloud.calls.filter((c) => c.startsWith("fetch "));
const renameFile = (relPath: string, name: string): Promise<void> => cloud.client().renameFile(file(relPath).id, name);
const renameFolder = (relPath: string, name: string): void => { cloud.folders.get(folder(relPath))!.name = name; };

const begin = async (mode: SyncMode, files: Record<string, string> = ALL, opts: Parameters<typeof LivePair.create>[2] = {}): Promise<void> => {
  cloud = new FakeCloud();
  for (const [relPath, content] of Object.entries(files)) cloud.putAt(relPath, content).updatedAt -= 3600;
  live = await LivePair.create(cloud, mode, opts);
  await live.start();
  await live.idle();
  expect(await live.disk()).toEqual(files);
  cloud.calls.length = 0;
};

describe.each<SyncMode>(["pull", "pull-safe", "two-way"])("%s: a rename within the same second as the last change", (mode) => {
  it("is noticed by the next poll", async () => {
    await begin(mode);
    // A server clock that is ahead: every poll of this test lists the file.
    const { updatedAt } = Object.assign(cloud.put("a.txt", "one, once more"), { updatedAt: Math.floor(Date.now() / 1000) + 60 });
    await until("the new version", async () => (await live.disk())["a.txt"] === "one, once more");
    await live.idle();
    cloud.calls.length = 0;
    await renameFile("a.txt", "z.txt");
    file("z.txt").updatedAt = updatedAt;
    await until("the new name", async () => "z.txt" in await live.disk());
    await live.idle();
    expect(await live.disk()).toEqual({ "b.txt": "two", "c.txt": "three", "work/d.txt": "four", "work/deep/e.txt": "five", "z.txt": "one, once more" });
    expect(fetched()).toEqual([]);
    expect(live.trashed).toEqual([]);
    expect(cloud.trash).toEqual([]);
  });
});

describe("two-way: a rename on the server", () => {
  it.each([["before it is found", false], ["in the moment of the renaming", true]])("still sends an edit of the same length that is saved %s", async (_when, late) => {
    await begin("two-way");
    const edit = (): Promise<void> => live.save("a.txt", "ONE");
    let saved = false;
    if (late) {
      const refusal = live.engine.sensitiveWriteRefusal.bind(live.engine);
      live.engine.sensitiveWriteRefusal = (rt: unknown, relPath: string, isDirectory: boolean) => {
        if (relPath === "z.txt" && !saved) { saved = true; writeFileSync(join(live.root, "a.txt"), "ONE"); }
        return refusal(rt, relPath, isDirectory);
      };
    } else {
      live.rt.watcher.stop(); // the listing brings the rename before the edit is noticed
      await edit();
    }
    await renameFile("a.txt", "z.txt");
    await live.nextPoll();
    await live.syncNow();
    await live.syncNow();
    if (late) expect(saved).toBe(true);
    expect((await live.disk())["z.txt"]).toBe("ONE");
    expect(cloud.tree()["z.txt"]).toBe("ONE");
  });
});

describe.each<SyncMode>(["pull", "pull-safe"])("%s: a rename on the server", (mode) => {
  const start = (files?: Record<string, string>, opts?: Parameters<typeof LivePair.create>[2]): Promise<void> => begin(mode, files, opts);
  /** The files here now, when nothing had to be fetched and nothing was removed. */
  const goneAlong = async (): Promise<Record<string, string>> => {
    expect(fetched()).toEqual([]);
    expect(live.trashed).toEqual([]);
    expect(live.errors()).toEqual([]);
    expect(live.conflicts()).toEqual([]);
    return live.disk();
  };

  it("renames the file here, and knows it from then on", async () => {
    await start();
    const before = await stat(join(live.root, "a.txt"));
    await renameFile("a.txt", "z.txt");
    await live.nextPoll();
    expect(await goneAlong()).toEqual({ "b.txt": "two", "c.txt": "three", "work/d.txt": "four", "work/deep/e.txt": "five", "z.txt": "one" });
    expect((await stat(join(live.root, "z.txt"))).mtimeMs).toBe(before.mtimeMs);
    await live.fullListing();
    await live.restart();
    await live.syncNow();
    await goneAlong();
    cloud.put("z.txt", "one, once more");
    await live.nextPoll();
    expect((await live.disk())["z.txt"]).toBe("one, once more");
  });

  it("moves it to the folder it is in now", async () => {
    await start();
    await cloud.client().moveFile(file("a.txt").id, folder("work/deep"));
    await cloud.client().moveFile(file("work/d.txt").id, cloud.folder("new").id);
    await live.nextPoll();
    expect(await goneAlong()).toEqual({ "b.txt": "two", "c.txt": "three", "new/d.txt": "four", "work/deep/a.txt": "one", "work/deep/e.txt": "five" });
  });

  it("finds one it missed with the next full listing", async () => {
    await start();
    const { updatedAt } = file("a.txt");
    await renameFile("a.txt", "z.txt");
    file("z.txt").updatedAt = updatedAt;
    await live.fullListing();
    expect(Object.keys(await goneAlong())).toEqual(["b.txt", "c.txt", "work/d.txt", "work/deep/e.txt", "z.txt"]);
  });

  it("renames a folder with all that is in it, with the next poll", async () => {
    await start();
    renameFolder("work", "jobs");
    await live.nextPoll();
    expect(await goneAlong()).toEqual({ "a.txt": "one", "b.txt": "two", "c.txt": "three", "jobs/d.txt": "four", "jobs/deep/e.txt": "five" });
    await live.restart();
    await live.syncNow();
    await goneAlong();
  });

  it("catches up with one from before", async () => {
    await start();
    await live.engine.stop();
    renameFolder("work", "jobs");
    // An older version took the new name into its listing and left the files.
    live.prepare = (engine) => { engine.renameLikeServer = async () => "kept"; };
    await live.start();
    await live.idle();
    expect((await live.disk())["work/d.txt"]).toBe("four");
    live.prepare = () => {};
    await live.restart();
    await live.idle();
    expect(Object.keys(await goneAlong())).toEqual(["a.txt", "b.txt", "c.txt", "jobs/d.txt", "jobs/deep/e.txt"]);
  });

  it("takes the new version too when the file was changed as well", async () => {
    await start();
    await renameFile("a.txt", "z.txt");
    cloud.put("z.txt", "one, edited");
    await live.nextPoll();
    expect(await live.disk()).toEqual({ "b.txt": "two", "c.txt": "three", "work/d.txt": "four", "work/deep/e.txt": "five", "z.txt": "one, edited" });
    expect(live.trashed).toEqual([]);
  });

  it("leaves a file that was edited here where it is", async () => {
    await start();
    await live.save("a.txt", "one, my edit");
    await live.save("work/d.txt", "four, my edit");
    await renameFile("a.txt", "z.txt");
    renameFolder("work", "jobs");
    await live.nextPoll();
    await live.syncNow();
    expect(await live.disk()).toEqual({
      "a.txt": "one, my edit", "b.txt": "two", "c.txt": "three", "jobs/deep/e.txt": "five", "work/d.txt": "four, my edit", "z.txt": "one",
    });
    expect(live.trashed).toEqual([]);
    expect(fetched()).toEqual(["fetch z.txt"]);
  });

  it("never takes an edit for the synced file when it is saved in the moment of the renaming", async () => {
    await start();
    const look = live.engine.statOrNull.bind(live.engine);
    live.engine.statOrNull = async (abs: string) => {
      const found = await look(abs);
      if (found && abs.endsWith("a.txt")) { live.engine.statOrNull = look; await live.save("a.txt", "ONE"); }
      return found;
    };
    await renameFile("a.txt", "z.txt");
    await live.nextPoll();
    expect((await live.disk())["z.txt"]).toBe("ONE");
    cloud.put("z.txt", "one, their edit");
    await live.nextPoll();
    const disk = await live.disk();
    expect(disk["z.txt"]).toBe("one, their edit");
    expect(Object.values(disk)).toContain("ONE");
    expect(live.trashed).toEqual([]);
  });

  it("does not bring back what was removed or put elsewhere here", async () => {
    await start();
    await rm(join(live.root, "work/d.txt"));
    await rename(join(live.root, "work/deep/e.txt"), join(live.root, "mine.txt"));
    renameFolder("work", "jobs");
    await live.nextPoll();
    await live.syncNow();
    expect(await goneAlong()).toEqual({ "a.txt": "one", "b.txt": "two", "c.txt": "three", "mine.txt": "five" });
    expect(await readdir(live.root)).not.toContain("jobs");
  });

  it("knows the files when the folder was renamed here by hand as well", async () => {
    await start();
    await rename(join(live.root, "work"), join(live.root, "jobs"));
    renameFolder("work", "jobs");
    await live.nextPoll();
    await goneAlong();
    cloud.put("d.txt", "four, edited", { folderId: folder("jobs") });
    await live.nextPoll();
    expect(await live.disk()).toEqual({ "a.txt": "one", "b.txt": "two", "c.txt": "three", "jobs/d.txt": "four, edited", "jobs/deep/e.txt": "five" });
    expect(live.conflicts()).toEqual([]);
    expect(live.trashed).toEqual([]);
  });

  it("never takes the place of another file here", async () => {
    await start();
    await live.save("z.txt", "only here");
    await live.save("jobs/d.txt", "only here too");
    await renameFile("a.txt", "z.txt");
    renameFolder("work", "jobs");
    await live.nextPoll();
    await live.syncNow();
    const disk = await live.disk();
    expect(disk).toMatchObject({ "z.txt": "one", "jobs/d.txt": "only here too", "jobs/deep/e.txt": "five", "work/d.txt": "four" });
    expect(Object.values(disk).sort()).toEqual(["five", "four", "one", "only here", "only here too", "three", "two"]);
    expect(live.trashed).toEqual([]);
  });

  it("follows names that are passed on from file to file", async () => {
    await start();
    await renameFile("c.txt", "d.txt");
    await renameFile("b.txt", "c.txt");
    await renameFile("a.txt", "b.txt");
    cloud.put("a.txt", "a new one");
    await live.nextPoll();
    expect(await live.disk()).toEqual({
      "a.txt": "a new one", "b.txt": "one", "c.txt": "two", "d.txt": "three", "work/d.txt": "four", "work/deep/e.txt": "five",
    });
    expect(fetched()).toEqual(["fetch a.txt"]);
    expect(live.trashed).toEqual([]);
  });

  it("does so for a long row of them without trying each again and again", async () => {
    const name = (n: number): string => `img-${String(n).padStart(3, "0")}.txt`;
    await start(Object.fromEntries(Array.from({ length: 120 }, (_, i) => [name(i), `picture ${i}`])));
    let tries = 0;
    const one = live.engine.renameLikeServer.bind(live.engine);
    live.engine.renameLikeServer = (...args: unknown[]) => { tries++; return one(...args); };
    for (let i = 119; i >= 0; i--) await renameFile(name(i), name(i + 1));
    await live.nextPoll();
    expect(await goneAlong()).toEqual(Object.fromEntries(Array.from({ length: 120 }, (_, i) => [name(i + 1), `picture ${i}`])));
    expect(tries).toBeLessThanOrEqual(240);
    expect(live.log.filter((l) => l.includes("renamed or moved"))).toHaveLength(1);
  });

  it("loses nothing when two files swap their names", async () => {
    await start();
    const [a, b] = [file("a.txt"), file("b.txt")];
    await cloud.client().renameFile(a.id, "b.txt");
    await cloud.client().renameFile(b.id, "a.txt");
    await live.nextPoll();
    await live.syncNow();
    expect(await live.disk()).toMatchObject({ "a.txt": "two", "b.txt": "one" });
    expect(live.trashed).toEqual([]);
  });

  it("changes the spelling of a name", async () => {
    await start();
    await renameFile("a.txt", "A.txt");
    await live.nextPoll();
    expect(Object.keys(await goneAlong())).toEqual(["A.txt", "b.txt", "c.txt", "work/d.txt", "work/deep/e.txt"]);
  });

  it("leaves a file that gets a name this pair leaves out", async () => {
    await start(ALL, { pair: { excludedPatterns: ["*.tmp", "private/"] } });
    await renameFile("a.txt", "a.tmp");
    renameFolder("work", "private");
    await live.nextPoll();
    await live.syncNow();
    expect(await goneAlong()).toEqual(ALL);
  });

  // A folder nothing can be moved out of, as with a file that is open on Windows.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("waits when the file cannot be moved for now", async () => {
    await start();
    await chmod(join(live.root, "work"), 0o555);
    try {
      await cloud.client().moveFile(file("work/d.txt").id, "root");
      await live.nextPoll();
      expect(await goneAlong()).toEqual(ALL);
      expect(live.log.filter((l) => l.startsWith("1 file could not be renamed here yet"))).toHaveLength(1);
      await live.fullListing();
      expect(await goneAlong()).toEqual(ALL);
    } finally {
      await chmod(join(live.root, "work"), 0o755);
    }
    await live.fullListing();
    expect(await goneAlong()).toEqual({ "a.txt": "one", "b.txt": "two", "c.txt": "three", "d.txt": "four", "work/deep/e.txt": "five" });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("fetches a new version even then", async () => {
    await start();
    await chmod(join(live.root, "work"), 0o555);
    try {
      await cloud.client().moveFile(file("work/d.txt").id, "root");
      cloud.put("d.txt", "four, edited");
      await live.nextPoll();
      expect(await live.disk()).toEqual({ ...ALL, "d.txt": "four, edited" });
    } finally {
      await chmod(join(live.root, "work"), 0o755);
    }
  });

  it("asks for no room for a file that is here already", async () => {
    await start();
    const asked: number[] = [];
    live.engine.ensureDiskSpace = async (_path: string, bytes: number) => { asked.push(bytes); };
    await renameFile("a.txt", "z.txt");
    await live.nextPoll();
    await goneAlong();
    expect(asked.every((n) => n === 0)).toBe(true);
  });

  it("compares by its content a file that lost its date on the way", async () => {
    await start();
    await renameFile("a.txt", "z.txt");
    // The app was closed between the move and the note of it.
    await rename(join(live.root, "a.txt"), join(live.root, "z.txt"));
    await utimes(join(live.root, "z.txt"), new Date(), new Date());
    await live.nextPoll();
    expect(Object.keys(await goneAlong())).toEqual(["b.txt", "c.txt", "work/d.txt", "work/deep/e.txt", "z.txt"]);
  });
});
