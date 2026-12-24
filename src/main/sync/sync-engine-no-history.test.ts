// @vitest-environment node
//
// A file that is here and on the server while the pair has no record that ties
// the two together: the same file saved on both sides, or a pair set up again
// over a folder that is full already. What the file holds decides, never its
// name and size.
import { chmod, rename, rm, utimes, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CloudFile, FakeCloud, LivePair, sleep, until } from "./live-pair.testing";
import { RateLimitError } from "./remote-client";
import type { SyncMode } from "./types";

vi.setConfig({ testTimeout: 60_000 }); // real folders, watchers and settle times

/** The files that were read to see what they hold, and what happens right after such a read. */
const hash = vi.hoisted(() => ({ read: [] as string[], after: undefined as ((abs: string) => unknown) | undefined }));
vi.mock("./hash", async (load) => {
  const real = await load<typeof import("./hash")>();
  const noted = <T>(read: (abs: string) => Promise<T>) => async (abs: string): Promise<T> => {
    hash.read.push(basename(abs));
    const out = await read(abs);
    await hash.after?.(abs);
    return out;
  };
  return { ...real, hashFile: noted(real.hashFile), hashFileDigests: noted(real.hashFileDigests) };
});

let live: LivePair;
let cloud: FakeCloud;
beforeEach(() => { hash.read.length = 0; hash.after = undefined; });
afterEach(async () => { await live.close(); });

const recorded = (): number => live.engine.index.countFiles(live.pair.id);
const noConflict = (): void => {
  expect(live.conflicts()).toEqual([]);
  expect(live.errors()).toEqual([]);
  expect(live.notice("conflict-copy")).toBeUndefined();
};

describe("two-way: a file that is new on both sides", () => {
  const begin = async (): Promise<void> => {
    cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    await live.start();
    await live.idle();
  };

  it("is one file when both hold the same", async () => {
    await begin();
    const id = cloud.put("photo.txt", "the same").id;
    await live.save("photo.txt", "the same");
    await until("the record", () => recorded() > 0);
    await live.idle();
    await live.twoMoreCycles();
    expect(await live.disk()).toEqual({ "photo.txt": "the same" });
    expect(cloud.contents()).toEqual({ "photo.txt": "the same" });
    expect(cloud.files.get(id)?.history).toEqual(["the same"]);
    expect(cloud.calls.filter((c) => c.startsWith("fetch"))).toEqual([]);
    noConflict();
    // One file from here on: the next edit is its next version.
    await live.save("photo.txt", "edited here");
    await until("the edit", () => cloud.files.get(id)?.history.at(-1) === "edited here");
  });

  it("is not renamed because the connection dropped before it was compared", async () => {
    await begin();
    let down = true;
    cloud.before.getFileIntegrity = () => { if (down) throw new Error("socket hang up"); };
    cloud.put("photo.txt", "the same");
    await live.save("photo.txt", "the same");
    await until("the failure", () => live.status() === "offline");
    expect(await live.disk()).toEqual({ "photo.txt": "the same" });
    down = false;
    live.engine.notifyNetworkOnline();
    await until("the record", () => recorded() > 0);
    await live.idle();
    expect(await live.disk()).toEqual({ "photo.txt": "the same" });
    expect(cloud.contents()).toEqual({ "photo.txt": "the same" });
    noConflict();
  });

  // Never kept-both by itself: a copy of a copy would not end.
  const COPY = "note (conflict copy 2026-01-02 03-04-05 from elsewhere).txt";

  it.each([
    ["keep-remote", "theirs", ["theirs"], [`${COPY}=mine, longer`]],
    ["keep-local", "mine, longer", ["theirs", "mine, longer"], []],
  ])("goes by the user's choice: %s", async (choice, content, history, trashed) => {
    await begin();
    const id = cloud.put(COPY, "theirs").id;
    await live.save(COPY, "mine, longer");
    await until("the question", () => live.conflicts().length === 1);
    await live.idle();
    await live.engine.resolveConflict(live.conflicts()[0].id, choice);
    await live.idle();
    await live.twoMoreCycles();
    expect(await live.disk()).toEqual({ [COPY]: content });
    expect(cloud.contents()).toEqual({ [COPY]: content });
    expect(cloud.files.get(id)?.history).toEqual(history);
    expect(live.trashed).toEqual(trashed);
    expect(live.conflicts()).toEqual([]);
    expect(live.errors()).toEqual([]);
  });
});

/** When the server's files were saved, in unix seconds as it keeps that date. */
const THEN = 1_600_000_000;
const LATER = 1_700_000_000;

describe.each<SyncMode>(["push", "push-safe"])("%s: a folder that is on the server already", (mode) => {
  beforeEach(async () => {
    cloud = new FakeCloud();
    live = await LivePair.create(cloud, mode);
  });

  const at = (name: string): string => join(live.root, name);
  const here = async (name: string, content: string, savedAt: number): Promise<void> => {
    await live.save(name, content);
    await utimes(at(name), savedAt, savedAt);
  };
  /** A file on the server, saved THEN, and one by the same name here. */
  const both = async (name: string, theirs: string, mine: string, savedAt: number, hashed = true): Promise<CloudFile> => {
    const file = cloud.put(name, theirs, { sourceModifiedAt: THEN, hashed });
    await here(name, mine, savedAt);
    return file;
  };
  const begin = async (): Promise<void> => {
    await live.start();
    await live.idle();
  };
  const again = async (): Promise<void> => {
    await live.twoMoreCycles();
    await live.restart();
    await live.idle();
  };
  const sent = (): string[] => cloud.calls.filter((c) => /^(offer|commit|send) /.test(c));
  const looks = (): string[] => cloud.calls.filter((c) => c.startsWith("look at"));
  /** Rows that say what the server has, and nothing about the file here. */
  const unconfirmed = (): string[] => [...live.engine.index.iterFiles(live.pair.id)]
    .filter((r: any) => r.localMtimeMs === 0 && !r.onDisk).map((r: any) => r.localPath);
  /** One file is read at a time. */
  const oneByOne = (): void => {
    live.prepare = (engine) => engine.setResourceBudget({ ...engine.budget, hashConcurrency: 1 });
  };

  it("sends a file that differs, though it has the same size", async () => {
    const file = await both("disk.img", "OLD-1", "NEW-2", LATER);
    cloud.put("only there.txt", "a file nobody has here");
    await begin();
    expect(file.history).toEqual(["OLD-1", "NEW-2"]);
    await again();
    expect(file.history).toEqual(["OLD-1", "NEW-2"]);
    expect(await live.disk()).toEqual({ "disk.img": "NEW-2" });
    expect(cloud.contents()).toEqual({ "disk.img": "NEW-2", "only there.txt": "a file nobody has here" });
    expect(cloud.trash).toEqual([]);
    noConflict();
  });

  it("neither sends nor reads a file of the same size and date", async () => {
    const file = await both("note.txt", "the same", "the same", THEN + 0.4);
    // Files without a checksum are read later, some with every scan, and where
    // each folder is watched by itself (Linux) a second scan follows at once.
    live.prepare = (engine) => { engine.enqueueHashBackfill = () => {}; };
    await begin();
    expect(cloud.calls).toEqual(["list"]);
    expect(hash.read).toEqual([]);
    expect(unconfirmed()).toEqual([]);
    noConflict();
    // It is a tracked file from here on: an edit of the same size is seen.
    await live.save("note.txt", "the edit");
    await until("the edit", () => file.history.at(-1) === "the edit");
  });

  it("reads a file with another date once, and does not send it when it is the same", async () => {
    const file = await both("note.txt", "the same", "the same", LATER);
    await begin();
    expect(hash.read).toEqual(["note.txt"]);
    await again();
    expect(hash.read).toEqual(["note.txt"]);
    expect(cloud.calls).toEqual(["list"]);
    expect(file.version).toBe(1);
    noConflict();
  });

  it("asks about a file only when the list does not say what it holds", async () => {
    cloud.listsHashes = false;
    await both("as it was.txt", "the same", "the same", THEN);
    await both("empty.txt", "", "", LATER);
    await both("copied.txt", "the same", "the same", LATER);
    const edited = await both("edited.txt", "OLD-1", "NEW-2", LATER);
    await begin();
    expect(looks().sort()).toEqual(["look at copied.txt", "look at edited.txt"]);
    expect(sent()).toEqual(["send edited.txt"]);
    expect(edited.history).toEqual(["OLD-1", "NEW-2"]);
    noConflict();
  });

  it("sends a file once when the server cannot say what it holds", async () => {
    const file = await both("note.txt", "the same", "the same", LATER, false);
    await begin();
    await again();
    expect(file.history).toEqual(["the same", "the same"]);
    noConflict();
  });

  it("needs one list for hundreds of files", async () => {
    for (let i = 0; i < 250; i++) await both(`${i}.txt`, `file number ${i}`, `file number ${i}`, LATER);
    await begin();
    expect(cloud.calls).toEqual(["list"]);
    expect(hash.read).toHaveLength(250);
    expect(unconfirmed()).toEqual([]);
    noConflict();
  });

  it("goes on where it was when the app was closed in between", async () => {
    const names = ["a.txt", "b.txt", "c.txt", "d.txt"];
    for (const name of names) await both(name, `this is ${name}`, `this is ${name}`, LATER);
    oneByOne();
    let closed: Promise<void> | undefined;
    hash.after = () => { if (hash.read.length === 2) closed = live.engine.stop(); };
    await live.start();
    await until("the app to be closed", () => closed !== undefined);
    await closed;
    await sleep(100); // the read under way ends
    hash.after = undefined;
    await begin();
    expect([...hash.read].sort()).toEqual(names);
    expect(cloud.calls).toEqual(["list"]);
    expect(unconfirmed()).toEqual([]);
    noConflict();
  });

  it("sends nothing because the connection dropped before it could compare", async () => {
    cloud.listsHashes = false;
    await both("note.txt", "the same", "the same", LATER);
    let down = true;
    cloud.before.getFileIntegrity = () => { if (down) throw new Error("socket hang up"); };
    await live.start();
    await until("the failure", () => live.status() === "offline");
    down = false;
    live.engine.notifyNetworkOnline();
    await until("the comparison", () => unconfirmed().length === 0);
    await live.idle();
    expect(sent()).toEqual([]);
    noConflict();
  });

  it("goes on with the rest after a rate limit", async () => {
    cloud.listsHashes = false;
    for (const name of ["a.txt", "b.txt", "c.txt"]) await both(name, "the same", "the same", LATER);
    oneByOne();
    let asked = 0;
    cloud.before.getFileIntegrity = () => { if (++asked === 3) throw new RateLimitError(100); };
    await live.start();
    await until("the pause", () => live.status() === "rate-limited");
    await until("the rest", () => unconfirmed().length === 0);
    await live.idle();
    expect(looks()).toHaveLength(4); // only the one that was refused is asked about again
    expect(sent()).toEqual([]);
    noConflict();
  });

  it("compares a file dated 1970 by what it holds, once", async () => {
    const same = await both("same.txt", "the same", "the same", 0);
    const other = await both("other.txt", "OLD-1", "NEW-2", 0);
    await begin();
    await again();
    expect(same.version).toBe(1);
    expect(other.history).toEqual(["OLD-1", "NEW-2"]);
    expect(hash.read.filter((name) => name === "same.txt")).toHaveLength(1);
    noConflict();
  });

  it("compares the files an earlier version of the app only knew by name and size", async () => {
    const same = cloud.put("same.txt", "the same", { sourceModifiedAt: THEN });
    const other = cloud.put("other.txt", "OLD-1", { sourceModifiedAt: THEN });
    await begin(); // nothing is here yet, so the rows are what the list said
    await live.engine.stop();
    live.engine.index.db.exec("UPDATE files SET listed_mtime_s = NULL, listed_sha256 = NULL");
    await here("same.txt", "the same", THEN);
    await here("other.txt", "NEW-2", THEN);
    await begin();
    expect(other.history).toEqual(["OLD-1", "NEW-2"]);
    expect(sent()).toEqual(["send other.txt"]);
    expect(same.version).toBe(1);
    noConflict();
  });

  it("sends what was saved while it was being compared", async () => {
    const file = await both("note.txt", "the same", "the same", LATER);
    hash.after = async (abs) => { hash.after = undefined; await writeFile(abs, "the edit"); };
    await begin();
    expect(file.history).toEqual(["the same", "the edit"]);
    noConflict();
  });

  it("leaves a file alone that was gone before it was compared", async () => {
    cloud.listsHashes = false;
    const file = await both("note.txt", "the same", "the same", LATER);
    cloud.before.getFileIntegrity = () => rm(at("note.txt"), { force: true });
    await begin();
    await again();
    expect(cloud.contents()).toEqual({ "note.txt": "the same" });
    expect(file.version).toBe(1);
    expect(live.conflicts()).toEqual([]);
    // Nothing failed. A mirror that saw the file go says that the server keeps it.
    expect(live.errors().filter((e) => e.kind !== "deletion-held")).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("says so when it cannot read a file, and sends it later", async () => {
    const file = await both("note.txt", "OLD-1", "NEW-2", LATER);
    await chmod(at("note.txt"), 0o000);
    await begin();
    expect(live.errors().map((e) => e.filePath)).toEqual(["note.txt"]);
    expect(file.version).toBe(1);
    await chmod(at("note.txt"), 0o644);
    await live.engine.retryFileErrors(live.pair.id);
    await live.idle();
    expect(file.history).toEqual(["OLD-1", "NEW-2"]);
    noConflict();
  });

  it("keeps both versions when the server's file changed after the list was made", async () => {
    await both("note.txt", "OLD-1", "NEW-2", LATER);
    hash.after = () => { hash.after = undefined; cloud.put("note.txt", "by a colleague"); };
    await begin();
    await again();
    expect(cloud.contents()["note.txt"]).toBe("NEW-2");
    expect(Object.values(cloud.contents()).sort()).toEqual(["NEW-2", "by a colleague"]);
    expect(await live.disk()).toEqual({ "note.txt": "NEW-2" });
    expect(cloud.trash).toEqual([]);
    expect(live.conflicts()).toEqual([]);
    expect(live.errors()).toEqual([]);
  });

  it("does not take a new file for the one that was deleted because both have the same size", async () => {
    const [a, b] = ["a".repeat(5_000), "b".repeat(5_000)];
    await both("a.img", a, a, THEN);
    await begin();
    await rm(at("a.img"));
    await live.save("b.img", b);
    await until("the new file", () => Object.keys(cloud.contents()).includes("b.img"));
    await live.idle();
    expect(cloud.contents()).toEqual(mode === "push" ? { "b.img": b } : { "a.img": a, "b.img": b });
  });

  it("moves a file it never had to read, instead of sending it again", async () => {
    const file = await both("a.img", "a".repeat(5_000), "a".repeat(5_000), THEN);
    await begin();
    await rename(at("a.img"), at("b.img"));
    await until("the new name", () => file.name === "b.img");
    await again();
    expect(sent()).toEqual([]);
    expect(cloud.files.size).toBe(1);
    noConflict();
  });
});

describe("an upload pair: a tracked file", () => {
  /** Large enough to be renamed on the server; a smaller one is sent again. */
  const SAME = "the same".padEnd(5000);
  const EDIT = "the edit".padEnd(5000);
  let file: CloudFile;
  /** One synced file, and the app closed again. */
  beforeEach(async () => {
    cloud = new FakeCloud();
    live = await LivePair.create(cloud, "push-safe");
    await live.save("note.txt", SAME);
    await live.start();
    await live.idle();
    file = cloud.find("note.txt")!;
    await live.engine.stop();
  });

  it("is sent when it was saved while its content was being checked", async () => {
    await utimes(join(live.root, "note.txt"), LATER, LATER);
    hash.after = async (abs) => { hash.after = undefined; await writeFile(abs, EDIT); };
    await live.start();
    await live.idle();
    await live.twoMoreCycles();
    expect(file.history).toEqual([SAME, EDIT]);
    noConflict();
  });

  it("is sent when it was saved while the server was told its new name", async () => {
    await rename(join(live.root, "note.txt"), join(live.root, "renamed.txt"));
    cloud.before.renameFile = () => writeFile(join(live.root, "renamed.txt"), EDIT);
    await live.start();
    await live.idle();
    expect(file.name).toBe("renamed.txt");
    await live.twoMoreCycles();
    expect(cloud.contents()).toEqual({ "renamed.txt": EDIT });
    expect(file.history).toEqual([SAME, EDIT]);
    noConflict();
  });

  it("is not read or sent again after a rename", async () => {
    await rename(join(live.root, "note.txt"), join(live.root, "renamed.txt"));
    await live.start();
    await live.idle();
    hash.read.length = 0;
    await live.twoMoreCycles();
    expect(cloud.contents()).toEqual({ "renamed.txt": SAME });
    expect(file.history).toEqual([SAME]);
    expect(hash.read).toEqual([]);
    noConflict();
  });
});
