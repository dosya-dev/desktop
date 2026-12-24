// @vitest-environment node
//
// A folder that is locked on the web is left out of the listing with all that
// is in it. It is not deleted: what is here of it stays as it is, and is in
// step again when the folder is open.
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSyncIndex } from "./config";
import { FakeCloud, LivePair, until } from "./live-pair.testing";
import type { SyncMode } from "./types";

vi.setConfig({ testTimeout: 60_000 }); // real folders, watchers and settle times

const ALL = {
  "d.txt": "four", "e.txt": "five", "f.txt": "six", "g.txt": "seven",
  "other/c.txt": "three", "work/a.txt": "one", "work/deep/b.txt": "two",
};
const KEPT = /^2 files were kept on this computer: their folder is locked on dosya\.dev/;

let live: LivePair;
let cloud: FakeCloud;
let work: string;
afterEach(async () => { await live.close(); });

const start = async (mode: SyncMode, opts: Parameters<typeof LivePair.create>[2] = {}): Promise<void> => {
  cloud = new FakeCloud();
  for (const [relPath, content] of Object.entries(ALL)) cloud.putAt(relPath, content).updatedAt -= 3600;
  work = cloud.find("a.txt", folder("work"))!.folderId;
  live = await LivePair.create(cloud, mode, opts);
  await live.start();
  await live.idle();
  expect(await live.disk()).toEqual(ALL);
  cloud.calls.length = 0;
};
const folder = (name: string): string => [...cloud.folders.values()].find((d) => d.name === name)!.id;
const fetched = (): string[] => cloud.calls.filter((c) => c.startsWith("fetch "));

const nothingHappened = async (files: Record<string, string> = ALL): Promise<void> => {
  expect(live.trashed).toEqual([]);
  expect(await live.disk()).toEqual(files);
  expect(fetched()).toEqual([]);
};

describe.each<SyncMode>(["two-way", "pull"])("%s: a folder that gets locked on the web", (mode) => {
  it("keeps its files, says so, and has them in step again when it is open", async () => {
    await start(mode);
    cloud.locked.add(work);
    await live.nextPoll();
    await nothingHappened();
    await live.fullListing();
    await nothingHappened();
    if (mode === "pull") expect(live.notice("deletions-held")).toMatch(KEPT);
    await live.restart();
    await live.idle();
    await nothingHappened();
    if (mode === "pull") expect(live.notice("deletions-held")).toMatch(KEPT);

    cloud.locked.clear();
    await live.nextPoll();
    await nothingHappened();
    await live.syncNow();
    await nothingHappened();
    expect(live.notice("deletions-held")).toBeUndefined();
    expect(cloud.trash).toEqual([]);

    cloud.put("a.txt", "one, once more", { folderId: work });
    await until("the new version", async () => (await live.disk())["work/a.txt"] === "one, once more");
  });

  it("keeps them when it is opened while the app is closed", async () => {
    await start(mode);
    cloud.locked.add(work);
    await live.fullListing();
    await live.engine.stop();
    cloud.locked.clear();
    await live.start();
    await live.idle();
    await live.syncNow();
    await nothingHappened();
  });

  it("removes what was deleted in it when it is open again, and nothing else", async () => {
    await start(mode);
    cloud.locked.add(work);
    await live.fullListing();
    cloud.removeId(cloud.find("a.txt", work)!.id);
    await live.fullListing();
    await nothingHappened();
    cloud.locked.clear();
    await live.nextPoll();
    await live.syncNow();
    expect(live.trashed).toEqual(["a.txt=one"]);
    expect((await live.disk())["work/deep/b.txt"]).toBe("two");
  });

  it("removes its files when the locked folder is deleted", async () => {
    await start(mode);
    cloud.locked.add(work);
    await live.fullListing();
    cloud.removeFolder(work);
    await live.nextPoll();
    await live.syncNow();
    expect(live.trashed.sort()).toEqual(["a.txt=one", "b.txt=two"]);
  });

  it("still removes what is deleted elsewhere", async () => {
    await start(mode);
    cloud.locked.add(work);
    await live.fullListing();
    cloud.removeFolder(folder("other"));
    cloud.remove("d.txt");
    await live.nextPoll();
    await live.fullListing();
    expect(live.trashed.sort()).toEqual(["c.txt=three", "d.txt=four"]);
    expect(Object.keys(await live.disk())).toEqual(["e.txt", "f.txt", "g.txt", "work/a.txt", "work/deep/b.txt"]);
  });

  it("goes along when it was renamed while it was locked", async () => {
    await start(mode);
    cloud.locked.add(work);
    await live.fullListing();
    cloud.folders.get(work)!.name = "jobs";
    await live.nextPoll();
    await nothingHappened();
    cloud.locked.clear();
    await live.nextPoll();
    await live.syncNow();
    const { "work/a.txt": a, "work/deep/b.txt": b, ...rest } = ALL;
    await nothingHappened({ ...rest, "jobs/a.txt": a, "jobs/deep/b.txt": b });
    expect(Object.keys(cloud.tree())).toContain("jobs/deep/b.txt");
  });

  it("keeps the files of a folder in it that stays locked when the outer one is open", async () => {
    await start(mode);
    cloud.locked.add(work);
    cloud.locked.add(folder("deep"));
    await live.fullListing();
    cloud.locked.delete(work);
    await live.nextPoll();
    await live.fullListing();
    await live.syncNow();
    await nothingHappened();
    expect(live.notice("deletions-held")).toMatch(/^1 file were kept|^1 file was kept/);
  });

  it("keeps everything while the synced folder itself is locked, and after", async () => {
    await start(mode);
    cloud.locked.add("root");
    await live.nextPoll();
    await live.fullListing();
    await nothingHappened();
    cloud.locked.clear();
    await live.nextPoll();
    await live.syncNow();
    await nothingHappened();
  });

  it("keeps them when the listing after the opening does not come through", async () => {
    await start(mode);
    cloud.locked.add(work);
    await live.fullListing();
    cloud.locked.clear();
    let failed = 0;
    cloud.before.fetchSnapshotFast = (since?: number) => {
      if (since || failed === 3) return;
      failed++;
      throw new Error("Snapshot failed");
    };
    for (let i = 0; i < 3; i++) await live.nextPoll();
    expect(failed).toBe(3);
    await live.syncNow();
    await nothingHappened();
  });

  it("keeps them in every pair of the same server folder", async () => {
    await start(mode, { others: [{}], pair: { pollIntervalMs: 60_000 } });
    const other = live.engine.runtimes.get("other-1");
    const elsewhere = join(live.base, "other-1");
    await until("the other pair to be idle", () => other.status === "idle" && !other.syncing);
    cloud.calls.length = 0;
    cloud.locked.add(work);
    await live.fullListing(other);
    await live.fullListing();
    cloud.locked.clear();
    await live.nextPoll(other); // the first to see it open
    await live.nextPoll();
    await live.syncNow();
    live.engine.syncNow("other-1");
    await until("the other pair to be idle", () => other.status === "idle" && !other.syncing);
    await nothingHappened();
    await rm(elsewhere, { recursive: true });
  });
});

describe.each<SyncMode>(["two-way", "pull", "pull-safe"])("%s: what others did in it meanwhile", (mode) => {
  it("arrives with the first poll that finds the folder open", async () => {
    await start(mode);
    cloud.locked.add(work);
    await live.fullListing();
    cloud.put("a.txt", "one, edited", { folderId: work }).updatedAt -= 600;
    cloud.put("new.txt", "new", { folderId: work }).updatedAt -= 600;
    await live.nextPoll();
    await nothingHappened();
    cloud.locked.clear();
    await live.nextPoll();
    expect(await live.disk()).toEqual({ ...ALL, "work/a.txt": "one, edited", "work/new.txt": "new" });
    expect(live.trashed).toEqual([]);
    expect(live.conflicts()).toEqual([]);
    expect(live.errors()).toEqual([]);
  });
});

describe("a two-way pair", () => {
  it("sends what was saved in the locked folder once it is open, and into that folder", async () => {
    await start("two-way");
    cloud.locked.add(work);
    await live.fullListing();
    await live.save("work/mine.txt", "mine");
    await live.idle();
    await live.syncNow();
    expect(cloud.tree()).toEqual(ALL);
    cloud.locked.clear();
    await live.nextPoll();
    await live.syncNow();
    expect(cloud.tree()).toEqual({ ...ALL, "work/mine.txt": "mine" });
    expect([...cloud.folders.values()].filter((d) => d.name === "work")).toHaveLength(1);
    expect(live.trashed).toEqual([]);
  });

  it("that only downloaded before keeps the files of a locked folder too", async () => {
    await start("pull");
    cloud.locked.add(work);
    await live.fullListing();
    live.pair.syncMode = "two-way";
    await live.restart();
    await live.idle();
    await live.syncNow();
    await nothingHappened();
    expect(cloud.tree()).toEqual(ALL);
    expect([...cloud.folders.values()].filter((d) => d.name === "work")).toHaveLength(1);
    cloud.locked.clear();
    await live.nextPoll();
    await live.syncNow();
    await nothingHappened();
    expect(cloud.tree()).toEqual(ALL);
  });
});

describe("a pull pair", () => {
  it("leaves a file that is listed again while others are being removed", async () => {
    await start("pull");
    const back = cloud.find("e.txt")!;
    cloud.remove("d.txt");
    cloud.remove("e.txt");
    const remove = live.engine.removeLocalFile.bind(live.engine);
    live.engine.removeLocalFile = async (rt: any, abs: string) => {
      if (!cloud.files.has(back.id)) { // the next poll finds it restored
        cloud.restore(back);
        await live.rt.poller.fetchSnapshot();
      }
      return remove(rt, abs);
    };
    await live.fullListing();
    expect(live.trashed).toEqual(["d.txt=four"]);
    expect((await live.disk())["e.txt"]).toBe("five");
  });

  it("knows the files of a locked folder by the folder, not by the path they have on the server", async () => {
    await start("pull");
    await live.save("work/a.txt", "one, my edit"); // so it stays when the folder is renamed
    cloud.folders.get(work)!.name = "jobs";
    await live.nextPoll();
    cloud.locked.add(work);
    await live.fullListing();
    expect(live.trashed).toEqual([]);
    expect(await live.disk()).toMatchObject({ "work/a.txt": "one, my edit", "jobs/deep/b.txt": "two" });
    expect(live.notice("deletions-held")).toMatch(KEPT);
    expect(live.log.filter((l) => l.startsWith("Kept"))).toEqual([]);
  });

  it("keeps what may be in a locked folder when an older version did not write down where that is", async () => {
    await start("pull");
    cloud.locked.add(work);
    await live.nextPoll(); // the folder is gone from the listing, its files are not yet
    await live.engine.stop();
    openSyncIndex().deleteMeta(`remote_withheld:${live.pair.id}`);
    await live.start();
    await live.idle();
    await live.fullListing();
    await nothingHappened();
    expect(live.notice("deletions-held")).toMatch(KEPT);

    // The doubt is about those files alone.
    cloud.removeFolder(folder("other"));
    await live.fullListing();
    expect(live.trashed).toEqual(["c.txt=three"]);
    cloud.locked.clear();
    await live.nextPoll();
    await live.syncNow();
    expect(live.trashed).toEqual(["c.txt=three"]);
    expect(live.notice("deletions-held")).toBeUndefined();
  });
});
