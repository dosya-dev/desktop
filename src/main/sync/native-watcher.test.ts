// @vitest-environment node
//
// Runs on vitest for the same reason as local-watcher.test.ts: the module
// graph uses extensionless relative imports that node:test cannot resolve.
import { describe, expect, test } from "vitest";
import { mkdtemp, mkdir, rename, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { NativeRecursiveWatcher, type MissingDescription, type NativeWatcherOptions } from "./native-watcher";
import { LocalWatcher, type WatchEvent } from "./local-watcher";
import { shouldIgnoreEntry } from "./ignore-rules";

/**
 * The mapping from what recursive fs.watch reports (a "rename" or "change"
 * and a relative filename) onto LocalWatcher's vocabulary, driven through a
 * fake fs so each case is exact: no FSEvents latency, no platform variance.
 */

type Entry = { kind: "file" | "dir" | "link" };

function fakeFs(tree: Record<string, Entry["kind"]>) {
  const has = (p: string) => Object.prototype.hasOwnProperty.call(tree, p);
  const stat = (kind: Entry["kind"]) => ({
    isDirectory: () => kind === "dir",
    isFile: () => kind === "file",
    isSymbolicLink: () => kind === "link",
  });
  return {
    tree,
    lstatFn: async (p: string) => {
      // Case-insensitive lookup, like APFS/NTFS: the stored spelling wins.
      const hit = Object.keys(tree).find((k) => k.toLowerCase() === p.toLowerCase());
      if (!hit) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return stat(tree[hit]);
    },
    readdirFn: async (dir: string) => {
      const prefix = dir.endsWith("/") ? dir : `${dir}/`;
      if (!has(dir) && dir !== "/root") throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return Object.keys(tree)
        .filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/"))
        .map((k) => ({ name: k.slice(prefix.length), ...stat(tree[k]) }));
    },
  };
}

function harness(tree: Record<string, Entry["kind"]>, extra: Partial<NativeWatcherOptions> = {}) {
  const fs = fakeFs(tree);
  let listener: ((type: string, filename: string | null) => void) | null = null;
  const events: [string, string][] = [];
  const w = new NativeRecursiveWatcher("/root", {
    isIgnored: (name, isDir, abs) => shouldIgnoreEntry(name, isDir, [], abs),
    foldsCase: true,
    coalesceMs: 1_000_000, // tests flush by hand
    watchFn: (_root, l) => {
      listener = l;
      return { on: () => undefined, close: () => undefined };
    },
    lstatFn: fs.lstatFn,
    readdirFn: fs.readdirFn,
    ...extra,
  });
  for (const ev of ["add", "change", "unlink", "addDir", "unlinkDir", "overflow"]) {
    w.on(ev, (p?: string) => events.push([ev, p ?? ""]));
  }
  w.start();
  return {
    w,
    events,
    fs,
    raw: (type: string, filename: string | null) => listener!(type, filename),
  };
}

describe("NativeRecursiveWatcher event mapping", () => {
  test("a new file is add, an edit is change", async () => {
    const h = harness({ "/root/a.txt": "file", "/root/b.txt": "file" });
    h.raw("rename", "a.txt");
    h.raw("change", "b.txt");
    await h.w.flushNow();
    expect(h.events).toEqual([["add", "/root/a.txt"], ["change", "/root/b.txt"]]);
  });

  test("a burst for one path is coalesced into one event", async () => {
    const h = harness({ "/root/a.txt": "file" });
    h.raw("change", "a.txt");
    h.raw("change", "a.txt");
    h.raw("rename", "a.txt");
    await h.w.flushNow();
    expect(h.events).toEqual([["add", "/root/a.txt"]]);
  });

  test("a vanished untracked or tracked file is unlink", async () => {
    const h = harness({}, { describeMissing: () => ({ kind: "file" }) });
    h.raw("rename", "gone.txt");
    await h.w.flushNow();
    expect(h.events).toEqual([["unlink", "/root/gone.txt"]]);
  });

  test("a vanished tracked folder reports its files, its subfolders and itself", async () => {
    const describe = (abs: string): MissingDescription =>
      abs === "/root/docs"
        ? { kind: "dir", files: ["/root/docs/a.txt", "/root/docs/sub/b.txt"], dirs: ["/root/docs/sub"] }
        : { kind: "unknown" };
    const h = harness({}, { describeMissing: describe });
    h.raw("rename", "docs");
    await h.w.flushNow();
    expect(h.events).toEqual([
      ["unlink", "/root/docs/a.txt"],
      ["unlink", "/root/docs/sub/b.txt"],
      ["unlinkDir", "/root/docs/sub"],
      ["unlinkDir", "/root/docs"],
    ]);
  });

  test("a folder that appears is addDir plus everything inside it", async () => {
    const h = harness({
      "/root/new": "dir",
      "/root/new/a.txt": "file",
      "/root/new/inner": "dir",
      "/root/new/inner/b.txt": "file",
      "/root/new/.git": "dir",
      "/root/new/.git/HEAD": "file",
    });
    h.raw("rename", "new");
    await h.w.flushNow();
    expect(h.events[0]).toEqual(["addDir", "/root/new"]);
    expect(new Set(h.events.slice(1).map((e) => e.join(" ")))).toEqual(new Set([
      "add /root/new/a.txt",
      "addDir /root/new/inner",
      "add /root/new/inner/b.txt",
    ]));
  });

  test("symlinks are never reported, alone or inside a folder that appears", async () => {
    const h = harness({
      "/root/link.txt": "link",
      "/root/new": "dir",
      "/root/new/a.txt": "file",
      "/root/new/escape": "link",
    });
    h.raw("rename", "link.txt");
    h.raw("change", "link.txt");
    h.raw("rename", "new");
    await h.w.flushNow();
    expect(h.events.map((e) => e.join(" "))).toEqual(["addDir /root/new", "add /root/new/a.txt"]);
  });

  test("a metadata change on a folder reports nothing", async () => {
    const h = harness({ "/root/dir": "dir" });
    h.raw("change", "dir");
    await h.w.flushNow();
    expect(h.events).toEqual([]);
  });

  test("a case-only rename reports the old spelling gone and the new one added", async () => {
    // FSEvents reports both names; lstat finds a file under either on a
    // case-insensitive disk. The listing decides.
    const h = harness({ "/root/Report.txt": "file" }, { describeMissing: () => ({ kind: "file" }) });
    h.raw("rename", "report.txt");
    h.raw("rename", "Report.txt");
    await h.w.flushNow();
    expect(h.events).toEqual([["unlink", "/root/report.txt"], ["add", "/root/Report.txt"]]);
  });

  test("the spelling comes from one realpath per path, never a listing of the parent", async () => {
    let listed = 0;
    const tree = { "/root/inbox": "dir", "/root/inbox/Report.txt": "file", "/root/inbox/b.txt": "file" } as const;
    const base = fakeFs({ ...tree });
    const h = harness({ ...tree }, {
      describeMissing: () => ({ kind: "file" }),
      readdirFn: async (d: string) => { listed++; return base.readdirFn(d); },
      realpathFn: async (p: string) => {
        const hit = Object.keys(tree).find((k) => k.toLowerCase() === p.toLowerCase());
        if (!hit) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return hit;
      },
    });
    h.raw("rename", "inbox/report.txt");
    h.raw("rename", "inbox/Report.txt");
    h.raw("rename", "inbox/b.txt");
    await h.w.flushNow();
    expect(h.events).toEqual([["unlink", "/root/inbox/report.txt"], ["add", "/root/inbox/Report.txt"], ["add", "/root/inbox/b.txt"]]);
    expect(listed).toBe(0);
  });

  test("an NFD name from FSEvents is reported in the spelling the disk holds", async () => {
    const nfc = "café.txt";
    const nfd = "café.txt";
    const h = harness({ [`/root/${nfc}`]: "file" });
    // APFS resolves either normalization; the fake lstat needs telling.
    const origLstat = h.fs.lstatFn;
    (h.w as any).opts.lstatFn = async (p: string) => origLstat(p.normalize("NFC"));
    h.raw("change", nfd);
    await h.w.flushNow();
    expect(h.events).toEqual([["change", `/root/${nfc}`]]);
  });

  test("ignored entries and anything under an ignored folder are dropped", async () => {
    const h = harness({
      "/root/.git/index": "file",
      "/root/a.txt.dosya-sync-tmp": "file",
      "/root/~$doc.docx": "file",
      "/root/keep.txt": "file",
    });
    h.raw("change", ".git/index");
    h.raw("rename", "a.txt.dosya-sync-tmp");
    h.raw("rename", "~$doc.docx");
    h.raw("rename", "keep.txt");
    await h.w.flushNow();
    expect(h.events).toEqual([["add", "/root/keep.txt"]]);
  });

  test("a null filename is an overflow", async () => {
    const h = harness({ "/root/a.txt": "file" });
    h.raw("rename", "a.txt");
    h.raw("rename", null);
    await h.w.flushNow();
    expect(h.events).toEqual([["overflow", ""]]);
  });

  test("too many distinct paths in one burst is an overflow", async () => {
    const h = harness({}, { maxRawPaths: 3 });
    for (let i = 0; i < 5; i++) h.raw("rename", `f${i}`);
    await h.w.flushNow();
    expect(h.events[0]).toEqual(["overflow", ""]);
  });

  test("a folder too large to walk entry by entry is an overflow", async () => {
    const tree: Record<string, Entry["kind"]> = { "/root/big": "dir" };
    for (let i = 0; i < 10; i++) tree[`/root/big/f${i}`] = "file";
    const h = harness(tree, { maxWalkEvents: 4 });
    h.raw("rename", "big");
    await h.w.flushNow();
    expect(h.events.at(-1)).toEqual(["overflow", ""]);
    expect(h.events.filter((e) => e[0] === "add").length).toBe(4);
  });

  test("the root's own event (reported by its basename) is dropped", async () => {
    const h = harness({});
    h.raw("change", "root");
    await h.w.flushNow();
    expect(h.events).toEqual([]);
  });

  test("an unreadable path is not reported as deleted", async () => {
    const h = harness({}, {
      lstatFn: async () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); },
      describeMissing: () => ({ kind: "file" }),
    });
    h.raw("rename", "locked.txt");
    await h.w.flushNow();
    expect(h.events).toEqual([]);
  });

  test("nothing is emitted after close()", async () => {
    const h = harness({ "/root/a.txt": "file" });
    h.raw("rename", "a.txt");
    await h.w.close();
    await h.w.flushNow();
    expect(h.events).toEqual([]);
  });
});

describe("LocalWatcher on the native backend", () => {
  const nativeHere = process.platform === "darwin" || process.platform === "win32";

  test.skipIf(!nativeHere)("real fs.watch: add, change, unlink and folders reach a batch", async () => {
    const root = await mkdtemp(join(tmpdir(), "dosya-native-"));
    try {
      await new Promise((r) => setTimeout(r, 100));
      const w = new LocalWatcher(root, 150, 1_000, [], { backend: "native" });
      const batches: WatchEvent[][] = [];
      w.on("batch", (b: WatchEvent[]) => batches.push(b));
      w.start();
      await new Promise((r) => setTimeout(r, 300));
      await mkdir(join(root, "dir"));
      await writeFile(join(root, "dir", "a.txt"), "1");
      await new Promise((r) => setTimeout(r, 1_200));
      await rename(join(root, "dir", "a.txt"), join(root, "dir", "b.txt"));
      await new Promise((r) => setTimeout(r, 1_200));
      await w.stop();
      const seen = batches.flat().map((e) => `${e.type} ${e.path.slice(root.length)}`);
      expect(seen).toContain("addDir /dir");
      expect(seen).toContain("add /dir/a.txt");
      expect(seen).toContain("unlink /dir/a.txt");
      expect(seen).toContain("add /dir/b.txt");
      expect(w.isWatching()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 10_000);

  test("the pending cap flushes the batch whole and reports a cap overflow", async () => {
    class Burst extends LocalWatcher {
      fire: ((p: string) => void) | null = null;
      protected override openWatcher() {
        const self = this;
        return {
          on(ev: string, fn: (...a: any[]) => void) {
            if (ev === "add") self.fire = fn;
            return this;
          },
          close: async () => {},
        };
      }
    }
    const w = new Burst("/x", 60_000, 60_000);
    const overflow: string[] = [];
    let delivered = 0;
    w.on("overflow", (k: string) => overflow.push(k));
    w.on("batch", (b: WatchEvent[]) => { delivered += b.length; });
    w.start();
    for (let i = 0; i < 50_000; i++) w.fire!(`/x/f${i}`);
    expect(delivered).toBe(50_000);
    expect(overflow).toEqual(["cap"]);
    await w.stop();
  });
});

describe("native watcher limits from the device tier", () => {
  test("resolveParallel bounds the lstat calls in flight; maxRawPaths bounds a burst", async () => {
    const tree: Record<string, Entry["kind"]> = {};
    for (let i = 0; i < 40; i++) tree[`/root/f${i}`] = "file";
    let inFlight = 0;
    let peak = 0;
    const base = fakeFs(tree);
    const h = harness(tree, {
      resolveParallel: 4,
      lstatFn: async (p: string) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 1));
        try { return await base.lstatFn(p); } finally { inFlight--; }
      },
    });
    for (let i = 0; i < 40; i++) h.raw("change", `f${i}`);
    await h.w.flushNow();
    expect(h.events.filter(([e]) => e === "change")).toHaveLength(40);
    expect(peak).toBeLessThanOrEqual(4);

    const small = harness({}, { maxRawPaths: 5 });
    for (let i = 0; i < 6; i++) small.raw("change", `x${i}`);
    expect(small.events).toEqual([["overflow", ""]]);
  });

  test("the tier tables keep the low tier below standard", async () => {
    const { NATIVE_MAX_RAW_PATHS, NATIVE_RESOLVE_PARALLEL } = await import("./local-watcher");
    expect(NATIVE_MAX_RAW_PATHS.low).toBeLessThan(NATIVE_MAX_RAW_PATHS.standard);
    expect(NATIVE_RESOLVE_PARALLEL.low).toBeLessThan(NATIVE_RESOLVE_PARALLEL.standard);
  });
});
