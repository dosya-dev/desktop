// @vitest-environment node
//
// Names near the longest a disk can hold. Both versions of such a file are
// kept like those of any other, and a name this disk has no room for is listed
// with a sentence while the rest of the pair arrives.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isConflictCopyName } from "./conflict-name";
import { FakeCloud, LivePair, until } from "./live-pair.testing";
import type { SyncMode } from "./types";

vi.setConfig({ testTimeout: 60_000 }); // real folders, watchers and settle times

const UPLOADING: SyncMode[] = ["push", "push-safe"];
const DOWNLOADING: SyncMode[] = ["two-way", "pull", "pull-safe"];

let live: LivePair;
let cloud: FakeCloud;
async function open(mode: SyncMode, opts: Parameters<typeof LivePair.create>[2] = {}): Promise<void> {
  cloud = new FakeCloud();
  live = await LivePair.create(cloud, mode, opts);
}
afterEach(async () => { await live.close(); });

/** Path to message of every row on the Sync page. */
const rows = (): Record<string, string> => Object.fromEntries(live.errors().map((e) => [e.filePath, e.error]));

describe("a file with the longest name there is, changed here and on the server", () => {
  const NAME = "n".repeat(251) + ".txt";

  /** In step first, then a change on both sides, and the pair settles. */
  async function bothChange(mode: SyncMode, settled: () => boolean): Promise<void> {
    if (UPLOADING.includes(mode)) await live.save(NAME, "first");
    else cloud.put(NAME, "first");
    await live.start();
    await until("the first copy", async () => cloud.find(NAME) !== undefined && NAME in (await live.disk()));
    await live.idle();
    cloud.put(NAME, "changed on the web");
    await live.save(NAME, "changed here, a longer text");
    await until("the conflict to be settled", settled);
    await live.idle();
    await live.twoMoreCycles();
  }
  /** Splits what is there into the file and its copy, whose name has to be a good one. */
  function split(files: Record<string, string>): { file: string; copy: string } {
    const { [NAME]: file, ...others } = files;
    const names = Object.keys(others);
    expect(names).toHaveLength(1);
    expect(names[0].length).toBeLessThanOrEqual(255);
    expect(isConflictCopyName(names[0])).toBe(true);
    expect(names[0].endsWith(".txt")).toBe(true);
    return { file, copy: others[names[0]] };
  }
  const copyThere = (files: Record<string, string>): boolean => Object.keys(files).some(isConflictCopyName);
  const nothingLost = (): void => {
    expect(rows()).toEqual({});
    expect(live.conflicts()).toEqual([]);
    expect(cloud.trash).toEqual([]);
    expect(live.trashed).toEqual([]);
  };

  it("two-way: both versions are kept, here and on the server", async () => {
    await open("two-way");
    await bothChange("two-way", () => copyThere(cloud.contents()));
    expect(split(await live.disk())).toEqual({ file: "changed on the web", copy: "changed here, a longer text" });
    expect(cloud.contents()).toEqual(await live.disk());
    nothingLost();
  });

  it.each(UPLOADING)("%s: the server's version is kept beside it on the server", async (mode) => {
    await open(mode);
    await bothChange(mode, () => copyThere(cloud.contents()));
    expect(split(cloud.contents())).toEqual({ file: "changed here, a longer text", copy: "changed on the web" });
    expect(await live.disk()).toEqual({ [NAME]: "changed here, a longer text" });
    nothingLost();
  });

  it.each<SyncMode>(["pull", "pull-safe"])("%s: the version made here is kept beside it", async (mode) => {
    await open(mode);
    let here: Record<string, string> = {};
    await bothChange(mode, () => { void live.disk().then((d) => { here = d; }); return copyThere(here) && NAME in here; });
    expect(split(await live.disk())).toEqual({ file: "changed on the web", copy: "changed here, a longer text" });
    expect(cloud.contents()).toEqual({ [NAME]: "changed on the web" });
    nothingLost();
  });

  it("two-way: both are kept when the user asks for it", async () => {
    await open("two-way");
    await bothChange("two-way", () => copyThere(cloud.contents()));
    // The same file again within the hour is a question for the user.
    cloud.put(NAME, "changed on the web again");
    await live.save(NAME, "changed here again");
    await until("the question", () => live.conflicts().length === 1);
    await live.idle();
    await live.engine.resolveConflict(live.conflicts()[0].id, "keep-both");
    await until("the file to be back", async () => (await live.disk())[NAME] === "changed on the web again");
    await live.idle();
    const { [NAME]: file, ...copies } = await live.disk();
    expect(file).toBe("changed on the web again");
    expect(Object.values(copies).sort()).toEqual(["changed here again", "changed here, a longer text"]);
    for (const name of Object.keys(copies)) expect(isConflictCopyName(name) && name.length <= 255, name).toBe(true);
    expect(cloud.contents()).toEqual(await live.disk());
    nothingLost();
  });
});

describe("a file with the longest name there is, deleted on the server", () => {
  const NAME = "n".repeat(251) + ".txt";

  // A network drive has no trash, so the file goes to the folder's own one.
  it("two-way: goes to the trash folder beside an earlier one of that name", async () => {
    await open("two-way");
    live.prepare = (engine) => { engine.env = { ...engine.env, trashItem: async () => { throw new Error("no trash on this drive"); } }; };
    await live.start();
    for (const content of ["first", "second"]) {
      cloud.put(NAME, content);
      await until(`the ${content} one`, async () => (await live.disk())[NAME] === content);
      await live.idle();
      cloud.remove(NAME);
      await until(`the ${content} one to go`, async () => !(NAME in (await live.disk())));
      await live.idle();
    }
    const files = await live.disk();
    expect(Object.values(files).sort()).toEqual(["first", "second"]);
    for (const path of Object.keys(files)) {
      const name = path.replace(".dosya-trash/", "");
      expect(name.length).toBeLessThanOrEqual(255);
      expect(name).toMatch(/^n+( \(\d\))?\.txt$/);
    }
    expect(rows()).toEqual({});
  });
});

describe("a name this disk has no room for", () => {
  const FILE = "f".repeat(300) + ".txt";
  const FOLDER = "d".repeat(300);
  const sentence = (name: string): string => `The name "${name}" is too long for this computer's disk. Rename it on the web to sync it.`;

  it.each(DOWNLOADING)("%s: is listed with a sentence, and everything else arrives", async (mode) => {
    await open(mode);
    cloud.put("a.txt", "a");
    cloud.put(FILE, "x");
    cloud.put("z.txt", "z");
    cloud.putAt(`${FOLDER}/inside.txt`, "inside");
    cloud.putAt("docs/b.txt", "b");
    await live.start();
    await live.idle();

    expect(await live.disk()).toEqual({ "a.txt": "a", "docs/b.txt": "b", "z.txt": "z" });
    expect(rows()[FILE]).toBe(sentence(FILE));
    expect(rows()[`${FOLDER}/inside.txt`]).toBe(sentence(FOLDER));
    // It is still on the server, and the pair goes on.
    await live.twoMoreCycles();
    await live.restart();
    await live.idle();
    cloud.put("later.txt", "later");
    await until("the file added afterwards", async () => "later.txt" in (await live.disk()));
    await live.idle();
    expect(cloud.find(FILE)).toBeDefined();
    expect(Object.keys(cloud.tree())).toContain(`${FOLDER}/inside.txt`);
    expect(cloud.trash).toEqual([]);
    // Said once in the Activity, not with every look at the server.
    expect(live.log.filter((l) => l.includes(FILE))).toEqual([sentence(FILE)]);
  });

  it.each(DOWNLOADING.flatMap((mode) => [[mode, "at once"], [mode, "after a restart"]] as const))("%s: arrives %s when it has a shorter name, and its row goes", async (mode, when) => {
    await open(mode);
    cloud.put(FILE, "x");
    cloud.putAt(`${FOLDER}/inside.txt`, "inside");
    await live.start();
    await live.idle();
    expect(Object.keys(rows())).toEqual(expect.arrayContaining([FILE, `${FOLDER}/inside.txt`]));
    if (when === "after a restart") await live.engine.stop();

    const now = Math.floor(Date.now() / 1000) + 2;
    Object.assign(cloud.find(FILE)!, { name: "file.txt", updatedAt: now });
    for (const f of cloud.folders.values()) if (f.name === FOLDER) f.name = "folder";
    for (const f of cloud.files.values()) if (f.name === "inside.txt") f.updatedAt = now;
    if (when === "after a restart") await live.start();
    await until("both files", async () => Object.keys(await live.disk()).length === 2);
    await live.idle();
    expect(await live.disk()).toEqual({ "file.txt": "x", "folder/inside.txt": "inside" });
    expect(rows()).toEqual({});
  });

  // 304 bytes in 104 characters: too long for a disk that counts bytes, as
  // Linux does, and a name like any other on macOS and Windows.
  it("is measured the way the disk measures it", async () => {
    const name = "\u65e5".repeat(100) + ".txt";
    const probe = await mkdtemp(join(tmpdir(), "dosya-long-name-"));
    const takesIt = await writeFile(join(probe, name), "x").then(() => true, () => false);
    await rm(probe, { recursive: true, force: true });

    await open("two-way");
    cloud.put(name, "x");
    cloud.put("a.txt", "a");
    await live.start();
    await live.idle();
    expect(await live.disk()).toEqual({ "a.txt": "a", ...(takesIt ? { [name]: "x" } : {}) });
    expect(rows()).toEqual(takesIt ? {} : { [name]: sentence(name) });
  });
});
