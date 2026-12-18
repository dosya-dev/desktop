import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeThumbReply, MAX_THUMB_BYTES, parseThumbRequest, thumbPipeName, thumbSizeFor } from "./thumb-pipe.ts";

function request(size: number, path: string): Buffer {
  const p = Buffer.from(path, "utf8");
  const h = Buffer.alloc(8);
  h.writeUInt32LE(size, 0);
  h.writeUInt32LE(p.length, 4);
  return Buffer.concat([h, p]);
}

test("one pipe per Windows user, the name the DLL builds", () => {
  assert.equal(thumbPipeName("ana"), "\\\\.\\pipe\\dosya-drive-thumbs-ana");
});

test("Explorer's size maps to the smallest API size that covers it", () => {
  assert.deepEqual([32, 128, 129, 256, 300, 512, 513, 2000].map(thumbSizeFor), [128, 128, 256, 256, 512, 512, 1600, 1600]);
});

test("requests parse when complete, wait when partial, refuse when malformed", () => {
  const full = request(256, "C:\\Users\\Ana\\dosya\\Fotoğraf 1.jpg");
  assert.deepEqual(parseThumbRequest(full), { size: 256, path: "C:\\Users\\Ana\\dosya\\Fotoğraf 1.jpg" });
  assert.equal(parseThumbRequest(full.subarray(0, 5)), "more");
  assert.equal(parseThumbRequest(full.subarray(0, full.length - 1)), "more");
  assert.equal(parseThumbRequest(Buffer.concat([full, Buffer.from([1])])), null);
  assert.equal(parseThumbRequest(request(256, "")), null);
  assert.equal(parseThumbRequest(request(256, "C:\\a\0b")), null);
  assert.equal(parseThumbRequest(request(50_000, "C:\\a")), null);
});

test("replies carry a length; too large or none is an empty reply", () => {
  assert.deepEqual([...encodeThumbReply(new Uint8Array([7, 8]))], [2, 0, 0, 0, 7, 8]);
  assert.deepEqual([...encodeThumbReply(null)], [0, 0, 0, 0]);
  assert.equal(encodeThumbReply(new Uint8Array(MAX_THUMB_BYTES + 1)).length, 4);
});
