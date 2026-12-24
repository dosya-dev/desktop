// @vitest-environment node
//
// "Optimise Mac Storage" on macOS 13 and older takes a file off the disk and
// leaves a small ".photo.jpg.icloud" in its place. The file is not deleted: it
// is in iCloud, and comes back when it is opened. What is on the server stays.
import { mkdir, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeCloud, LivePair, sleep, until } from "./live-pair.testing";
import type { SyncMode } from "./types";

vi.setConfig({ testTimeout: 60_000 }); // real folders, watchers and settle times

const PHOTOS = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`photo-${String(i + 1).padStart(2, "0")}.jpg`, `picture ${i + 1}`]));
const REPORT = { "Report.pages/Data/1.bin": "one", "Report.pages/index.xml": "two" };

let live: LivePair;
let cloud: FakeCloud;
afterEach(async () => { await live.close(); });

const start = async (mode: SyncMode, files: Record<string, string>): Promise<void> => {
  cloud = new FakeCloud();
  live = await LivePair.create(cloud, mode);
  if (mode.startsWith("push")) for (const [rel, content] of Object.entries(files)) await live.save(rel, content);
  else for (const [rel, content] of Object.entries(files)) cloud.putAt(rel, content).updatedAt -= 3600;
  await live.start();
  await until("both sides in step", async () => Object.keys(await live.disk()).length === Object.keys(files).length && cloud.files.size === Object.keys(files).length);
  await live.idle(600);
  cloud.calls.length = 0;
};
const standIn = (rel: string): string => join(live.root, dirname(rel), `.${basename(rel)}.icloud`);
const inIcloud = (rel: string): string => join(live.base, `icloud-${basename(rel)}`);
/** What macOS does when the disk gets full. */
const evict = async (rel: string): Promise<void> => {
  await rename(join(live.root, rel), inIcloud(rel));
  await writeFile(standIn(rel), "bplist00 stand-in");
};
/** And when somebody opens the file again. */
const bringBack = async (rel: string): Promise<void> => {
  await unlink(standIn(rel));
  await rename(inIcloud(rel), join(live.root, rel));
};
/** The running app hears of it; the closed one finds it at its next start. */
const whileIt = async (how: "runs" | "is closed", what: () => Promise<void>): Promise<void> => {
  if (how === "is closed") await live.engine.stop();
  await what();
  if (how === "is closed") await live.start();
  else await sleep(800);
  await live.idle();
};
const sent = (): string[] => cloud.calls.filter((c) => /^(send|offer|commit|delete)/.test(c));

describe.each<SyncMode>(["two-way", "push", "push-safe", "pull"])("%s", (mode) => {
  it.each(["runs", "is closed"] as const)("a file iCloud took off the disk stays on the server, while the app %s", async (how) => {
    await start(mode, PHOTOS);
    await whileIt(how, async () => { for (const n of ["photo-01.jpg", "photo-02.jpg", "photo-03.jpg"]) await evict(n); });
    await live.twoMoreCycles();
    if (live.rt.poller) await live.fullListing();
    expect(cloud.tree()).toEqual(PHOTOS);
    expect(cloud.trash).toEqual([]);
    expect(sent()).toEqual([]);
    expect(live.errors()).toEqual([]);

    await whileIt(how, () => bringBack("photo-01.jpg"));
    expect(cloud.tree()).toEqual(PHOTOS);
    expect(sent()).toEqual([]);
  });
});

describe.each(["runs", "is closed"] as const)("while the app %s", (how) => {
  it("a document that is a folder stays whole", async () => {
    await start("two-way", { ...REPORT, "a.txt": "a" });
    await whileIt(how, () => evict("Report.pages"));
    await live.twoMoreCycles();
    expect(cloud.tree()).toEqual({ ...REPORT, "a.txt": "a" });
    expect(cloud.trash).toEqual([]);
    expect(sent()).toEqual([]);
    expect((await readdir(live.root)).sort()).toEqual([".Report.pages.icloud", "a.txt"]);

    await whileIt(how, () => bringBack("Report.pages"));
    expect(cloud.tree()).toEqual({ ...REPORT, "a.txt": "a" });
    expect(sent()).toEqual([]);
  });

  it("the only file of a pair stays", async () => {
    await start("two-way", { "photo.jpg": "the picture" });
    await whileIt(how, () => evict("photo.jpg"));
    await live.twoMoreCycles();
    expect(cloud.tree()).toEqual({ "photo.jpg": "the picture" });
    expect(sent()).toEqual([]);
  });

  it("a file that is really deleted next to it goes to the trash as before", async () => {
    await start("two-way", PHOTOS);
    await whileIt(how, async () => { await evict("photo-01.jpg"); await unlink(join(live.root, "photo-02.jpg")); });
    await until("the deletion", () => cloud.trash.length > 0);
    await live.idle();
    expect(cloud.trash).toEqual(["photo-02.jpg=picture 2"]);
  });
});

it("a newer version from the server waits until the file is back, and there is no conflict", async () => {
  await start("two-way", PHOTOS);
  await evict("photo-01.jpg");
  await sleep(800);
  await live.idle();
  cloud.put("photo-01.jpg", "edited by somebody else");
  await live.nextPoll();
  await live.twoMoreCycles();
  const fetched = (): string[] => cloud.calls.filter((c) => c.startsWith("fetch"));
  expect(fetched()).toEqual([]);
  expect(Object.keys(await live.disk())).not.toContain("photo-01.jpg");
  await bringBack("photo-01.jpg");
  await sleep(800);
  await live.twoMoreCycles();
  expect(live.conflicts()).toEqual([]);
  expect(fetched()).toEqual(["fetch photo-01.jpg"]);
  expect((await live.disk())["photo-01.jpg"]).toBe("edited by somebody else");
  expect(cloud.contents()["photo-01.jpg"]).toBe("edited by somebody else");
  expect(cloud.trash).toEqual([]);
});

it("a stand-in an earlier version uploaded is left where it is, on both sides", async () => {
  cloud = new FakeCloud();
  live = await LivePair.create(cloud, "two-way");
  cloud.put("a.txt", "a");
  cloud.put(".photo.jpg.icloud", "bplist00 stand-in");
  await live.save(".photo.jpg.icloud", "bplist00 stand-in");
  await live.start();
  await live.idle();
  await unlink(join(live.root, ".photo.jpg.icloud"));
  await live.twoMoreCycles();
  await live.restart();
  await live.idle();
  expect(cloud.contents()).toEqual({ ".photo.jpg.icloud": "bplist00 stand-in", "a.txt": "a" });
  expect(await live.disk()).toEqual({ "a.txt": "a" });
});

it("files and folders of one's own with such an ending are synced", async () => {
  await start("two-way", { "a.txt": "a" });
  await live.save("x.icloud", "mine");
  await live.save(".icloud", "mine too");
  await mkdir(join(live.root, ".work.icloud"));
  await live.save(".work.icloud/b.txt", "b");
  await until("the upload", () => cloud.files.size === 4);
  expect(cloud.tree()).toEqual({ ".icloud": "mine too", ".work.icloud/b.txt": "b", "a.txt": "a", "x.icloud": "mine" });
});
