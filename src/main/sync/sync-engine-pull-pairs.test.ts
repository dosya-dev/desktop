// @vitest-environment node
//
// Pairs that only download. "Sync now" and "Retry" used to run the upload scan
// on them, and on an empty index that scan writes a row for every file of the
// server as if it were here: the folder stayed empty and said it was in sync,
// for good.
import { chmod, lstat, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeCloud, LivePair, sleep, until } from "./live-pair.testing";
import { RateLimitError } from "./remote-client";
import type { SyncMode } from "./types";

vi.setConfig({ testTimeout: 60_000 }); // real folders, watchers and settle times

let live: LivePair;
let cloud: FakeCloud;
afterEach(async () => { await live.close(); });

/** No poll is due by itself: what happens next is what the test asks for. */
const ONLY_WHEN_ASKED = { pair: { pollIntervalMs: 60_000 } };

/** Every file the server lists has a row, and not one of them is here. */
async function recordEverythingAsHere(): Promise<void> {
  await live.engine.prePopulateStateFromRemote(live.rt);
  expect(live.engine.index.countFiles(live.pair.id)).toBe(cloud.files.size);
}

describe.each<SyncMode>(["pull", "pull-safe"])("%s: files that are not here yet", (mode) => {
  const open = async (opts: Parameters<typeof LivePair.create>[2] = ONLY_WHEN_ASKED): Promise<void> => {
    cloud = new FakeCloud();
    live = await LivePair.create(cloud, mode, opts);
    await live.start();
    await live.idle();
  };

  it.each([
    ["Sync now", () => live.engine.syncNow(live.pair.id)],
    ["Retry", () => live.engine.retryFileErrors(live.pair.id)],
  ])("%s fetches them", async (_button, press) => {
    await open();
    cloud.put("a.txt", "one");
    cloud.put("b.txt", "two two");
    await press();
    await live.idle();
    expect(await live.disk()).toEqual({ "a.txt": "one", "b.txt": "two two" });
    await live.restart();
    await live.idle();
    expect(await live.disk()).toEqual({ "a.txt": "one", "b.txt": "two two" });
  });

  it("Sync now fetches them while the first listing is still on its way", async () => {
    cloud = new FakeCloud();
    cloud.put("a.txt", "one");
    cloud.put("b.txt", "two two");
    cloud.before.fetchSnapshotFast = () => sleep(300);
    live = await LivePair.create(cloud, mode, ONLY_WHEN_ASKED);
    await live.start();
    live.engine.syncNow(live.pair.id);
    await sleep(600);
    await live.idle();
    expect(await live.disk()).toEqual({ "a.txt": "one", "b.txt": "two two" });
  });

  it("fetches files that were recorded without ever arriving", async () => {
    await open();
    cloud.put("a.txt", "one");
    cloud.put("b.txt", "two two");
    await recordEverythingAsHere();
    await live.restart();
    await live.idle();
    expect(await live.disk()).toEqual({ "a.txt": "one", "b.txt": "two two" });
    expect(live.log.filter((l) => l.includes("never arrived"))).toHaveLength(1);
  });

  it("does not write over a file of the same size that is here by the name of a recorded one", async () => {
    await open();
    cloud.put("a.txt", "one");
    await recordEverythingAsHere();
    await live.save("a.txt", "ONE");
    cloud.put("a.txt", "changed on the server");
    await live.restart();
    await live.idle();
    expect(Object.values(await live.disk())).toContain("ONE");
    expect(live.trashed).toEqual([]);
  });

  it("fetches what only the server has when an upload pair is switched over", async () => {
    cloud = new FakeCloud();
    cloud.put("theirs.txt", "only on the server");
    live = await LivePair.create(cloud, "push-safe", ONLY_WHEN_ASKED);
    await live.save("mine.txt", "only here");
    await live.start();
    await until("the upload", () => cloud.files.size === 2);
    await live.idle();
    expect(Object.keys(await live.disk())).toEqual(["mine.txt"]);
    await live.engine.updatePair(live.pair.id, { syncMode: mode });
    await live.idle();
    expect(await live.disk()).toEqual({ "mine.txt": "only here", "theirs.txt": "only on the server" });
  });

  it("leaves a file alone that was removed here on purpose", async () => {
    await open();
    cloud.put("a.txt", "one");
    cloud.put("b.txt", "two two");
    live.engine.syncNow(live.pair.id);
    await live.idle();
    await rm(join(live.root, "a.txt"));
    live.engine.syncNow(live.pair.id);
    await live.idle();
    await live.restart();
    await live.idle();
    expect(await live.disk()).toEqual({ "b.txt": "two two" });
    expect(cloud.contents()).toEqual({ "a.txt": "one", "b.txt": "two two" });
  });

  it("stops when sync was switched off on the web, and goes on when it is on again", async () => {
    await open({});
    cloud.syncEnabled = false;
    live.engine.syncNow(live.pair.id);
    await until("the pair to stop", () => live.status() === "error");
    expect(live.rt.errorMessage).toBe("Sync was disabled from the web. Remove and re-add to resume.");
    cloud.put("a.txt", "one");
    await sleep(600);
    expect(await live.disk()).toEqual({});

    cloud.syncEnabled = true;
    live.engine.syncNow(live.pair.id);
    await live.idle();
    expect(await live.disk()).toEqual({ "a.txt": "one" });
    cloud.put("b.txt", "two two"); // and it keeps looking by itself
    await until("the next file", async () => "b.txt" in (await live.disk()));
  });
});

const COPY = / \(conflict copy /;
/** The files of the folder without the conflict copies, and what the copies hold. */
async function sorted(): Promise<{ files: Record<string, string>; copies: string[] }> {
  const disk = Object.entries(await live.disk());
  return {
    files: Object.fromEntries(disk.filter(([name]) => !COPY.test(name))),
    copies: disk.filter(([name]) => COPY.test(name)).map(([, content]) => content).sort(),
  };
}
const fetched = (): string[] => cloud.calls.filter((c) => c.startsWith("fetch ")).map((c) => c.slice("fetch ".length)).sort();
const SAVED_AT = 1_700_000_000; // whole seconds, as the server keeps the date
const dated = (relPath: string, seconds: number): Promise<void> => utimes(join(live.root, relPath), seconds, seconds);

describe.each<SyncMode>(["pull", "pull-safe"])("%s: a folder that has files already", (mode) => {
  const prepare = async (opts: Parameters<typeof LivePair.create>[2] = ONLY_WHEN_ASKED): Promise<void> => {
    cloud = new FakeCloud();
    live = await LivePair.create(cloud, mode, opts);
  };
  const begin = async (): Promise<void> => { await live.start(); await live.idle(); };

  it("records the ones that are the same and fetches the rest", async () => {
    await prepare();
    const sub = cloud.folder("sub");
    cloud.put("a.txt", "one");
    cloud.put("b.txt", "two two", { folderId: sub.id });
    cloud.put("c.txt", "three three three");
    await live.save("a.txt", "one");
    await live.save("sub/b.txt", "two two");
    await begin();
    const all = { "a.txt": "one", "c.txt": "three three three", "sub/b.txt": "two two" };
    expect(await live.disk()).toEqual(all);
    expect(fetched()).toEqual(["c.txt"]);
    expect(live.conflicts()).toEqual([]);
    expect(live.notice("conflict-copy")).toBeUndefined();
    expect(live.engine.index.countFiles(live.pair.id)).toBe(3);

    // Recorded for good: neither looked at nor fetched again, and followed from here on.
    cloud.calls.length = 0;
    await live.restart();
    await live.idle();
    expect(cloud.calls.filter((c) => /^(look|fetch)/.test(c))).toEqual([]);
    cloud.put("a.txt", "one, changed on the web");
    live.engine.syncNow(live.pair.id);
    await live.idle();
    expect(await live.disk()).toEqual({ ...all, "a.txt": "one, changed on the web" });
  });

  it.each([
    ["of the same size", "mine!", "their"],
    ["of another size", "mine, and longer", "theirs"],
  ])("keeps both when a file %s differs, the server's under its name", async (_what, mine, theirs) => {
    await prepare();
    cloud.put("note.txt", theirs);
    cloud.put("same.txt", "the same");
    await live.save("note.txt", mine);
    await live.save("same.txt", "the same");
    await begin();
    const both = { files: { "note.txt": theirs, "same.txt": "the same" }, copies: [mine] };
    expect(await sorted()).toEqual(both);
    expect(live.notice("conflict-copy")).toContain("Both versions were kept");
    await live.twoMoreCycles();
    await live.restart();
    await live.idle();
    expect(await sorted()).toEqual(both);
    expect(cloud.contents()).toEqual({ "note.txt": theirs, "same.txt": "the same" });
    expect(live.conflicts()).toEqual([]);
  });

  it("keeps an edit made here and fetches the server's newer version at once", async () => {
    await prepare();
    cloud.put("note.txt", "first");
    await begin();
    await live.save("note.txt", "edited here");
    cloud.put("note.txt", "edited on the web too");
    live.engine.syncNow(live.pair.id);
    await live.idle();
    expect(await sorted()).toEqual({ files: { "note.txt": "edited on the web too" }, copies: ["edited here"] });
  });

  it("does not call a download that landed just before the app was closed a conflict", async () => {
    await prepare();
    cloud.put("note.txt", "first");
    await begin();
    await live.engine.stop();
    cloud.put("note.txt", "second"); // here already, but never recorded
    cloud.put("new.txt", "brand new");
    await live.save("note.txt", "second");
    await live.save("new.txt", "brand new");
    cloud.calls.length = 0;
    await begin();
    expect(await live.disk()).toEqual({ "new.txt": "brand new", "note.txt": "second" });
    expect(fetched()).toEqual([]);
  });

  it("goes by the date when the server cannot say what a file holds", async () => {
    await prepare();
    for (const name of ["dated.txt", "undated.txt", "other-date.txt"]) {
      cloud.put(name, "the same", { hashed: false, sourceModifiedAt: name === "undated.txt" ? null : SAVED_AT });
      await live.save(name, "the same");
      await dated(name, name === "other-date.txt" ? SAVED_AT + 60 : SAVED_AT);
    }
    await begin();
    expect(await sorted()).toEqual({
      files: { "dated.txt": "the same", "other-date.txt": "the same", "undated.txt": "the same" },
      copies: ["the same", "the same"],
    });
    expect(fetched()).toEqual(["other-date.txt", "undated.txt"]);
  });

  it("reads the file even when size and date are the same", async () => {
    await prepare();
    cloud.put("note.txt", "their", { sourceModifiedAt: SAVED_AT });
    await live.save("note.txt", "mine!");
    await dated("note.txt", SAVED_AT);
    await begin();
    expect(await sorted()).toEqual({ files: { "note.txt": "their" }, copies: ["mine!"] });
  });

  it("needs no room for what is here already", async () => {
    await prepare();
    cloud.put("big.txt", "x".repeat(5_000));
    cloud.put("small.txt", "y");
    await live.save("big.txt", "x".repeat(5_000));
    live.prepare = (engine) => {
      engine.ensureDiskSpace = async (_path: string, needed: number) => { if (needed > 1_000) throw new Error("Low disk space"); };
    };
    await begin();
    expect(Object.keys(await live.disk())).toEqual(["big.txt", "small.txt"]);
  });

  it("keeps the file here when the same one was uploaded again as a new file", async () => {
    await prepare();
    cloud.put("note.txt", "the same", { sourceModifiedAt: SAVED_AT });
    await begin();
    cloud.remove("note.txt");
    const again = cloud.put("note.txt", "the same", { sourceModifiedAt: SAVED_AT });
    live.engine.syncNow(live.pair.id);
    await live.idle();
    await live.twoMoreCycles();
    expect(await live.disk()).toEqual({ "note.txt": "the same" });
    expect(live.trashed).toEqual([]);
    expect(live.engine.index.getFileById(live.pair.id, again.id)?.localPath).toBe("note.txt");
    expect(live.engine.index.countFiles(live.pair.id)).toBe(1);
  });

  it("renames nothing when the server asks for a pause while files are compared", async () => {
    await prepare();
    for (const name of ["a.txt", "b.txt", "c.txt"]) {
      cloud.put(name, `the ${name}`);
      await live.save(name, `the ${name}`);
    }
    let asked = 0;
    cloud.before.getFileIntegrity = () => { if (++asked === 2) throw new RateLimitError(300); };
    await live.start();
    await until("the pause", () => live.status() === "rate-limited");
    expect(Object.keys(await live.disk())).toEqual(["a.txt", "b.txt", "c.txt"]);
    await live.idle();
    expect(Object.keys(await live.disk())).toEqual(["a.txt", "b.txt", "c.txt"]);
    expect(fetched()).toEqual([]);
    expect(asked).toBe(4); // one, the refused one, and the two that were left
  });

  it("renames nothing when the connection drops while files are compared", async () => {
    await prepare({});
    cloud.put("a.txt", "one");
    await live.save("a.txt", "one");
    let down = true;
    cloud.before.getFileIntegrity = () => { if (down) throw new Error("socket hang up"); };
    await live.start();
    await until("the failure", () => live.status() === "offline");
    expect(await live.disk()).toEqual({ "a.txt": "one" });
    down = false;
    await live.idle();
    expect(await live.disk()).toEqual({ "a.txt": "one" });
    expect(fetched()).toEqual([]);
  });

  it("stops comparing when it is paused, and goes on where it was", async () => {
    await prepare();
    const names = ["a.txt", "b.txt", "c.txt"];
    for (const name of names) {
      cloud.put(name, `the ${name}`);
      await live.save(name, `the ${name}`);
    }
    let go!: () => void;
    const held = new Promise<void>((r) => { go = r; });
    let asked = 0;
    cloud.before.getFileIntegrity = async () => { if (++asked === 1) await held; };
    await live.start();
    await until("the first comparison", () => asked === 1);
    const paused = live.engine.pausePair(live.pair.id);
    go();
    await paused;
    await until("the pass to end", () => !live.rt.syncing);
    expect(asked).toBe(1);
    await live.engine.resumePair(live.pair.id);
    await live.idle();
    expect(Object.keys(await live.disk())).toEqual(names);
    expect(asked).toBe(3);
  });

  it("records a file that is here already when it turns up on the server later", async () => {
    await prepare({});
    cloud.put("first.txt", "one");
    await begin();
    await live.save("late.txt", "the same");
    cloud.put("late.txt", "the same");
    const tracked = (): boolean => live.engine.index.listFilesAtPath(live.pair.id, "late.txt").length === 1;
    await until("the poll that lists it", tracked);
    await live.idle();
    expect(await live.disk()).toEqual({ "first.txt": "one", "late.txt": "the same" });
    expect(fetched()).toEqual(["first.txt"]);
    expect(live.trashed).toEqual([]);
  });

  it("leaves the file as it is while the server gives no answer, and says so", async () => {
    await prepare({});
    cloud.put("note.txt", "the same");
    await live.save("note.txt", "the same");
    let asked = 0;
    let silent = true;
    live.prepare = (engine) => {
      const ask = engine.client.getFileIntegrity;
      engine.client.getFileIntegrity = async (id: string) => { asked++; return silent ? null : ask(id); };
    };
    await begin();
    await until("the last question", () => asked === 5, 30_000);
    await sleep(1_000);
    expect(asked).toBe(5); // not for ever, and not with every poll
    expect(await live.disk()).toEqual({ "note.txt": "the same" });
    expect(live.errors()).toMatchObject([{ filePath: "note.txt", error: expect.stringContaining("Could not compare this file") }]);
    expect(live.errors()[0].error).toContain("the server gave no answer");
    expect(live.status()).toBe("idle");

    silent = false;
    live.engine.retryFileErrors(live.pair.id);
    await live.idle();
    expect(live.errors()).toEqual([]);
    expect(await live.disk()).toEqual({ "note.txt": "the same" });
    expect(live.engine.index.countFiles(live.pair.id)).toBe(1);
    expect(fetched()).toEqual([]);
  });

  it("does not delete a file it could not compare when the server's one goes away", async () => {
    await prepare({});
    cloud.put("note.txt", "the same");
    cloud.put("other.txt", "other");
    await live.save("note.txt", "the same");
    live.prepare = (engine) => { engine.client.getFileIntegrity = async () => null; };
    await begin();
    expect(live.errors()).toHaveLength(1);
    cloud.remove("note.txt");
    await sleep(1_000);
    await live.twoMoreCycles();
    expect(await live.disk()).toEqual({ "note.txt": "the same", "other.txt": "other" });
    expect(live.trashed).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("waits for a file that cannot be read", async () => {
    await prepare({});
    cloud.put("note.txt", "the same");
    await live.save("note.txt", "the same");
    await chmod(join(live.root, "note.txt"), 0o000);
    await live.start();
    await until("the note about it", () => live.errors().length === 1);
    expect(live.errors()[0].error).toContain("it is in use, or cannot be read");
    await chmod(join(live.root, "note.txt"), 0o644);
    await until("the next look", () => live.errors().length === 0);
    await live.idle();
    expect(await live.disk()).toEqual({ "note.txt": "the same" });
    expect(fetched()).toEqual([]);
  });

  it("does not ask about a file again while its card is open", async () => {
    await prepare({ pair: { conflictStrategy: "last-write-wins" } });
    cloud.put("note.txt", "their");
    await live.save("note.txt", "mine!");
    await begin();
    expect(live.conflicts()).toHaveLength(1);
    cloud.put("more.txt", "1");
    await until("the next file", async () => "more.txt" in (await live.disk()));
    await live.twoMoreCycles();
    expect(cloud.calls.filter((c) => c === "look at note.txt")).toHaveLength(1);
    expect(live.conflicts()).toHaveLength(1);
    expect((await live.disk())["note.txt"]).toBe("mine!");
  });

  it("records an empty file, hashed or not", async () => {
    await prepare();
    cloud.put("a.txt", "", { hashed: false });
    cloud.put("b.txt", "");
    await live.save("a.txt", "");
    await live.save("b.txt", "");
    await begin();
    expect(await live.disk()).toEqual({ "a.txt": "", "b.txt": "" });
    expect(live.engine.index.countFiles(live.pair.id)).toBe(2);
    expect(fetched()).toEqual([]);
  });

  it("keeps two pairs on the same server folder apart", async () => {
    cloud = new FakeCloud();
    cloud.put("same.txt", "the same");
    cloud.put("note.txt", "their");
    live = await LivePair.create(cloud, mode, { others: [{}] });
    await live.save("same.txt", "the same");
    await live.save("note.txt", "mine!");
    const other = live.others[0].localPath;
    await writeFile(join(other, "same.txt"), "not the same");
    await writeFile(join(other, "note.txt"), "their");
    await begin();
    const names = async (dir: string): Promise<string[]> => (await readdir(dir)).sort();
    await until("the other pair", async () => (await names(other)).length === 3);
    await live.idle();
    expect(await sorted()).toEqual({ files: { "note.txt": "their", "same.txt": "the same" }, copies: ["mine!"] });
    expect(await readFile(join(other, "same.txt"), "utf8")).toBe("the same");
    expect(await readFile(join(other, "note.txt"), "utf8")).toBe("their");
    for (const id of [live.pair.id, live.others[0].id]) expect(live.engine.index.countFiles(id)).toBe(2);
  });

  it("does not take a folder that was uploaded again for one that was deleted", async () => {
    await prepare({});
    const names = Array.from({ length: 12 }, (_, i) => `photo-${i}.jpg`);
    const first = cloud.folder("album");
    for (const name of names) cloud.put(name, `picture ${name}`, { folderId: first.id });
    await begin();
    const before = await live.disk();
    expect(Object.keys(before)).toHaveLength(12);

    for (const f of [...cloud.files.values()]) cloud.removeId(f.id);
    cloud.folders.delete(first.id);
    const again = cloud.folder("album");
    const ids = names.map((name) => cloud.put(name, `picture ${name}`, { folderId: again.id }).id);
    await until("the new ones", () => ids.every((id) => live.engine.index.getFileById(live.pair.id, id)));
    await live.idle();
    await live.twoMoreCycles();
    expect(await live.disk()).toEqual(before);
    expect(live.trashed).toEqual([]);
    expect(live.notice("deletions-held")).toBeUndefined();
    expect(live.engine.index.countFiles(live.pair.id)).toBe(12);
  });

  it("keeps both when the file was replaced by another one of the same name", async () => {
    await prepare({});
    cloud.put("note.txt", "first");
    await begin();
    cloud.remove("note.txt");
    cloud.put("note.txt", "another file");
    await until("the new one", async () => (await live.disk())["note.txt"] === "another file");
    await live.idle();
    await live.twoMoreCycles();
    expect(await sorted()).toEqual({ files: { "note.txt": "another file" }, copies: ["first"] });
    expect(live.trashed).toEqual([]);
  });

  it("does not let a row of a deleted file act on the one that took its place", async () => {
    await prepare();
    cloud.put("note.txt", "the same");
    await begin();
    // What a pair that never deletes was left with before: both ids at one path.
    const row = live.engine.index.listFilesAtPath(live.pair.id, "note.txt")[0];
    live.engine.index.upsertFile(live.pair.id, { ...row, remoteId: "gone-for-long" });
    await live.restart();
    await live.idle();
    await live.twoMoreCycles();
    expect(await live.disk()).toEqual({ "note.txt": "the same" });
    expect(live.trashed).toEqual([]);
    expect(live.engine.index.getFileById(live.pair.id, row.remoteId)).toBeDefined();
  });

  it("keeps a file saved here while the server's version was on its way, and fetches that one again", async () => {
    await prepare({});
    cloud.put("note.txt", "first");
    await begin();
    let saved = false;
    cloud.before.downloadFile = cloud.before.downloadFromPresignedUrl = async () => {
      if (saved) return;
      saved = true;
      await live.save("note.txt", "typed just now");
    };
    cloud.put("note.txt", "second, from the web");
    await until("both versions", async () => (await sorted()).copies.length === 1 && "note.txt" in (await live.disk()));
    await live.idle();
    expect(await sorted()).toEqual({ files: { "note.txt": "second, from the web" }, copies: ["typed just now"] });
  });

  it("keeps what is saved here after the server's version could not be put in place", async () => {
    const name = "note (conflict copy 2026-01-02 03-04-05 from elsewhere).txt"; // asked about, never kept twice by itself
    await prepare({});
    cloud.put(name, "first");
    await begin();
    await live.save(name, "mine, longer");
    await sleep(1_100); // the server keeps whole seconds
    cloud.put(name, "second");
    await until("the question", () => live.conflicts().length === 1);
    await live.idle();
    const download = live.engine.client.downloadFile;
    live.engine.client.downloadFile = async (...args: any[]) => { await args[5](); throw new Error("EPERM: operation not permitted, rename"); };
    await expect(live.engine.resolveConflict(live.conflicts()[0].id, "keep-remote")).rejects.toThrow("EPERM");
    expect(await live.disk()).toEqual({});
    live.engine.client.downloadFile = download;
    await live.save(name, "fresh"); // the size of the version that was here before
    await sleep(1_100);
    if (mode === "pull") cloud.remove(name);
    else cloud.put(name, "third");
    await sleep(500);
    await live.idle();
    expect(await live.disk()).toEqual({ [name]: "fresh" });
    expect(live.trashed).toEqual([`${name}=mine, longer`]);
  });

  it("keeps the file here when one on the server is renamed to its name", async () => {
    await prepare({});
    cloud.put("draft.txt", "from the web");
    cloud.put("photo.txt", "the same");
    await begin();
    await live.save("final.txt", "only here");
    await live.save("picture.txt", "the same");
    await sleep(1_100); // the server keeps whole seconds, and a rename shows only by its date
    await cloud.client().renameFile(cloud.find("draft.txt")!.id, "final.txt");
    await cloud.client().renameFile(cloud.find("photo.txt")!.id, "picture.txt");
    await until("the new name", async () => (await live.disk())["final.txt"] === "from the web");
    await live.idle();
    const { files, copies } = await sorted();
    expect(files).toMatchObject({ "final.txt": "from the web", "picture.txt": "the same" });
    expect(copies).toEqual(["only here"]);
  });

  it("a decision made while the pair is paused holds when it goes on", async () => {
    await prepare({ pair: { pollIntervalMs: 60_000, conflictStrategy: "last-write-wins" } });
    for (const name of ["a.txt", "b.txt", "c.txt"]) {
      cloud.put(name, `theirs ${name}`);
      await live.save(name, `mine, longer ${name}`);
    }
    await begin();
    const cards = Object.fromEntries(live.conflicts().map((c) => [c.remoteName, c.id]));
    await live.engine.pausePair(live.pair.id);
    await live.engine.resolveConflict(cards["a.txt"], "keep-local");
    await live.engine.resolveConflict(cards["b.txt"], "keep-remote");
    await live.engine.resolveConflict(cards["c.txt"], "keep-both");
    expect(live.status()).toBe("paused");
    await live.engine.resumePair(live.pair.id);
    await live.idle();
    await live.twoMoreCycles();
    expect(await sorted()).toEqual({
      files: { "a.txt": "mine, longer a.txt", "b.txt": "theirs b.txt", "c.txt": "theirs c.txt" },
      copies: ["mine, longer c.txt"],
    });
    expect(cloud.contents()).toEqual({ "a.txt": "mine, longer a.txt", "b.txt": "theirs b.txt", "c.txt": "theirs c.txt" });
    expect(live.trashed).toEqual(["b.txt=mine, longer b.txt"]);
  });

  it.skipIf(process.platform === "win32")("does not take a link for the file", async () => {
    await prepare();
    cloud.put("note.txt", "the same");
    await writeFile(join(live.base, "elsewhere.txt"), "the same");
    await symlink(join(live.base, "elsewhere.txt"), join(live.root, "note.txt"));
    await begin();
    expect(live.engine.index.countFiles(live.pair.id)).toBe(0);
    expect((await lstat(join(live.root, "note.txt"))).isSymbolicLink()).toBe(true);
    expect(live.errors().map((e) => e.filePath)).toEqual(["note.txt"]);
  });

  describe("when the user decides", () => {
    const openCard = async (folder?: string): Promise<void> => {
      await prepare({ pair: { pollIntervalMs: 60_000, conflictStrategy: "last-write-wins" } });
      cloud.put("note.txt", "theirs", folder ? { folderId: cloud.folder(folder).id } : {});
      cloud.put("same.txt", "the same");
      await live.save(folder ? `${folder}/note.txt` : "note.txt", "mine, longer");
      await live.save("same.txt", "the same");
      await begin();
      expect(live.conflicts()).toHaveLength(1);
    };
    const decide = async (how: string): Promise<void> => {
      await live.engine.resolveConflict(live.conflicts()[0].id, how);
      await live.idle();
      await live.twoMoreCycles();
      expect(live.conflicts()).toEqual([]);
      expect(live.errors()).toEqual([]);
    };

    it.each([undefined, "sub"])("the server's version replaces the local one (folder: %s)", async (folder) => {
      await openCard(folder);
      await decide("keep-remote");
      expect(await sorted()).toEqual({ files: { [folder ? "sub/note.txt" : "note.txt"]: "theirs", "same.txt": "the same" }, copies: [] });
      expect(live.trashed).toEqual(["note.txt=mine, longer"]);
    });

    it.each([undefined, "sub"])("the local version becomes the server's newest one (folder: %s)", async (folder) => {
      await openCard(folder);
      const id = cloud.find("note.txt", folder ? cloud.folder(folder).id : undefined)!.id;
      await decide("keep-local");
      expect(await sorted()).toEqual({ files: { [folder ? "sub/note.txt" : "note.txt"]: "mine, longer", "same.txt": "the same" }, copies: [] });
      expect(cloud.files.get(id)?.history).toEqual(["theirs", "mine, longer"]);
      expect(cloud.files.size).toBe(2);
    });

    it.each([
      [undefined, "not noticed yet"],
      ["sub", "noticed"],
    ])("the local version is a new file on the server when the other one was deleted by then (folder: %s, %s)", async (folder, known) => {
      await openCard(folder);
      const folderId = folder ? cloud.folder(folder).id : undefined;
      cloud.removeId(cloud.find("note.txt", folderId)!.id);
      if (known === "noticed") await live.twoMoreCycles();
      await decide("keep-local");
      expect(await sorted()).toEqual({ files: { [folder ? "sub/note.txt" : "note.txt"]: "mine, longer", "same.txt": "the same" }, copies: [] });
      expect(cloud.find("note.txt", folderId)?.history).toEqual(["mine, longer"]);
      expect(cloud.files.size).toBe(2);
    });

    it("both stay, the server's under its name", async () => {
      await openCard();
      await decide("keep-both");
      expect(await sorted()).toEqual({ files: { "note.txt": "theirs", "same.txt": "the same" }, copies: ["mine, longer"] });
      expect(cloud.contents()).toEqual({ "note.txt": "theirs", "same.txt": "the same" });
    });
  });
});

describe.each<SyncMode>(["pull", "pull-safe"])("%s: a file that cannot be fetched", (mode) => {
  const attempts = (): number => cloud.calls.filter((c) => c === "fetch b.txt").length;
  /** b.txt fails with this until it is null. */
  let problem: Error | null;

  async function open(): Promise<void> {
    cloud = new FakeCloud();
    for (const name of ["a.txt", "b.txt", "c.txt"]) cloud.put(name, name[0]);
    cloud.putAt("docs/d.txt", "d");
    problem = new Error("Download failed: HTTP 500");
    cloud.before.downloadFile = (id: string) => { if (problem && cloud.files.get(id)?.name === "b.txt") throw problem; };
    live = await LivePair.create(cloud, mode);
    await live.start();
  }

  it("costs only itself: the others arrive, and it follows when it can", async () => {
    await open();
    await until("the others", async () => Object.keys(await live.disk()).length === 3);
    await live.idle(0);
    expect(await live.disk()).toEqual({ "a.txt": "a", "c.txt": "c", "docs/d.txt": "d" });
    expect(live.errors()).toMatchObject([{ filePath: "b.txt", error: "Download failed: HTTP 500", kind: "download" }]);

    problem = null;
    await until("the last one", async () => "b.txt" in (await live.disk()));
    await live.idle();
    expect(live.errors()).toEqual([]);
  });

  it("is not asked for for ever, but again after Retry", async () => {
    await open();
    await until("five attempts", () => attempts() === 5, 30_000);
    await sleep(1_000);
    expect(attempts()).toBe(5);
    await live.idle();
    expect(live.errors()).toMatchObject([{ filePath: "b.txt", error: "Download failed: HTTP 500" }]);

    problem = null;
    await live.engine.retryFileErrors(live.pair.id);
    await until("the file", async () => "b.txt" in (await live.disk()));
    await live.idle();
    expect(live.errors()).toEqual([]);
  });

  it("is forgotten when it is deleted on the server", async () => {
    await open();
    await until("the first failure", () => live.errors().length === 1);
    cloud.remove("b.txt");
    await until("its row to go", () => live.errors().length === 0);
    await live.idle();
    expect(await live.disk()).toEqual({ "a.txt": "a", "c.txt": "c", "docs/d.txt": "d" });
  });

  it("does not hold up what is deleted on the server", async () => {
    await open();
    await until("the others", async () => Object.keys(await live.disk()).length === 3);
    cloud.remove("a.txt");
    cloud.put("later.txt", "later");
    await until("the new file", async () => "later.txt" in (await live.disk()));
    await live.idle();
    const kept: Record<string, string> = mode === "pull" ? {} : { "a.txt": "a" }; // pull-safe deletes nothing
    expect(await live.disk()).toEqual({ ...kept, "c.txt": "c", "docs/d.txt": "d", "later.txt": "later" });
  });

  it.each(["while the app runs", "while the app is closed"])("is fetched after all when it gets a new version %s", async (when) => {
    await open();
    cloud.before.downloadFile = (id: string) => { if (cloud.files.get(id)?.name === "b.txt" && cloud.files.get(id)?.version === 1) throw problem; };
    await until("five attempts", () => attempts() === 5, 30_000);
    await live.idle();
    await live.twoMoreCycles();
    expect(live.errors()).toMatchObject([{ filePath: "b.txt" }]);
    if (when === "while the app is closed") await live.engine.stop();
    await sleep(1_100); // the server counts in seconds
    cloud.put("b.txt", "repaired");
    if (when === "while the app is closed") await live.start();
    await until("the new version", async () => (await live.disk())["b.txt"] === "repaired");
    await live.idle();
    expect(live.errors()).toEqual([]);
  });

  // A disk that cannot be written to, a server in trouble: not about the files.
  it("ends the run when one after the other fails, and says why", async () => {
    cloud = new FakeCloud();
    for (let i = 0; i < 40; i++) cloud.put(`${i}.txt`, "x");
    let trouble = true;
    cloud.before.downloadFile = () => { if (trouble) throw new Error("Download failed: HTTP 500"); };
    live = await LivePair.create(cloud, mode, ONLY_WHEN_ASKED);
    await live.start();
    await until("the reason", () => live.status() === "error");
    expect(live.rt.errorMessage).toBe("Download failed: HTTP 500");
    expect(cloud.calls.filter((c) => c.startsWith("fetch "))).toHaveLength(3);

    trouble = false;
    live.engine.syncNow(live.pair.id);
    await until("all of them", async () => Object.keys(await live.disk()).length === 40);
    await live.idle();
    expect(live.errors()).toEqual([]);
  });

  // Every other file would fail in the same way.
  it("ends the run when the disk is full, and says that", async () => {
    await open();
    problem = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    await live.restart();
    await until("the reason", () => live.status() === "error");
    expect(live.rt.errorMessage).toContain("ENOSPC");
    problem = null;
    await until("the file", async () => "b.txt" in (await live.disk()));
    await live.idle();
    expect(await live.disk()).toEqual({ "a.txt": "a", "b.txt": "b", "c.txt": "c", "docs/d.txt": "d" });
    expect(live.errors()).toEqual([]);
  });
});

it.each<SyncMode>(["two-way", "push", "push-safe", "pull"])("removing the pair on one computer leaves another one with the same folder alone (%s)", async (mode) => {
  const cloud = new FakeCloud();
  const other = await LivePair.create(cloud, "two-way");
  await other.start();
  await other.idle();
  await other.engine.removePair(other.pair.id);
  await other.close();
  live = await LivePair.create(cloud, mode);
  await live.start();
  await live.idle();
  expect(live.rt.errorMessage).toBeNull();
  expect(cloud.syncEnabled).toBe(true);
});
