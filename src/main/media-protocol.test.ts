import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MEDIA_SCHEME, mediaUrl, parseMediaUrl, serveKeptFile } from "./media-protocol.ts";

/** Run with `npm run test:unit`. The dosya-media:// handler, over a real file. */

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "media-proto-"));
  const path = join(dir, "f_a-v2.mp3");
  await writeFile(path, "0123456789");
  const lookups: string[] = [];
  const lookup = async (id: string) => {
    lookups.push(id);
    return id === "f_a" ? path : null;
  };
  return { lookup, lookups };
}

const get = (url: string, headers: Record<string, string> = {}, method = "GET") => new Request(url, { method, headers });

test("protocol serves Range 206 and 404 when not kept", async () => {
  const { lookup } = await fixture();

  const full = await serveKeptFile(get("dosya-media://file/f_a"), lookup);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("content-type"), "audio/mpeg");
  assert.equal(full.headers.get("accept-ranges"), "bytes");
  assert.equal(full.headers.get("content-length"), "10");
  assert.equal(await full.text(), "0123456789");

  const part = await serveKeptFile(get("dosya-media://file/f_a", { Range: "bytes=2-5" }), lookup);
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), "bytes 2-5/10");
  assert.equal(part.headers.get("content-length"), "4");
  assert.equal(await part.text(), "2345");

  const open = await serveKeptFile(get("dosya-media://file/f_a", { Range: "bytes=7-" }), lookup);
  assert.equal(open.status, 206);
  assert.equal(open.headers.get("content-range"), "bytes 7-9/10");
  assert.equal(await open.text(), "789");

  const suffix = await serveKeptFile(get("dosya-media://file/f_a", { Range: "bytes=-3" }), lookup);
  assert.equal(suffix.status, 206);
  assert.equal(await suffix.text(), "789");

  const clamped = await serveKeptFile(get("dosya-media://file/f_a", { Range: "bytes=8-100" }), lookup);
  assert.equal(clamped.headers.get("content-range"), "bytes 8-9/10");

  const beyond = await serveKeptFile(get("dosya-media://file/f_a", { Range: "bytes=10-" }), lookup);
  assert.equal(beyond.status, 416);
  assert.equal(beyond.headers.get("content-range"), "bytes */10");

  const missing = await serveKeptFile(get("dosya-media://file/f_b"), lookup);
  assert.equal(missing.status, 404);

  const head = await serveKeptFile(get("dosya-media://file/f_a", {}, "HEAD"), lookup);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "10");
});

test("only dosya-media://file/<id> with a strict id is looked up", async () => {
  const { lookup, lookups } = await fixture();
  for (const url of [
    "dosya-media://file/..%2F..%2Fetc%2Fpasswd",
    "dosya-media://file/f_a/extra",
    "dosya-media://other/f_a",
    "dosya-media://file/",
    "dosya-media://file/f%20a",
  ]) {
    const res = await serveKeptFile(get(url), lookup);
    assert.ok(res.status === 400 || res.status === 404, `${url} -> ${res.status}`);
  }
  // "../f_a" is normalised by the URL parser to /f_a: that IS the file id f_a, nothing outside it.
  assert.equal(parseMediaUrl("dosya-media://file/../f_a"), "f_a");
  assert.ok(lookups.every((id) => /^[A-Za-z0-9_-]+$/.test(id)), lookups.join(","));
  const post = await serveKeptFile(get("dosya-media://file/f_a", {}, "POST"), lookup);
  assert.equal(post.status, 405);
});

test("mediaUrl and parseMediaUrl agree", () => {
  assert.equal(MEDIA_SCHEME, "dosya-media");
  assert.equal(mediaUrl("f_a"), "dosya-media://file/f_a");
  assert.equal(parseMediaUrl("dosya-media://file/f_a"), "f_a");
  assert.equal(parseMediaUrl("dosya-media://file/a.b"), null);
  assert.equal(parseMediaUrl("app://bundle/f_a"), null);
});
