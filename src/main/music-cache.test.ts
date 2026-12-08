import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MusicCache, type MusicCacheDeps } from "./music-cache.ts";

/** Run with `npm run test:unit`. The "Keep on this Mac" cache, with the API faked at the request level. */

type Handler = (path: string, signal: AbortSignal) => Promise<Response>;

async function setup(handler: Handler, opts: { account?: string | null; now?: () => number } = {}) {
  const root = await mkdtemp(join(tmpdir(), "music-cache-"));
  const calls: string[] = [];
  const deps: MusicCacheDeps = {
    root,
    accountId: async () => (opts.account === undefined ? "u_1" : opts.account),
    request: (path, signal) => {
      calls.push(path);
      return handler(path, signal);
    },
    now: opts.now,
  };
  return { root, calls, cache: new MusicCache(deps), dir: join(root, "u_1") };
}

const body = (s: string) => new Response(s, { status: 200 });

/** Every file under `dir`, recursively, relative to it. */
async function filesIn(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  return (await readdir(dir, { recursive: true })).map(String).sort();
}

test("keeps files under userData/music-cache/<account>/<id>-v<ver>.<ext> and indexes them", async () => {
  const { cache, dir, calls, root } = await setup(async (path) => body(`bytes of ${path}`));
  const r = await cache.keep([
    { fileId: "f_a", version: 3, ext: "mp3", title: "Song A", artist: "X", durationMs: 1000, name: "a.mp3" },
    { fileId: "f_b", version: 1, ext: "FLAC", name: "b.flac" },
  ], "l1");
  assert.deepEqual(r, { kept: 2, failed: 0, errors: [] });
  assert.deepEqual(await filesIn(dir), ["f_a-v3.mp3", "f_b-v1.flac", "index.json"]);
  // The version is pinned in the download, so the file on disk is the version its name says.
  assert.ok(calls.includes("/api/files/f_a/download?version=3"));
  const index = JSON.parse(await readFile(join(dir, "index.json"), "utf8"));
  assert.equal(index.files.f_a.v, 3);
  assert.equal(index.files.f_a.file, "f_a-v3.mp3");
  assert.deepEqual(index.files.f_a.lists, ["l1"]);
  assert.ok(index.lists.l1);

  const kept = await cache.kept(["f_a", "f_b", "f_c"]);
  assert.deepEqual(Object.keys(kept).sort(), ["f_a", "f_b"]);
  assert.equal(kept.f_a.version, 3);
  assert.equal(kept.f_a.bytes, Buffer.byteLength("bytes of /api/files/f_a/download?version=3"));
  const usage = await cache.usage();
  assert.equal(usage.files, 2);
  assert.equal(usage.bytes, kept.f_a.bytes + kept.f_b.bytes);
  assert.deepEqual(await cache.keptLists(), ["l1"]);
  assert.equal(await cache.pathFor("f_a"), join(dir, "f_a-v3.mp3"));
  assert.equal(await cache.pathFor("f_c"), null);
  const songs = await cache.songs();
  assert.equal(songs.find((s) => s.fileId === "f_a")?.title, "Song A");

  // A new instance (an app relaunch) reads the same index back.
  const again = new MusicCache({ root, accountId: async () => "u_1", request: async () => body("") });
  assert.equal(await again.pathFor("f_b"), join(dir, "f_b-v1.flac"));
});

test("a missing version is read from the file's metadata, then pinned", async () => {
  const { cache, calls, dir } = await setup(async (path) =>
    path === "/api/files/f_a" ? Response.json({ file: { id: "f_a", current_version: 7 } }) : body("x"));
  const r = await cache.keep([{ fileId: "f_a", version: null, ext: "m4a" }]);
  assert.equal(r.kept, 1);
  assert.deepEqual(calls, ["/api/files/f_a", "/api/files/f_a/download?version=7"]);
  assert.deepEqual(await filesIn(dir), ["f_a-v7.m4a", "index.json"]);
});

test("partial keep reports count and error", async () => {
  // The third download fails halfway: the stream errors after some bytes.
  let drop = true;
  const { cache, dir, calls } = await setup(async (path) => {
    if (path.startsWith("/api/files/f_3/download") && drop) {
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode("partial"));
          c.error(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));
        },
      });
      return new Response(stream, { status: 200 });
    }
    return body("ok");
  });
  const r = await cache.keep(["f_1", "f_2", "f_3"].map((fileId) => ({ fileId, version: 1, ext: "mp3" })), "l1");
  assert.deepEqual(r, { kept: 2, failed: 1, errors: ["network"] });
  const files = await filesIn(dir);
  assert.ok(!files.some((f) => f.endsWith(".part")), `no .part left: ${files}`);
  assert.deepEqual(files, ["f_1-v1.mp3", "f_2-v1.mp3", "index.json"]);
  assert.deepEqual(Object.keys(await cache.kept(["f_1", "f_2", "f_3"])).sort(), ["f_1", "f_2"]);

  // Retry: the network is back, the missing song lands and the kept ones are not fetched again.
  drop = false;
  calls.length = 0;
  const again = await cache.keep(["f_1", "f_2", "f_3"].map((fileId) => ({ fileId, version: 1, ext: "mp3" })), "l1");
  assert.deepEqual(again, { kept: 3, failed: 0, errors: [] });
  assert.deepEqual(calls, ["/api/files/f_3/download?version=1"]);
});

test("a full disk counts as disk_full and leaves no .part", async () => {
  const { cache, dir } = await setup(async (path) => {
    if (path.startsWith("/api/files/f_2/download")) {
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode("abc"));
          c.error(Object.assign(new Error("no space left on device"), { code: "ENOSPC" }));
        },
      });
      return new Response(stream, { status: 200 });
    }
    return body("ok");
  });
  const r = await cache.keep(["f_1", "f_2"].map((fileId) => ({ fileId, version: 1, ext: "mp3" })));
  assert.deepEqual(r, { kept: 1, failed: 1, errors: ["disk_full"] });
  assert.deepEqual(await filesIn(dir), ["f_1-v1.mp3", "index.json"]);
});

test("an HTTP error is a failure, not a kept song", async () => {
  const { cache } = await setup(async (path) => (path.includes("f_2") ? new Response("no", { status: 429 }) : body("ok")));
  const r = await cache.keep(["f_1", "f_2"].map((fileId) => ({ fileId, version: 1, ext: "mp3" })));
  assert.deepEqual(r, { kept: 1, failed: 1, errors: ["http_429"] });
});

test("stale kept version is re-fetched", async () => {
  const { cache, dir, calls } = await setup(async (path) => body(`content ${path}`));
  await cache.keep([{ fileId: "f_a", version: 1, ext: "mp3" }], "l1");
  assert.deepEqual(await filesIn(dir), ["f_a-v1.mp3", "index.json"]);

  // Same version again: nothing is downloaded.
  calls.length = 0;
  await cache.keep([{ fileId: "f_a", version: 1, ext: "mp3" }], "l1");
  assert.deepEqual(calls, []);

  // The file moved on to version 2: fetched again, the old copy deleted.
  const r = await cache.keep([{ fileId: "f_a", version: 2, ext: "mp3" }], "l1");
  assert.deepEqual(r, { kept: 1, failed: 0, errors: [] });
  assert.deepEqual(calls, ["/api/files/f_a/download?version=2"]);
  assert.deepEqual(await filesIn(dir), ["f_a-v2.mp3", "index.json"]);
  assert.equal(await cache.pathFor("f_a"), join(dir, "f_a-v2.mp3"));
  assert.equal((await cache.kept(["f_a"])).f_a.version, 2);
});

test("a stale copy keeps serving while its replacement fails, and is replaced on retry", async () => {
  let fail = true;
  const { cache, dir } = await setup(async (path) => {
    if (path.endsWith("version=2") && fail) return new Response("x", { status: 503 });
    return body("ok");
  });
  await cache.keep([{ fileId: "f_a", version: 1, ext: "mp3" }]);
  const r = await cache.keep([{ fileId: "f_a", version: 2, ext: "mp3" }]);
  assert.equal(r.failed, 1);
  // It does not claim the new version is kept.
  assert.equal((await cache.kept(["f_a"])).f_a.version, 1);
  fail = false;
  await cache.keep([{ fileId: "f_a", version: 2, ext: "mp3" }]);
  assert.deepEqual(await filesIn(dir), ["f_a-v2.mp3", "index.json"]);
});

test("unknown versions are re-checked once the last check is old", async () => {
  let now = 1_000_000;
  let current = 1;
  const { cache, calls, dir } = await setup(
    async (path) => (path === "/api/files/f_a" ? Response.json({ file: { current_version: current } }) : body("ok")),
    { now: () => now },
  );
  await cache.keep([{ fileId: "f_a", version: null, ext: "mp3" }]);
  calls.length = 0;
  current = 2;
  await cache.keep([{ fileId: "f_a", version: null, ext: "mp3" }]);
  assert.deepEqual(calls, [], "a fresh check is trusted");
  now += 60 * 60_000;
  await cache.keep([{ fileId: "f_a", version: null, ext: "mp3" }]);
  assert.deepEqual(calls, ["/api/files/f_a", "/api/files/f_a/download?version=2"]);
  assert.deepEqual(await filesIn(dir), ["f_a-v2.mp3", "index.json"]);
});

test("offline, an already kept song stays kept; a song that is gone is removed", async () => {
  let mode: "ok" | "offline" | "gone" = "ok";
  let now = 0;
  const { cache, dir } = await setup(async () => {
    if (mode === "offline") throw new TypeError("fetch failed");
    if (mode === "gone") return new Response("{}", { status: 404 });
    return Response.json({ file: { current_version: 1 } });
  }, { now: () => now });
  // The fake answers metadata and download alike; the download body is JSON text, which is fine.
  await cache.keep([{ fileId: "f_a", version: null, ext: "mp3" }, { fileId: "f_b", version: null, ext: "mp3" }]);
  now += 24 * 60 * 60_000;
  mode = "offline";
  let r = await cache.keep([{ fileId: "f_a", version: null, ext: "mp3" }, { fileId: "f_new", version: null, ext: "mp3" }]);
  assert.deepEqual(r, { kept: 1, failed: 1, errors: ["network"] });
  mode = "gone";
  r = await cache.keep([{ fileId: "f_b", version: null, ext: "mp3" }]);
  assert.deepEqual(r, { kept: 0, failed: 1, errors: ["not_found"] });
  assert.deepEqual(await filesIn(dir), ["f_a-v1.mp3", "index.json"]);
});

test("at most 3 downloads run at once", async () => {
  let active = 0;
  let peak = 0;
  const { cache } = await setup(async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    return body("ok");
  });
  const items = Array.from({ length: 10 }, (_, i) => ({ fileId: `f_${i}`, version: 1, ext: "mp3" }));
  // Two lists at once still share the three slots.
  const [a, b] = await Promise.all([cache.keep(items.slice(0, 5), "l1"), cache.keep(items.slice(5), "l2")]);
  assert.equal(a.kept + b.kept, 10);
  assert.ok(peak <= 3, `peak ${peak}`);
  assert.equal(peak, 3);
});

test("a list keeps exactly its songs; turning it off keeps songs another list still needs", async () => {
  const { cache, dir } = await setup(async () => body("ok"));
  const it = (fileId: string) => ({ fileId, version: 1, ext: "mp3" });
  await cache.keep([it("f_1"), it("f_2")], "l1");
  await cache.keep([it("f_2"), it("f_3")], "l2");
  // l1 lost f_1: a sync of l1 drops it.
  await cache.keep([it("f_2")], "l1");
  assert.deepEqual(await filesIn(dir), ["f_2-v1.mp3", "f_3-v1.mp3", "index.json"]);
  await cache.unkeep(["f_2", "f_3"], "l2");
  assert.deepEqual(await filesIn(dir), ["f_2-v1.mp3", "index.json"]);
  assert.deepEqual(await cache.keptLists(), ["l1"]);
  await cache.unkeep(["f_2"]);
  assert.deepEqual(await filesIn(dir), ["index.json"]);
});

test("turning a list off while it is being kept leaves nothing of it behind", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const { cache, dir } = await setup(async (path) => {
    if (path.includes("f_2")) await gate;
    return body("ok");
  });
  await cache.keep([{ fileId: "f_0", version: 1, ext: "mp3" }], "l2");
  const running = cache.keep(["f_0", "f_1", "f_2"].map((fileId) => ({ fileId, version: 1, ext: "mp3" })), "l1");
  await new Promise((r) => setTimeout(r, 5));
  await cache.unkeep(["f_0", "f_1", "f_2"], "l1");
  release();
  const r = await running;
  assert.deepEqual(r.errors, ["cancelled"]);
  assert.deepEqual(await cache.keptLists(), ["l2"]);
  // f_0 is still l2's; f_1 and f_2 were only ever for l1.
  assert.deepEqual(await filesIn(dir), ["f_0-v1.mp3", "index.json"]);
});

test("turning a list off mid-keep stops its queued downloads; a song another keep still wants is fetched", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const { cache, calls, dir } = await setup(async () => {
    await gate;
    return body("ok");
  });
  const items = Array.from({ length: 10 }, (_, i) => ({ fileId: `f_${i}`, version: 1, ext: "mp3" }));
  const running = cache.keep(items, "l1");
  // f_9 is also kept by l2 (queued behind l1's songs, sharing the same fetch).
  const other = cache.keep([items[9]], "l2");
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(calls.length, 3); // three slots busy, seven songs waiting
  await cache.unkeep(items.map((x) => x.fileId), "l1");
  release();
  const r = await running;
  assert.deepEqual(r.errors, ["cancelled"]);
  assert.deepEqual(await other, { kept: 1, failed: 0, errors: [] });
  // Only the three already downloading, plus l2's song: the other six were never requested.
  assert.deepEqual(calls.map((c) => c.split("/")[3]).sort(), ["f_0", "f_1", "f_2", "f_9"]);
  assert.deepEqual(await filesIn(dir), ["f_9-v1.mp3", "index.json"]);
});

test("songs remember their workspace", async () => {
  const { cache } = await setup(async () => body("ok"));
  await cache.keep([{ fileId: "f_1", version: 1, ext: "mp3", workspaceId: "ws_a" }, { fileId: "f_2", version: 1, ext: "mp3", workspaceId: "../x" }]);
  const songs = await cache.songs();
  assert.equal(songs.find((s) => s.fileId === "f_1")?.workspaceId, "ws_a");
  assert.equal(songs.find((s) => s.fileId === "f_2")?.workspaceId, null);
});

test("refuses ids, versions and extensions that could leave the folder", async () => {
  const { cache, calls, root } = await setup(async () => body("ok"));
  const r = await cache.keep([
    { fileId: "../evil", version: 1, ext: "mp3" },
    { fileId: "f_ok", version: 1, ext: "../../x" },
    { fileId: "f_v", version: -1 as number, ext: "mp3" },
  ]);
  assert.equal(r.kept, 1);
  assert.equal(r.failed, 2);
  assert.deepEqual(calls, ["/api/files/f_ok/download?version=1"]);
  assert.deepEqual(await filesIn(join(root, "u_1")), ["f_ok-v1.bin", "index.json"]);
  assert.equal(await cache.pathFor("../evil"), null);
});

test("not signed in: nothing is kept and nothing is read", async () => {
  const { cache, calls } = await setup(async () => body("ok"), { account: null });
  const r = await cache.keep([{ fileId: "f_1", version: 1, ext: "mp3" }]);
  assert.deepEqual(r, { kept: 0, failed: 1, errors: ["not_signed_in"] });
  assert.deepEqual(calls, []);
  assert.deepEqual(await cache.kept(["f_1"]), {});
  assert.deepEqual(await cache.usage(), { bytes: 0, files: 0 });
});

test("each account has its own folder", async () => {
  let account = "u_1";
  const root = await mkdtemp(join(tmpdir(), "music-cache-"));
  const cache = new MusicCache({ root, accountId: async () => account, request: async () => body("ok") });
  await cache.keep([{ fileId: "f_1", version: 1, ext: "mp3" }]);
  account = "u_2";
  assert.deepEqual(await cache.kept(["f_1"]), {});
  assert.equal(await cache.pathFor("f_1"), null);
});

test("a leftover .part and unindexed files from a crash are swept on load", async () => {
  const root = await mkdtemp(join(tmpdir(), "music-cache-"));
  const dir = join(root, "u_1");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "f_1-v1.mp3"), "ok");
  await writeFile(join(dir, "f_2-v1.mp3.part"), "half");
  await writeFile(join(dir, "f_9-v1.mp3"), "orphan");
  await writeFile(join(dir, "index.json"), JSON.stringify({
    version: 1,
    files: {
      f_1: { v: 1, ext: "mp3", file: "f_1-v1.mp3", bytes: 2, lists: [], checkedAt: 0 },
      f_gone: { v: 1, ext: "mp3", file: "f_gone-v1.mp3", bytes: 2, lists: [], checkedAt: 0 },
    },
    lists: {},
  }));
  const cache = new MusicCache({ root, accountId: async () => "u_1", request: async () => body("") });
  assert.deepEqual(Object.keys(await cache.kept(["f_1", "f_gone"])), ["f_1"]);
  assert.deepEqual(await filesIn(dir), ["f_1-v1.mp3", "index.json"]);
});

test("a tampered index entry whose version is not a positive integer is ignored", async () => {
  const root = await mkdtemp(join(tmpdir(), "music-cache-"));
  const dir = join(root, "u_1");
  await mkdir(join(dir, "f_1-v1"), { recursive: true });
  // Outside the account folder: must never be named by the cache, served or deleted.
  await writeFile(join(root, "secret.mp3"), "keep me");
  await writeFile(join(dir, "index.json"), JSON.stringify({
    version: 1,
    files: {
      f_1: { v: "1/../../secret", ext: "mp3", file: "f_1-v1/../../secret.mp3", bytes: 7, lists: [], checkedAt: 0 },
      f_2: { v: 1.5, ext: "mp3", file: "f_2-v1.5.mp3", bytes: 7, lists: [], checkedAt: 0 },
      f_3: { v: 0, ext: "mp3", file: "f_3-v0.mp3", bytes: 7, lists: [], checkedAt: 0 },
    },
    lists: {},
  }));
  await writeFile(join(dir, "f_2-v1.5.mp3"), "x");
  await writeFile(join(dir, "f_3-v0.mp3"), "x");
  const cache = new MusicCache({ root, accountId: async () => "u_1", request: async () => body("") });
  assert.deepEqual(await cache.kept(["f_1", "f_2", "f_3"]), {});
  assert.equal(await cache.pathFor("f_1"), null);
  assert.equal(await readFile(join(root, "secret.mp3"), "utf8"), "keep me");
  await rm(root, { recursive: true, force: true });
});

test("logout clears the cache", async () => {
  // A download still in flight when the cache is cleared must not land afterwards.
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const { cache, root } = await setup(async (path, signal) => {
    if (path.includes("f_slow")) {
      await gate;
      if (signal.aborted) throw signal.reason ?? new Error("aborted");
    }
    return body("ok");
  });
  await cache.keep([{ fileId: "f_1", version: 1, ext: "mp3" }], "l1");
  const slow = cache.keep([{ fileId: "f_slow", version: 1, ext: "mp3" }], "l1");
  await new Promise((r) => setTimeout(r, 5));
  const cleared = cache.clear();
  release();
  await cleared;
  const r = await slow;
  assert.equal(r.kept, 0);
  assert.ok(!existsSync(join(root, "u_1")), "account folder removed");
  assert.deepEqual(await filesIn(root), []);
  assert.deepEqual(await cache.usage(), { bytes: 0, files: 0 });
  assert.deepEqual(await cache.keptLists(), []);
  assert.equal(await cache.pathFor("f_1"), null);
  // Keeping works again afterwards.
  assert.equal((await cache.keep([{ fileId: "f_1", version: 1, ext: "mp3" }])).kept, 1);
  await rm(root, { recursive: true, force: true });
});

test("the logout and Clear cache handlers both clear the music cache", async () => {
  const strip = (s: string) => s.replace(/\/\/.*$/gm, "");
  const ipc = strip(await readFile(new URL("./ipc.ts", import.meta.url), "utf8"));
  const index = strip(await readFile(new URL("./index.ts", import.meta.url), "utf8"));
  const block = (src: string, channel: string) => {
    const at = src.indexOf(`handle("${channel}"`);
    assert.ok(at >= 0, `${channel} handler exists`);
    return src.slice(at, at + 1200);
  };
  assert.match(block(ipc, "auth:clear-session"), /clearMusicCache\(\)/);
  assert.match(block(index, "app:clear-cache"), /clearMusicCache\(\)/);
});
