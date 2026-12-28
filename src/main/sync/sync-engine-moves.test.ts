// @vitest-environment node
/**
 * Two-way: a file or folder renamed or moved on this computer moves the
 * server copy instead of deleting it and sending the bytes again (sync-engine
 * audit F2/F20; the fuzz harness's F23 races came from the same gap).
 */
import { mkdir, rename, writeFile, copyFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeCloud, LivePair } from "./live-pair.testing";

let live: LivePair | null = null;
afterEach(async () => { await live?.close(); live = null; });

const sends = (cloud: FakeCloud) => cloud.calls.filter((c) => c.startsWith("send ")).length;
// Above RENAME_MIN_SIZE (4 KiB), so a move is worth a hash.
const body = (seed: string) => `${seed} `.repeat(3000);

describe("two-way: moves on this computer", () => {
  it("a file moved into another folder is moved on the server, not sent again", async () => {
    const cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    await live.save("old/report.txt", body("report"));
    await live.start();
    await live.idle();
    const before = cloud.find("report.txt", cloud.folder("old").id)!;
    expect(sends(cloud)).toBe(1);

    await mkdir(join(live.root, "new"), { recursive: true });
    await rename(join(live.root, "old/report.txt"), join(live.root, "new/report.txt"));
    await live.syncNow();
    await live.idle();
    await live.twoMoreCycles();

    expect(sends(cloud)).toBe(1);
    expect(cloud.tree()).toEqual({ "new/report.txt": body("report") });
    expect(cloud.files.get(before.id)?.folderId).toBe(cloud.folder("new").id);
    expect(cloud.trash).toEqual([]);
    expect(live.errors()).toEqual([]);
    expect(live.log.some((l) => /Moved "old\/report.txt" to "new\/report.txt" on the server/.test(l))).toBe(true);
  });

  it("a renamed folder of files moves every server copy and sends nothing", async () => {
    const cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    for (const n of ["a", "b", "c"]) await live.save(`photos/${n}.txt`, body(n));
    await live.start();
    await live.idle();
    expect(sends(cloud)).toBe(3);
    const ids = ["a", "b", "c"].map((n) => cloud.find(`${n}.txt`, cloud.folder("photos").id)!.id).sort();

    await rename(join(live.root, "photos"), join(live.root, "pictures"));
    await live.syncNow();
    await live.idle();
    await live.twoMoreCycles();

    expect(sends(cloud)).toBe(3);
    expect(cloud.tree()).toEqual({ "pictures/a.txt": body("a"), "pictures/b.txt": body("b"), "pictures/c.txt": body("c") });
    expect(["a", "b", "c"].map((n) => cloud.find(`${n}.txt`, cloud.folder("pictures").id)!.id).sort()).toEqual(ids);
    expect(cloud.trash).toEqual([]);
    expect(live.errors()).toEqual([]);
  });

  it("a copy (the old file still here) is uploaded, and nothing is deleted", async () => {
    const cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    await live.save("docs/one.txt", body("one"));
    await live.start();
    await live.idle();

    await copyFile(join(live.root, "docs/one.txt"), join(live.root, "docs/two.txt"));
    await live.syncNow();
    await live.idle();
    await live.twoMoreCycles();

    expect(sends(cloud)).toBe(2);
    expect(cloud.tree()).toEqual({ "docs/one.txt": body("one"), "docs/two.txt": body("one") });
    expect(cloud.trash).toEqual([]);
  });

  it("a file moved here and edited on the other side keeps both: the edit lands at the new path", async () => {
    const cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    await live.save("old/notes.txt", body("notes"));
    await live.start();
    await live.idle();
    const file = cloud.find("notes.txt", cloud.folder("old").id)!;

    // The other device saved a new version on the server; this one moved the file.
    cloud.put("notes.txt", body("notes v2"), { folderId: cloud.folder("old").id });
    await mkdir(join(live.root, "new"), { recursive: true });
    await rename(join(live.root, "old/notes.txt"), join(live.root, "new/notes.txt"));
    await live.syncNow();
    await live.idle();
    await live.twoMoreCycles();

    // No move (the server copy moved on): the old path's new version is fetched
    // and the moved copy is sent as a file of its own. Nothing is lost.
    const tree = cloud.tree();
    expect(tree["new/notes.txt"]).toBe(body("notes"));
    expect(tree["old/notes.txt"]).toBe(body("notes v2"));
    expect((await live.disk())["old/notes.txt"]).toBe(body("notes v2"));
    expect(cloud.files.get(file.id)).toBeDefined();
  });
});
