// @vitest-environment node
/**
 * Two-way: a burst of new small files takes the manifest route (one manifest
 * request, direct PUTs, one commit) instead of one streaming request per file
 * (sync-engine audit F16). A handful still goes one-shot, and whatever the
 * route hands back is sent through the ordinary door.
 */
import { afterEach, describe, expect, it } from "vitest";
import { FakeCloud, LivePair } from "./live-pair.testing";

let live: LivePair | null = null;
afterEach(async () => { await live?.close(); live = null; });

const sends = (cloud: FakeCloud) => cloud.calls.filter((c) => c.startsWith("send ")).length;
const offers = (cloud: FakeCloud) => cloud.calls.filter((c) => c.startsWith("offer "));
const commits = (cloud: FakeCloud) => cloud.calls.filter((c) => c.startsWith("commit "));
const names = (n: number) => Array.from({ length: n }, (_, i) => `f${String(i).padStart(2, "0")}.txt`);

describe("two-way: new small files in bulk", () => {
  it("eight or more new files go through one manifest and one commit, not one send each", async () => {
    const cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    const files = names(12);
    for (const n of files) await live.save(`docs/${n}`, `body of ${n}`);
    await live.start();
    await live.idle();
    await live.twoMoreCycles();

    expect(sends(cloud)).toBe(0);
    expect(offers(cloud)).toHaveLength(1);
    expect(offers(cloud)[0].slice("offer ".length).split(", ").sort()).toEqual(files);
    expect(commits(cloud)).toHaveLength(1);
    expect(cloud.tree()).toEqual(Object.fromEntries(files.map((n) => [`docs/${n}`, `body of ${n}`])));
    expect(live.errors()).toEqual([]);
    // Every file has its row: the next cycles planned nothing.
    expect(cloud.calls.filter((c) => c.startsWith("offer ") || c.startsWith("send ")).length).toBe(1);
  });

  it("a handful of new files still goes one-shot", async () => {
    const cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    for (const n of names(3)) await live.save(n, `body of ${n}`);
    await live.start();
    await live.idle();

    expect(offers(cloud)).toEqual([]);
    expect(sends(cloud)).toBe(3);
    expect(cloud.tree()).toEqual(Object.fromEntries(names(3).map((n) => [n, `body of ${n}`])));
    expect(live.errors()).toEqual([]);
  });

  it("a file the manifest skipped is verified and sent through the update door", async () => {
    const cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    const fresh = names(9);
    for (const n of fresh) await live.save(n, `body of ${n}`);
    // Between the listing and the manifest, someone puts a file of the same
    // name and size, but other bytes, in that folder: the server signs no URL
    // for it, and a skip proves only a name and a size.
    cloud.before.requestManifest = () => { cloud.put("f03.txt", "BODY OF f03.txt"); };
    await live.start();
    await live.idle();
    await live.twoMoreCycles();

    expect(offers(cloud)).toHaveLength(1);
    expect(offers(cloud)[0].slice("offer ".length).split(", ").sort()).toEqual(fresh);
    expect(commits(cloud)[0].slice("commit ".length).split(", ").sort()).toEqual(fresh.filter((n) => n !== "f03.txt"));
    expect(cloud.calls.filter((c) => c.startsWith("send "))).toEqual(["send f03.txt"]);
    expect(cloud.tree()).toEqual(Object.fromEntries(fresh.map((n) => [n, `body of ${n}`])));
    expect(cloud.find("f03.txt")!.version).toBe(2);
    expect(live.errors()).toEqual([]);
    expect(live.log.some((l) => /"f03.txt" has the same name and size as a file already on the server but not the same content/.test(l))).toBe(true);
  });
});
