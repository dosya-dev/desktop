// @vitest-environment node
/**
 * Two-way: a file whose date changed but whose bytes did not (a photo manager
 * touching the parent, `cp -p`, an archive extraction, a restore) used to be
 * uploaded again in full (sync-engine audit, F21). It is hashed first now, and
 * the new date is recorded when the bytes are the ones already on the server.
 */
import { chmod, mkdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeCloud, LivePair } from "./live-pair.testing";

let live: LivePair | null = null;
afterEach(async () => { await live?.close(); live = null; });

const sends = (cloud: FakeCloud) => cloud.calls.filter((c) => c.startsWith("send ")).length;

describe("two-way: a new date on unchanged bytes", () => {
  it("uploads nothing and records the new date", async () => {
    const cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    await live.save("docs/report.txt", "the same bytes");
    await live.start();
    await live.idle();
    expect(sends(cloud)).toBe(1);
    const before = cloud.find("report.txt", cloud.folder("docs").id)!;

    const abs = join(live.root, "docs/report.txt");
    const later = new Date(Date.now() + 60_000);
    await utimes(abs, later, later);
    await live.syncNow();
    await live.idle();

    expect(sends(cloud)).toBe(1);
    expect(cloud.find("report.txt", cloud.folder("docs").id)!.version).toBe(before.version);
    const row = live.engine.index.getFileByPath(live.pair.id, "docs/report.txt")!;
    expect(row.localMtimeMs).toBe((await stat(abs)).mtimeMs);
    expect(live.errors()).toEqual([]);
    expect(live.log.some((l) => /new date but the same content/.test(l))).toBe(true);
  });

  it("still uploads an edit that kept the size", async () => {
    const cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    await live.save("docs/report.txt", "the same bytes");
    await live.start();
    await live.idle();
    const abs = join(live.root, "docs/report.txt");
    await writeFile(abs, "the SAME bytes");
    await live.syncNow();
    await live.idle();
    expect(sends(cloud)).toBe(2);
    expect(cloud.tree()["docs/report.txt"]).toBe("the SAME bytes");
  });
});

describe("two-way: after a cycle", () => {
  it("leaves no status text behind once idle (F3)", async () => {
    const cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    await live.start();
    await live.idle();
    cloud.putAt("docs/from-web.txt", "from the web");
    await live.syncNow();
    await live.idle();
    expect(await live.disk()).toEqual({ "docs/from-web.txt": "from the web" });
    expect(live.status()).toBe("idle");
    expect(live.rt.statusText).toBe("");
  });

  it("forgets a failed upload whose file was deleted before a retry (F26)", async () => {
    const cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    await live.start();
    await live.idle();
    cloud.before.uploadFile = () => { throw new Error("Upload failed: HTTP 500"); };
    await live.save("docs/doomed.txt", "never arrives");
    await live.syncNow();
    await live.idle();
    expect(live.errors().map((e) => e.filePath)).toEqual(["docs/doomed.txt"]);

    delete cloud.before.uploadFile;
    await rm(join(live.root, "docs/doomed.txt"));
    await live.syncNow();
    await live.idle();
    expect(live.errors()).toEqual([]);
    expect(cloud.tree()).toEqual({});
    expect(live.log.some((l) => /whose file no longer exists/.test(l))).toBe(true);
  });
});

describe("two-way: upload order", () => {
  it("sends small files first and keeps large ones to one slot while they wait (F15)", async () => {
    const cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    live.config = { maxConcurrentTransfers: 2 };
    const big = Buffer.alloc(9 * 1024 * 1024, 7).toString("latin1");
    await live.save("a-big1.bin", big);
    await live.save("a-big2.bin", big);
    await live.save("a-big3.bin", big);
    await live.save("z-small.txt", "tiny");
    cloud.before.uploadFile = async (abs: string) => { if (abs.endsWith(".bin")) await new Promise((r) => setTimeout(r, 400)); };
    await live.start();
    await live.idle();

    const sends = cloud.calls.filter((c) => c.startsWith("send "));
    expect(sends).toHaveLength(4);
    expect(sends.indexOf("send z-small.txt")).toBeLessThanOrEqual(1);
    expect(Object.keys(cloud.tree()).sort()).toEqual(["a-big1.bin", "a-big2.bin", "a-big3.bin", "z-small.txt"]);
    expect(live.errors()).toEqual([]);
  });
});

describe("two-way: a file the block list applies to", () => {
  it("gets its hash and its chunk list from the one read after the upload (F4)", async () => {
    const cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    const bytes = Buffer.alloc(9 * 1024 * 1024);
    let s = 99 >>> 0;
    for (let i = 0; i < bytes.length; i++) { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; bytes[i] = s & 0xff; }
    await mkdir(join(live.root, "big"), { recursive: true });
    await writeFile(join(live.root, "big/clip.bin"), bytes);
    await live.start();
    await live.idle();

    const row = live.engine.index.getFileByPath(live.pair.id, "big/clip.bin")!;
    expect(row.contentHash).toBe(createHash("md5").update(bytes).digest("hex"));
    const blocks = live.engine.index.getBlocks(live.pair.id, row.remoteId);
    expect(blocks.length).toBeGreaterThan(1);
    expect(blocks.reduce((n: number, b: { size: number }) => n + b.size, 0)).toBe(bytes.length);
    // Recorded in the hash pass, not left for the background queue.
    expect(live.engine.blockQueue.size).toBe(0);
  });
});

describe.each(["two-way", "push"] as const)("%s: an edit that put the old date back", (mode) => {
  it("is caught by the change time and uploaded (F6)", async () => {
    const cloud = new FakeCloud();
    live = await LivePair.create(cloud, mode);
    await live.save("notes/plan.txt", "version one");
    const abs = join(live.root, "notes/plan.txt");
    const dated = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000); // whole seconds: utimes puts it back exactly
    await utimes(abs, dated, dated);
    await live.start();
    await live.idle();
    expect(cloud.tree()).toEqual({ "notes/plan.txt": "version one" });

    // Same length, same date: only the bytes (and the kernel's ctime) differ.
    await new Promise((r) => setTimeout(r, 20));
    await writeFile(abs, "version two");
    await utimes(abs, dated, dated);
    expect((await stat(abs)).mtimeMs).toBe(dated.getTime());
    await live.syncNow();
    await live.idle();

    expect(cloud.tree()).toEqual({ "notes/plan.txt": "version two" });
    expect(live.errors()).toEqual([]);
  });

  it("a changed attribute alone costs one hash and sends nothing", async () => {
    const cloud = new FakeCloud();
    live = await LivePair.create(cloud, mode);
    await live.save("notes/plan.txt", "version one");
    await live.start();
    await live.idle();
    const sent = cloud.calls.filter((c) => c.startsWith("send ")).length;

    const abs = join(live.root, "notes/plan.txt");
    const was = await stat(abs);
    await new Promise((r) => setTimeout(r, 20));
    await chmod(abs, 0o600); // moves ctime, nothing else
    expect((await stat(abs)).ctimeMs).not.toBe(was.ctimeMs);
    await live.syncNow();
    await live.idle();

    expect(cloud.calls.filter((c) => c.startsWith("send ")).length).toBe(sent);
    expect(cloud.find("plan.txt", cloud.folder("notes").id)!.version).toBe(1);
    const row = live.engine.index.getFileByPath(live.pair.id, "notes/plan.txt")!;
    expect(row.localCtimeMs).toBe((await stat(abs)).ctimeMs);
  });
});
