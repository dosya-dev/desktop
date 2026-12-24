import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { type AddressInfo } from "node:net";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { abortAllDownloads, beginSave, runningDownloads, saveDownload, type SaveDeps } from "./save-download.ts";

const BODY = Buffer.alloc(300_000, 7);

/** A server that sends everything, cuts the line in the middle, or stops talking. */
async function serve(): Promise<{ url: (p: string) => string; server: Server }> {
  const server = createServer((req, res) => {
    const way = req.url!.slice(1);
    if (way.startsWith("whole") || way.startsWith("length")) res.setHeader("content-length", String(BODY.length));
    if (way.startsWith("whole")) return void res.end(BODY);
    if (way === "empty") return void res.end();
    res.write(BODY.subarray(0, 200_000), () => { if (way !== "stall") setTimeout(() => res.destroy(), 20); });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: (p) => `http://127.0.0.1:${(server.address() as AddressInfo).port}/${p}` };
}

async function inFolder(run: (dir: string, url: (p: string) => string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "save-download-"));
  const { server, url } = await serve();
  try {
    await run(dir, url);
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const get = (url: string) => (signal: AbortSignal) => fetch(url, { signal });
const nothing = async () => {};

/** A sandbox: only the chosen path may be written, nothing may be made next to it. */
function onlyThePathItself(code = "EPERM"): SaveDeps {
  return {
    open: (path, flags, mode) =>
      flags === "wx" ? Promise.reject(Object.assign(new Error(`${code}: operation not permitted`), { code })) : open(path, flags, mode),
  };
}

for (const way of ["length-cut", "chunked-cut"]) {
  test(`a download that breaks off leaves nothing under the chosen name (${way})`, () => inFolder(async (dir, url) => {
    await assert.rejects(saveDownload(join(dir, "film.mp4"), get(url(way)), nothing));
    assert.deepEqual(readdirSync(dir), []);
  }));

  test(`a download that breaks off leaves the older copy as it was (${way})`, () => inFolder(async (dir, url) => {
    const path = join(dir, "film.mp4");
    writeFileSync(path, "older copy");
    await assert.rejects(saveDownload(path, get(url(way)), nothing));
    assert.equal(readFileSync(path, "utf8"), "older copy");
    assert.deepEqual(readdirSync(dir), ["film.mp4"]);
  }));
}

test("a finished download replaces the older copy and carries the mark before it has its name", () => inFolder(async (dir, url) => {
  const path = join(dir, "film.mp4");
  writeFileSync(path, "older copy");
  const marked: string[] = [];
  await saveDownload(path, get(url("whole")), async (p) => {
    marked.push(p);
    assert.equal(readFileSync(path, "utf8"), "older copy");
  });
  assert.ok(readFileSync(path).equals(BODY));
  assert.deepEqual(readdirSync(dir), ["film.mp4"]);
  assert.equal(marked.length, 1);
  // The name sync, the Windows drive and the clean-up of half downloads go by.
  assert.match(marked[0], /[/\\]\.dosya-sync-[0-9a-f]{16}\.partial$/);
}));

test("an empty file is a file", () => inFolder(async (dir, url) => {
  await saveDownload(join(dir, "empty"), get(url("empty")), nothing);
  assert.equal(statSync(join(dir, "empty")).size, 0);
}));

test("two downloads to one name do not get in each other's way", () => inFolder(async (dir, url) => {
  const path = join(dir, "a.bin");
  await Promise.all([1, 2, 3].map((n) => saveDownload(path, get(url(`whole${n}`)), nothing)));
  assert.ok(readFileSync(path).equals(BODY));
  assert.deepEqual(readdirSync(dir), ["a.bin"]);
}));

test("a refused request touches nothing", () => inFolder(async (dir) => {
  const path = join(dir, "a.bin");
  writeFileSync(path, "older copy");
  await assert.rejects(saveDownload(path, async () => { throw new Error("status 403"); }, nothing), /status 403/);
  assert.deepEqual(readdirSync(dir), ["a.bin"]);
  assert.equal(runningDownloads(), 0);
}));

for (const code of ["EPERM", "EACCES", "EROFS"]) {
  test(`where only the chosen path may be written, it is written directly (${code})`, () => inFolder(async (dir, url) => {
    const path = join(dir, "film.mp4");
    const marked: string[] = [];
    await saveDownload(path, get(url("whole")), async (p) => { marked.push(p); }, onlyThePathItself(code));
    assert.ok(readFileSync(path).equals(BODY));
    assert.deepEqual(marked, [path]);
    // Broken off: the older copy, now the whole download, comes back.
    await assert.rejects(saveDownload(path, get(url("chunked-cut")), nothing, onlyThePathItself(code)));
    assert.ok(readFileSync(path).equals(BODY));
    rmSync(path);
    await assert.rejects(saveDownload(path, get(url("chunked-cut")), nothing, onlyThePathItself(code)));
    assert.deepEqual(readdirSync(dir), []);
  }));
}

test("another reason than the sandbox is an error, not a reason to write over the older copy", () => inFolder(async (dir, url) => {
  const path = join(dir, "film.mp4");
  writeFileSync(path, "older copy");
  await assert.rejects(saveDownload(path, get(url("whole")), nothing, onlyThePathItself("ENOSPC")), /ENOSPC/);
  assert.equal(readFileSync(path, "utf8"), "older copy");
}));

test("quitting stops a running download and removes what it had", () => inFolder(async (dir, url) => {
  const path = join(dir, "film.mp4");
  writeFileSync(path, "older copy");
  const saving = assert.rejects(saveDownload(path, get(url("stall")), nothing));
  while (readdirSync(dir).length < 2) await new Promise((r) => setTimeout(r, 2));
  assert.equal(runningDownloads(), 1);
  await abortAllDownloads();
  assert.deepEqual(readdirSync(dir), ["film.mp4"]);
  assert.equal(readFileSync(path, "utf8"), "older copy");
  assert.equal(runningDownloads(), 0);
  await saving;
}));

test("a rename that is refused for a moment is tried again, then reported", () => inFolder(async (dir) => {
  const path = join(dir, "a.bin");
  let refusals = 2;
  const busy: SaveDeps = {
    platform: "win32", retryMs: 1,
    rename: async (from, to) => {
      if (refusals-- > 0) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      const { rename } = await import("node:fs/promises");
      return rename(from, to);
    },
  };
  const save = await beginSave(path, busy);
  await save.write(BODY);
  await save.commit();
  assert.ok(readFileSync(path).equals(BODY));

  refusals = 1000; // open in another program
  const again = await beginSave(path, busy);
  await again.write(Buffer.from("new"));
  await assert.rejects(again.commit(), /EBUSY/);
  assert.ok(readFileSync(path).equals(BODY));
  assert.deepEqual(readdirSync(dir), ["a.bin"]);
}));

test("discarding twice, or after the file is done, removes nothing more", () => inFolder(async (dir) => {
  const save = await beginSave(join(dir, "a.bin"));
  await save.write(Buffer.from("x"));
  await save.commit();
  await save.discard();
  assert.deepEqual(readdirSync(dir), ["a.bin"]);
}));

const posix = { skip: process.platform === "win32" || process.getuid?.() === 0 };

test("a link stays a link, and the file it points at is replaced", posix, () => inFolder(async (dir, url) => {
  mkdirSync(join(dir, "real"));
  writeFileSync(join(dir, "real", "a.bin"), "older copy");
  symlinkSync(join("real", "a.bin"), join(dir, "a.bin"));
  await saveDownload(join(dir, "a.bin"), get(url("whole")), nothing);
  assert.ok(lstatSync(join(dir, "a.bin")).isSymbolicLink());
  assert.ok(readFileSync(join(dir, "real", "a.bin")).equals(BODY));
}));

test("the rights of the older copy are kept, and a protected one is not replaced", posix, () => inFolder(async (dir, url) => {
  const path = join(dir, "a.sh");
  writeFileSync(path, "older copy");
  chmodSync(path, 0o750);
  await saveDownload(path, get(url("whole")), nothing);
  assert.equal(statSync(path).mode & 0o777, 0o750);
  chmodSync(path, 0o444);
  await assert.rejects(saveDownload(path, get(url("whole")), nothing), /EACCES|EPERM/);
  assert.equal(statSync(path).size, BODY.length);
  assert.ok(existsSync(path));
}));
