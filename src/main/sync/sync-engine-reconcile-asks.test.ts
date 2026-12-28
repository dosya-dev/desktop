// @vitest-environment node
/**
 * Two-way: a mass deletion the full walk finds (files gone while the app was
 * closed, or while the watcher missed them) is asked about, like the one the
 * watcher reports; it used to be held behind a "deletions-held" notice and
 * retried every five minutes with the same answer (sync-engine audit, S3).
 * The other direction, a mass deletion that arrived from the server, is asked
 * about too (S3b).
 *
 * A main-process suite: it runs in the node environment, where node:sqlite
 * (index-db.ts, reached through SyncEngine) stays external. Under the default
 * jsdom/client pipeline vitest 4 refuses to bundle that built-in.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeCloud, LivePair, until } from "./live-pair.testing";

let live: LivePair | null = null;
afterEach(async () => { await live?.close(); live = null; });

async function tenFilesSynced(): Promise<{ cloud: FakeCloud; live: LivePair }> {
  const cloud = new FakeCloud();
  live = await LivePair.create(cloud, "two-way");
  for (let i = 0; i < 10; i++) await live.save(`docs/f${i}.txt`, `file ${i}`);
  await live.start();
  await live.idle();
  expect(cloud.files.size).toBe(10);
  return { cloud, live };
}

describe("two-way: a mass deletion found by the full walk", () => {
  it("asks instead of holding: the pair waits for the answer and nothing is deleted meanwhile", async () => {
    const { cloud, live } = await tenFilesSynced();
    await live.engine.stop();
    for (let i = 0; i < 8; i++) await rm(join(live.root, `docs/f${i}.txt`));
    await live.start();
    await until("the question", () => live.status() === "needs-confirmation");
    expect(live.rt.pendingDeletion.count).toBe(8);
    expect(live.notice("deletions-held")).toBeUndefined();
    expect(cloud.files.size).toBe(10);
    expect(live.rt.watcher.isWatching()).toBe(false);
  });

  it("delete them: the eight go from the cloud, the two stay", async () => {
    const { cloud, live } = await tenFilesSynced();
    await live.engine.stop();
    for (let i = 0; i < 8; i++) await rm(join(live.root, `docs/f${i}.txt`));
    await live.start();
    await until("the question", () => live.status() === "needs-confirmation");
    await live.engine.confirmPendingDeletion(live.pair.id);
    await live.idle();
    expect(Object.keys(cloud.tree()).sort()).toEqual(["docs/f8.txt", "docs/f9.txt"]);
    expect(Object.keys(await live.disk()).sort()).toEqual(["docs/f8.txt", "docs/f9.txt"]);
    expect(live.status()).toBe("idle");
  });

  it("keep them: the cloud copies come back to this disk, and the question is not asked again", async () => {
    const { cloud, live } = await tenFilesSynced();
    await live.engine.stop();
    for (let i = 0; i < 8; i++) await rm(join(live.root, `docs/f${i}.txt`));
    await live.start();
    await until("the question", () => live.status() === "needs-confirmation");
    await live.engine.dismissPendingDeletion(live.pair.id);
    await live.idle();
    expect(cloud.files.size).toBe(10);
    expect(Object.keys(await live.disk()).length).toBe(10);
    expect(live.status()).toBe("idle");
    await live.twoMoreCycles();
    expect(live.status()).toBe("idle");
    expect(cloud.files.size).toBe(10);
  });

  it("under the threshold nothing is asked: the deletion is mirrored", async () => {
    const { cloud, live } = await tenFilesSynced();
    await live.engine.stop();
    await rm(join(live.root, "docs/f0.txt"));
    await rm(join(live.root, "docs/f1.txt"));
    await live.start();
    await live.idle();
    expect(cloud.files.size).toBe(8);
    expect(live.rt.pendingDeletion).toBeNull();
  });

  // Audit S3b: the other direction. Another device (or the web) deleted a
  // large share of the folder; the files are still here. Nothing is removed
  // on the server's say-so: the pair asks, the other way round.
  describe("a mass deletion ON THE SERVER", () => {
    async function eightGoneFromServer(): Promise<{ cloud: FakeCloud; live: LivePair }> {
      const { cloud, live } = await tenFilesSynced();
      await live.engine.stop();
      const docs = cloud.folder("docs").id;
      for (let i = 0; i < 8; i++) cloud.removeId(cloud.find(`f${i}.txt`, docs)!.id);
      expect(cloud.files.size).toBe(2);
      await live.start();
      await until("the question", () => live.status() === "needs-confirmation");
      return { cloud, live };
    }

    it("asks instead of holding behind a notice, and nothing here is removed meanwhile", async () => {
      const { live } = await eightGoneFromServer();
      expect(live.rt.pendingDeletion.count).toBe(8);
      expect(live.rt.pendingDeletion.direction).toBe("remote");
      expect(live.engine.getStatus().pairs[0].pendingDeletion.direction).toBe("remote");
      expect(live.notice("deletions-held")).toBeUndefined();
      expect(Object.keys(await live.disk()).length).toBe(10);
      expect(live.rt.watcher.isWatching()).toBe(false);
      expect(live.log.some((l) => /8 files were deleted in the cloud/.test(l))).toBe(true);
    });

    it("delete them here too: the eight go to the trash, the two stay, nothing is uploaded", async () => {
      const { cloud, live } = await eightGoneFromServer();
      const sends = cloud.calls.filter((c) => c.startsWith("send ")).length;
      await live.engine.confirmPendingDeletion(live.pair.id);
      await live.idle();
      expect(Object.keys(await live.disk()).sort()).toEqual(["docs/f8.txt", "docs/f9.txt"]);
      expect(live.trashed.map((t) => t.split("=")[0]).sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map((i) => `f${i}.txt`));
      expect(cloud.files.size).toBe(2);
      expect(cloud.calls.filter((c) => c.startsWith("send ")).length).toBe(sends);
      expect(live.status()).toBe("idle");
      expect(live.errors()).toEqual([]);
      await live.twoMoreCycles();
      expect(Object.keys(await live.disk()).length).toBe(2);
    });

    it("keep my copies: they go back up to the server, and the question is not asked again", async () => {
      const { cloud, live } = await eightGoneFromServer();
      await live.engine.dismissPendingDeletion(live.pair.id);
      await live.idle();
      expect(Object.keys(await live.disk()).length).toBe(10);
      expect(Object.keys(cloud.tree()).sort()).toEqual(Array.from({ length: 10 }, (_, i) => `docs/f${i}.txt`));
      expect(live.trashed).toEqual([]);
      expect(live.status()).toBe("idle");
      await live.twoMoreCycles();
      expect(live.status()).toBe("idle");
      expect(cloud.files.size).toBe(10);
    });

    it("a file edited here after the server deleted it is kept and sent up as new", async () => {
      const { cloud, live } = await eightGoneFromServer();
      await live.save("docs/f3.txt", "file 3, edited while the question was open");
      await live.engine.confirmPendingDeletion(live.pair.id);
      await live.idle();
      await live.twoMoreCycles();
      expect(Object.keys(await live.disk()).sort()).toEqual(["docs/f3.txt", "docs/f8.txt", "docs/f9.txt"]);
      expect(cloud.tree()["docs/f3.txt"]).toBe("file 3, edited while the question was open");
      expect(cloud.files.size).toBe(3);
      expect(live.log.some((l) => /Kept "docs\/f3.txt" - it changed here after the server deleted it/.test(l))).toBe(true);
      expect(live.status()).toBe("idle");
    });

    it("under the threshold nothing is asked: the deletion is mirrored here", async () => {
      const { cloud, live } = await tenFilesSynced();
      await live.engine.stop();
      const docs = cloud.folder("docs").id;
      cloud.removeId(cloud.find("f0.txt", docs)!.id);
      cloud.removeId(cloud.find("f1.txt", docs)!.id);
      await live.start();
      await live.idle();
      expect(Object.keys(await live.disk()).length).toBe(8);
      expect(live.rt.pendingDeletion).toBeNull();
    });

    it("while the pair runs, a deletion the poller brings is asked about too", async () => {
      const { cloud, live } = await tenFilesSynced();
      const docs = cloud.folder("docs").id;
      for (let i = 0; i < 8; i++) cloud.removeId(cloud.find(`f${i}.txt`, docs)!.id);
      await live.nextPoll().catch(() => {});
      await until("the question", () => live.status() === "needs-confirmation");
      expect(live.rt.pendingDeletion.direction).toBe("remote");
      expect(Object.keys(await live.disk()).length).toBe(10);
      // A full pair plus a poll round: the 5-second default is not enough on
      // a busy CI runner, and this test lost two of its first four runs to it.
    }, 30_000);
  });
});
