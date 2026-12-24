// @vitest-environment node
//
// What a pair leaves out stays on this computer, whichever way a change is
// noticed: by the first scan, by either watcher, or by work left over from the
// last run. On Linux the files in an excluded folder were sent the moment they
// were saved, because only their own names were compared with the list.
import { rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeCloud, LivePair, sleep, until } from "./live-pair.testing";
import type { SyncMode } from "./types";

// Linux watches with chokidar, which runs on every system: a test asks for one.
const watch = vi.hoisted(() => ({ kind: "native" as "native" | "chokidar" }));
vi.mock("./native-watcher", async (original) => {
  const real = await original<typeof import("./native-watcher")>();
  return { ...real, nativeRecursiveWatchSupported: () => watch.kind === "native" && real.nativeRecursiveWatchSupported() };
});

vi.setConfig({ testTimeout: 60_000 }); // real folders, watchers and settle times

const MODES: SyncMode[] = ["two-way", "push", "push-safe", "pull", "pull-safe"];
const UPLOADING = MODES.filter((m) => !m.startsWith("pull"));
const DOWNLOADING = MODES.filter((m) => !m.startsWith("push"));

let live: LivePair;
let cloud: FakeCloud;
afterEach(async () => {
  await live.close();
  watch.kind = "native";
});

async function open(mode: SyncMode, excludedPatterns: string[]): Promise<void> {
  cloud = new FakeCloud();
  live = await LivePair.create(cloud, mode, { pair: { excludedPatterns } });
}

/** Starts the pair and waits until its watcher has read the tree. */
async function start(): Promise<void> {
  await live.start();
  await live.idle();
  if (watch.kind === "native" || !live.rt.watcher) return;
  await until("the watcher to be ready", () => live.rt.watcher.watcher?._readyEmitted === true);
  await sleep(500); // macOS takes a moment longer to report changes to it
}

const onServer = (): Record<string, string> => cloud.tree();
const serverFolders = (): string[] => [...cloud.folders.keys()].map((id) => cloud.pathOf(id)).sort();
function removeFromServer(relPath: string): void {
  for (const f of cloud.files.values()) if ([cloud.pathOf(f.folderId), f.name].filter(Boolean).join("/") === relPath) cloud.removeId(f.id);
}

describe.each(["chokidar", "native"] as const)("files saved in an excluded folder while the app runs (%s)", (kind) => {
  it.each(UPLOADING)("%s: none of them is sent", async (mode) => {
    await open(mode, ["node_modules", "private"]);
    watch.kind = kind;
    await live.save("docs/a.txt", "a");
    await live.save("app/a.txt", "a");
    await live.save("private/old.txt", "secret");
    await live.save("node_modules/pkg/old.js", "x");
    await start();

    await live.save("private/salary.txt", "secret");
    await live.save("private/new/deep.txt", "secret");
    await live.save("node_modules/pkg/index.js", "x");
    await live.save("app/node_modules/pkg/index.js", "x");
    await live.save("docs/b.txt", "b");
    await until("the file that is synced", () => "docs/b.txt" in onServer());
    await live.idle(800);

    expect(onServer()).toEqual({ "app/a.txt": "a", "docs/a.txt": "a", "docs/b.txt": "b" });
    expect(serverFolders()).toEqual(["app", "docs"]);
  });

  it.each<SyncMode>(["push", "push-safe"])("%s: a synced file moved into one is not moved there on the server", async (mode) => {
    await open(mode, ["private"]);
    watch.kind = kind;
    await live.save("docs/big.txt", "x".repeat(5_000));
    await live.save("private/old.txt", "secret");
    await start();

    await rename(join(live.root, "docs/big.txt"), join(live.root, "private/big.txt"));
    await live.save("docs/later.txt", "later");
    await until("the next file", () => "docs/later.txt" in onServer());
    await live.idle(800);

    // For a pair that mirrors deletions it has left the synced folder.
    expect(Object.keys(onServer())).toEqual([...(mode === "push-safe" ? ["docs/big.txt"] : []), "docs/later.txt"]);
    expect(cloud.trash).toHaveLength(mode === "push" ? 1 : 0);
    expect(serverFolders()).toEqual(["docs"]);
  });
});

describe("the engine looks at the whole path itself", () => {
  it.each<SyncMode>(["push", "push-safe"])("%s: an event from an excluded folder changes nothing, whoever reports it", async (mode) => {
    await open(mode, ["node_modules", "private"]);
    await live.save("docs/a.txt", "a");
    await live.save("private/salary.txt", "secret");
    await live.save("app/node_modules/pkg/index.js", "x");
    await live.save("app/.git/config", "[core]");
    await start();
    const before = cloud.calls.length;
    const at = (rel: string): string => join(live.root, rel);
    await live.engine.handleLocalChanges("pair", [
      { type: "addDir", path: at("private") },
      { type: "add", path: at("private/salary.txt") },
      { type: "addDir", path: at("app/node_modules/pkg") },
      { type: "change", path: at("app/node_modules/pkg/index.js") },
      { type: "add", path: at("app/.git/config") },
      { type: "unlink", path: at("private/gone.txt") },
      { type: "unlinkDir", path: at("node_modules/gone") },
    ]);
    await live.idle();
    expect(onServer()).toEqual({ "docs/a.txt": "a" });
    expect(serverFolders()).toEqual(["app", "docs"]);
    expect(cloud.calls.slice(before)).toEqual([]);
  });

  it("push-safe: an upload that was left over from the last run is dropped", async () => {
    await open("push-safe", ["private"]);
    await live.save("docs/a.txt", "a");
    await live.save("private/salary.txt", "secret");
    live.prepare = (engine) => {
      engine.index.enqueueOps("pair", [
        { kind: "create-remote-folder", payload: { kind: "create-remote-folder", relPath: "private" } },
        { kind: "upload-new", payload: { kind: "upload-new", relPath: "private/salary.txt", sizeBytes: 6 } },
      ], Date.now());
    };
    await start();
    expect(onServer()).toEqual({ "docs/a.txt": "a" });
    expect(serverFolders()).toEqual(["docs"]);
    expect(live.engine.index.countOpsByState("pair", "pending")).toBe(0);
  });
});

/** What a person writes to leave out one folder, one kind of file in a folder, and a folder wherever it is. */
const WITH_SLASH = ["private/cache/", "sub/*.tmp", "node_modules/"];
const LEFT_OUT = {
  "app/node_modules/m.js": "module",
  "private/cache/a.txt": "secret",
  "private/cache/deep/b.txt": "secret too",
  "sub/x.tmp": "scratch",
};
const SYNCED = {
  "app/main.js": "main",
  "cache/c.txt": "another cache",
  "private/plan.txt": "plan",
  "sub/deep/y.tmp": "deeper",
  "sub/x.txt": "text",
};

describe("patterns with a slash", () => {
  it.each(UPLOADING)("%s: what they leave out is not sent by the first scan", async (mode) => {
    await open(mode, WITH_SLASH);
    for (const [rel, content] of Object.entries({ ...LEFT_OUT, ...SYNCED })) await live.save(rel, content);
    await start();
    expect(onServer()).toEqual(SYNCED);
    expect(serverFolders()).toEqual(["app", "cache", "private", "sub", "sub/deep"]);
  });

  it("two-way: nor when a large folder is planned in parts", async () => {
    await open("two-way", WITH_SLASH);
    live.prepare = (engine) => { engine.fullPlanWindow = () => 1; };
    for (const [rel, content] of Object.entries({ ...LEFT_OUT, ...SYNCED })) await live.save(rel, content);
    cloud.putAt("sub/z.txt", "from the server");
    await start();
    expect(onServer()).toEqual({ ...SYNCED, "sub/z.txt": "from the server" });
  });

  it.each(["chokidar", "native"] as const)("not while the app runs either (%s)", async (kind) => {
    for (const mode of UPLOADING) {
      await open(mode, WITH_SLASH);
      watch.kind = kind;
      // The folders are there already: a watcher may miss a file that is saved
      // while it still opens the folder made for it.
      const all = Object.entries({ ...LEFT_OUT, ...SYNCED });
      for (const [rel] of all) await live.save(join(dirname(rel), "old.txt"), "old");
      await start();
      const before = onServer();
      expect(Object.keys(before)).toEqual(["app/old.txt", "cache/old.txt", "private/old.txt", "sub/deep/old.txt", "sub/old.txt"]);
      for (const [rel, content] of all) await live.save(rel, content);
      await until("everything else", () => Object.keys(SYNCED).every((rel) => rel in onServer()));
      await live.idle(800);
      expect(onServer()).toEqual({ ...before, ...SYNCED });
      if (mode !== UPLOADING.at(-1)) await live.close();
    }
  });

  it.each(DOWNLOADING)("%s: what they leave out is not fetched", async (mode) => {
    await open(mode, WITH_SLASH);
    for (const [rel, content] of Object.entries({ ...LEFT_OUT, ...SYNCED })) cloud.putAt(rel, content);
    await start();
    expect(await live.disk()).toEqual(SYNCED);
    cloud.putAt("private/cache/later.txt", "secret");
    cloud.putAt("private/later.txt", "later");
    await until("the later file", async () => "private/later.txt" in (await live.disk()));
    await live.idle();
    expect(await live.disk()).toEqual({ ...SYNCED, "private/later.txt": "later" });
  });

  it("pull: the clean-up of broken downloads stays out of them", async () => {
    await open("pull", WITH_SLASH);
    await live.save("private/cache/mine.dosya-sync-tmp", "not ours");
    await live.save("private/broken.txt.dosya-sync-tmp", "half");
    await start();
    expect(await live.disk()).toEqual({ "private/cache/mine.dosya-sync-tmp": "not ours" });
  });
});

describe("a file that was synced before it was left out", () => {
  it.each(MODES)("%s: is only forgotten, it stays here and on the server", async (mode) => {
    await open(mode, []);
    const all = { ...LEFT_OUT, ...SYNCED };
    for (const [rel, content] of Object.entries(all)) await (mode.startsWith("push") ? live.save(rel, content) : cloud.putAt(rel, content));
    await start();
    await live.twoMoreCycles();
    expect(await live.disk()).toEqual(all);
    expect(onServer()).toEqual(all);

    // The same list as before means more after an update.
    live.pair.excludedPatterns = WITH_SLASH;
    await live.restart();
    await live.idle();
    await live.twoMoreCycles();
    expect(await live.disk()).toEqual(all);
    expect(onServer()).toEqual(all);
    expect(live.log.filter((l) => l.includes("are excluded now"))).toEqual(["4 synced file(s) are excluded now. They stay here and on the server, but changes are no longer synced."]);

    // What happens to it on one side is no business of the other one.
    await live.save("private/cache/a.txt", "changed here");
    await rm(join(live.root, "sub/x.tmp"));
    cloud.putAt("app/node_modules/m.js", "changed there");
    removeFromServer("private/cache/deep/b.txt");
    await live.twoMoreCycles();
    await live.restart();
    await live.idle();
    await live.twoMoreCycles();
    const { "sub/x.tmp": _here, ...stillHere } = all;
    const { "private/cache/deep/b.txt": _there, ...stillThere } = all;
    expect(await live.disk()).toEqual({ ...stillHere, "private/cache/a.txt": "changed here" });
    expect(onServer()).toEqual({ ...stillThere, "app/node_modules/m.js": "changed there" });

    // Not even when the folder it lies in is deleted on one side.
    if (mode.startsWith("pull")) {
      removeFromServer("private/plan.txt");
      await live.twoMoreCycles();
      expect(Object.keys(await live.disk())).toEqual(expect.arrayContaining(["private/cache/a.txt", "private/cache/deep/b.txt"]));
      expect(live.trashed).toEqual(mode === "pull" ? ["plan.txt=plan"] : []);
    } else {
      await rm(join(live.root, "private"), { recursive: true });
      await live.save("sub/last.txt", "last");
      await until("the last file", () => "sub/last.txt" in onServer());
      await live.idle(800);
      expect(onServer()).toMatchObject({ "private/cache/a.txt": "secret" });
      expect(cloud.trash).toEqual(["b.txt=secret too", ...(mode === "push-safe" ? [] : ["plan.txt=plan"])]);
    }
    expect(live.errors()).toEqual([]);
  });
});
