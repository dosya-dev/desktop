// @vitest-environment node
//
// A file changed here and on the server, in a pair that only uploads. This
// computer is the source of such a pair, so its file keeps the name; the
// server's version stays on the server as a conflict copy beside it. The local
// file used to be renamed instead, the mirror read that as a deletion, and the
// other person's version was deleted while the app said both were kept.
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isConflictCopyName } from "./conflict-name";
import { FakeCloud, LivePair, sleep, until } from "./live-pair.testing";
import { RateLimitError } from "./remote-client";
import type { SyncMode } from "./types";

vi.setConfig({ testTimeout: 60_000 }); // real folders, watchers and settle times

const FIRST = "first version, mine";
const MINE = "my second version, longer than before";
const THEIRS = "changed by a colleague on the web";

let live: LivePair;
let cloud: FakeCloud;
afterEach(async () => { await live.close(); });

async function synced(mode: SyncMode, opts: Parameters<typeof LivePair.create>[2] = {}, name = "note.txt"): Promise<string> {
  cloud = new FakeCloud();
  live = await LivePair.create(cloud, mode, opts);
  await live.save(name, FIRST);
  await live.start();
  await until("the first upload", () => cloud.files.size === 1);
  await live.idle();
  return [...cloud.files.keys()][0];
}

/** Long enough for a deletion the watcher would have sent by now. */
const afterTheWatcher = async (): Promise<void> => {
  await sleep(600);
  await live.idle();
};

/** The colleague saves on the web, then I save here, and the pair settles. */
async function bothChange(mine = MINE, theirs = THEIRS): Promise<void> {
  const refusals = (): number => live.log.filter((l) => l.includes("changed on the server since it was last synced")).length;
  const before = refusals();
  cloud.put("note.txt", theirs);
  await live.save("note.txt", mine);
  await until("the server to refuse the outdated version", () => refusals() > before);
  await afterTheWatcher();
}

const copies = (): string[] => Object.entries(cloud.contents()).filter(([name]) => isConflictCopyName(name)).map(([, content]) => content);

async function expectBothKept(id: string, theirs: string[] = [THEIRS], mine = MINE): Promise<void> {
  expect(await live.disk()).toEqual({ "note.txt": mine });
  expect(cloud.files.get(id)?.name).toBe("note.txt");
  expect(cloud.contents()["note.txt"]).toBe(mine);
  expect(copies().sort()).toEqual([...theirs].sort());
  expect(cloud.trash).toEqual([]);
  expect(live.trashed).toEqual([]);
  expect(live.conflicts()).toEqual([]);
  expect(live.errors()).toEqual([]);
}

describe.each<SyncMode>(["push", "push-safe"])("%s: a file changed here and on the server", (mode) => {
  it("keeps both, my file under its name and the other version as a copy on the server", async () => {
    const id = await synced(mode);
    await bothChange();
    await expectBothKept(id);
    expect(live.notice("conflict-copy")).toMatch(/Both versions were kept/);

    await live.twoMoreCycles();
    await expectBothKept(id);
    await live.restart();
    await live.idle();
    await live.twoMoreCycles();
    await expectBothKept(id);
    // Nothing was fetched that an upload pair never asked for.
    expect(cloud.calls.filter((c) => c.startsWith("fetch"))).toEqual([]);

    // The pair goes on as usual: the next save is one more version.
    await live.save("note.txt", "my third version");
    await until("the third version", () => cloud.contents()["note.txt"] === "my third version");
    await live.idle();
    expect(copies()).toEqual([THEIRS]);
  });

  it("asks when the same file comes back within the hour, and keeps both when told to", async () => {
    const id = await synced(mode);
    await bothChange();
    await bothChange("mine again", "the colleague again");
    expect(live.conflicts()).toHaveLength(1);
    expect(cloud.contents()["note.txt"]).toBe("the colleague again");
    // The card describes what the server holds now, not what it held last time.
    expect(live.conflicts()[0].remoteSizeBytes).toBe("the colleague again".length);

    await live.engine.resolveConflict(live.conflicts()[0].id, "keep-both");
    await live.idle();
    await expectBothKept(id, [THEIRS, "the colleague again"], "mine again");
    await live.twoMoreCycles();
    await live.restart();
    await live.idle();
    await expectBothKept(id, [THEIRS, "the colleague again"], "mine again");
  });

  it("keeps my version over theirs, which stays in the file's versions", async () => {
    const id = await synced(mode);
    await bothChange();
    await bothChange("mine again", "the colleague again");
    await live.engine.resolveConflict(live.conflicts()[0].id, "keep-local");
    await live.idle();
    await live.twoMoreCycles();
    await live.restart();
    await live.idle();
    await expectBothKept(id, [THEIRS], "mine again");
    expect(cloud.files.get(id)?.history).toEqual([FIRST, THEIRS, MINE, "the colleague again", "mine again"]);
  });

  it("sends my version as a new file when theirs was deleted while I was being asked", async () => {
    const id = await synced(mode);
    await bothChange();
    await bothChange("mine again", "the colleague again");
    cloud.removeId(id);
    await live.engine.resolveConflict(live.conflicts()[0].id, "keep-local");
    await live.idle();
    await live.twoMoreCycles();
    expect(await live.disk()).toEqual({ "note.txt": "mine again" });
    expect(cloud.contents()["note.txt"]).toBe("mine again");
    expect(copies()).toEqual([THEIRS]);
    expect(cloud.trash).toEqual(["note.txt=the colleague again"]);
    expect(live.conflicts()).toEqual([]);
    expect(live.errors()).toEqual([]);
  });

  it("keeps the server's version, here as well", async () => {
    const id = await synced(mode);
    await bothChange();
    await bothChange("mine again", "the colleague again");
    await live.engine.resolveConflict(live.conflicts()[0].id, "keep-remote");
    await live.idle();

    const theirsEverywhere = async (): Promise<void> => {
      expect(await live.disk()).toEqual({ "note.txt": "the colleague again" });
      expect(live.trashed).toEqual(["note.txt=mine again"]);
      expect(cloud.files.get(id)?.bytes.toString()).toBe("the colleague again");
      expect(cloud.trash).toEqual([]);
      expect(live.conflicts()).toEqual([]);
      expect(live.errors()).toEqual([]);
    };
    await theirsEverywhere();
    await afterTheWatcher();
    await live.twoMoreCycles();
    await live.restart();
    await live.idle();
    await theirsEverywhere();

    // An edit right after taking the server's version is an edit like any other.
    await live.save("note.txt", "edited after that");
    await until("the edit", () => cloud.contents()["note.txt"] === "edited after that");
  });
});

describe("a file changed here and on the server, when something goes wrong", () => {
  it("leaves my file alone when the server's version cannot be fetched", async () => {
    await synced("push");
    await bothChange();
    await bothChange("mine again", "the colleague again");
    cloud.before.downloadFile = () => { throw new Error("Download failed: HTTP 500"); };
    await expect(live.engine.resolveConflict(live.conflicts()[0].id, "keep-remote")).rejects.toThrow("HTTP 500");
    expect(await live.disk()).toEqual({ "note.txt": "mine again" });
    expect(live.trashed).toEqual([]);
    expect(live.conflicts()).toHaveLength(1);

    cloud.before.downloadFile = undefined;
    await live.engine.resolveConflict(live.conflicts()[0].id, "keep-remote");
    expect(await live.disk()).toEqual({ "note.txt": "the colleague again" });
    expect(cloud.trash).toEqual([]);
  });

  it("changes nothing and asks when the server refuses the copy", async () => {
    await synced("push");
    cloud.before.copy = () => { throw new Error("You don't have permission to copy files"); };
    await bothChange();
    expect(await live.disk()).toEqual({ "note.txt": MINE });
    expect(cloud.contents()).toEqual({ "note.txt": THEIRS });
    expect(cloud.trash).toEqual([]);
    expect(live.conflicts()).toHaveLength(1);
    expect(live.notice("conflict-copy")).toBeUndefined();
    expect(live.log.join("\n")).toMatch(/note\.txt.*You don't have permission to copy files/);
  });

  it("does not wait for its own transfer slot", async () => {
    const id = await synced("push", { config: { maxConcurrentTransfers: 1 } });
    await bothChange();
    await expectBothKept(id);
  });

  it("makes no copy when only the answer of my own upload was lost", async () => {
    await synced("push");
    cloud.after.uploadFile = () => { cloud.after.uploadFile = undefined; throw new Error("socket hang up"); };
    await live.save("note.txt", MINE);
    await until("the lost answer", () => live.errors().length === 1);
    await live.idle();
    live.engine.retryFileErrors(live.pair.id);
    await until("the retry", () => live.log.some((l) => l.includes("changed on the server since it was last synced")));
    await live.idle();
    await live.twoMoreCycles();
    expect(cloud.contents()).toEqual({ "note.txt": MINE });
    expect(cloud.trash).toEqual([]);
    expect(live.conflicts()).toEqual([]);
    expect(live.errors()).toEqual([]);
    expect(live.notice("conflict-copy")).toBeUndefined();
  });

  it("finishes after the app was closed between the copy and the upload", async () => {
    const id = await synced("push");
    cloud.after.copy = () => { cloud.before.uploadFile = () => { throw new Error("the app is closing"); }; };
    await bothChange();
    expect(copies()).toEqual([THEIRS]);
    expect(cloud.contents()["note.txt"]).toBe(THEIRS);
    cloud.after.copy = undefined;
    cloud.before.uploadFile = undefined;
    await live.restart();
    await until("my version", () => cloud.contents()["note.txt"] === MINE);
    await live.idle();
    await expectBothKept(id);
  });

  it("still sends an edit of the same size after its upload failed twice", async () => {
    const id = await synced("push");
    const edit = "other version, mine";
    expect(edit).toHaveLength(FIRST.length);
    cloud.after.copy = () => { cloud.before.uploadFile = () => { throw new Error("Upload failed: HTTP 500"); }; };
    await bothChange(edit);
    await live.twoMoreCycles();
    expect(cloud.contents()["note.txt"]).toBe(THEIRS);
    cloud.before.uploadFile = undefined;
    await live.twoMoreCycles();
    await expectBothKept(id, [THEIRS], edit);
  });

  it("finds its copy again when the answer to it was lost", async () => {
    const id = await synced("push");
    cloud.after.copy = () => { cloud.after.copy = undefined; throw new Error("socket hang up"); };
    await bothChange();
    expect(live.conflicts()).toHaveLength(1);
    await live.engine.resolveConflict(live.conflicts()[0].id, "keep-both");
    await live.idle();
    await expectBothKept(id);
  });

  it("takes the next name when another file has that one", async () => {
    await synced("push");
    cloud.before.copy = (_id: string, name: string) => { cloud.before.copy = undefined; cloud.put(name, "not that version"); };
    await bothChange();
    expect(copies().sort()).toEqual([THEIRS, "not that version"].sort());
    expect(cloud.contents()["note.txt"]).toBe(MINE);
    expect(live.conflicts()).toEqual([]);
  });

  it("goes on by itself when a rate limit comes in the middle", async () => {
    const id = await synced("push");
    cloud.before.copy = () => { cloud.before.copy = undefined; throw new RateLimitError(100); };
    cloud.put("note.txt", THEIRS);
    await live.save("note.txt", MINE);
    await until("my version", () => cloud.contents()["note.txt"] === MINE);
    await live.idle();
    await expectBothKept(id);
  });

  it("puts the copy in the folder of the file", async () => {
    await synced("push", {}, "docs/note.txt");
    const docs = [...cloud.folders.values()][0].id;
    cloud.put("note.txt", THEIRS, { folderId: docs });
    await live.save("docs/note.txt", MINE);
    await until("my version", () => cloud.contents()["note.txt"] === MINE);
    await afterTheWatcher();
    expect(copies()).toEqual([THEIRS]);
    expect([...cloud.files.values()].map((f) => f.folderId)).toEqual([docs, docs]);
    expect(await live.disk()).toEqual({ "docs/note.txt": MINE });
  });

  it("does not delete a server version that still waits for an answer", async () => {
    const id = await synced("push");
    await bothChange();
    await bothChange("mine again", "the colleague again");
    expect(live.conflicts()).toHaveLength(1);
    await rm(join(live.root, "note.txt"));
    await until("the deletion to be judged", () => live.errors().length === 1 || cloud.trash.length > 0);
    await live.idle();
    expect(cloud.trash).toEqual([]);
    expect(live.errors()[0].error).toMatch(/its copy on the server was kept/);
    // The card still brings it here, and then the pair is a mirror again.
    await live.engine.resolveConflict(live.conflicts()[0].id, "keep-remote");
    expect(await live.disk()).toEqual({ "note.txt": "the colleague again" });
    expect(live.errors()).toEqual([]);
    await rm(join(live.root, "note.txt"));
    await until("the deletion on the server", () => !cloud.files.has(id));
    expect(cloud.trash).toEqual(["note.txt=the colleague again"]);
  });

  it("keeps both for a file it would not write here", async () => {
    await synced("push", {}, ".npmrc");
    cloud.put(".npmrc", THEIRS);
    await live.save(".npmrc", MINE);
    await until("my version", () => cloud.contents()[".npmrc"] === MINE);
    await live.idle();
    expect(copies()).toEqual([THEIRS]);
    expect(await live.disk()).toEqual({ ".npmrc": MINE });
    expect(live.conflicts()).toEqual([]);
    expect(live.errors()).toEqual([]);
  });
});

describe("two-way: a file changed here and on the server", () => {
  it("lists a conflict copy that could not be sent as an upload, and asks nothing", async () => {
    await synced("two-way");
    cloud.before.uploadFile = () => { throw new Error("Upload failed: HTTP 500"); };
    cloud.put("note.txt", THEIRS);
    await live.save("note.txt", MINE);
    await until("the copy here", async () => Object.keys(await live.disk()).some(isConflictCopyName));
    await until("their version here", async () => (await live.disk())["note.txt"] === THEIRS);
    await live.idle();
    expect(live.conflicts()).toEqual([]);
    expect(live.errors().map((e) => e.filePath).filter(isConflictCopyName)).toHaveLength(1);

    cloud.before.uploadFile = undefined;
    await live.twoMoreCycles();
    expect(Object.values(await live.disk()).sort()).toEqual([MINE, THEIRS].sort());
    expect(cloud.contents()).toEqual(await live.disk());
    expect(live.errors()).toEqual([]);
    expect(live.conflicts()).toEqual([]);
  });
});
