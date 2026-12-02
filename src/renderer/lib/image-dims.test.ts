import { test } from "node:test";
import assert from "node:assert/strict";

import { imageDimensions } from "./image-dims.ts";

const bytes = (...parts: Array<number[] | string>) =>
  Uint8Array.from(parts.flatMap((p) => (typeof p === "string" ? [...p].map((c) => c.charCodeAt(0)) : p)));
const be16 = (n: number) => [(n >> 8) & 255, n & 255];
const be32 = (n: number) => [(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255];
const le16 = (n: number) => [n & 255, (n >> 8) & 255];
const le32 = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];

function jpeg(w: number, h: number, orientation?: number, xmp = false) {
  const app1 = orientation
    ? // APP1 Exif, big-endian TIFF, one IFD entry: 0x0112 SHORT 1 = orientation.
      [0xff, 0xe1, ...be16(2 + 6 + 8 + 2 + 12 + 4), ..."Exif\0\0".split("").map((c) => c.charCodeAt(0)),
        ..."MM".split("").map((c) => c.charCodeAt(0)), 0, 42, ...be32(8),
        ...be16(1), ...be16(0x0112), ...be16(3), ...be32(1), ...be16(orientation), 0, 0, ...be32(0)]
    : [];
  const app0 = [0xff, 0xe0, ...be16(16), ...new Array(14).fill(0)];
  const sof = [0xff, 0xc0, ...be16(17), 8, ...be16(h), ...be16(w), 3, ...new Array(9).fill(0)];
  const ns = "http://ns.adobe.com/xap/1.0/\0<x:xmpmeta/>";
  const app1Xmp = xmp ? [0xff, 0xe1, ...be16(2 + ns.length), ...[...ns].map((c) => c.charCodeAt(0))] : [];
  return bytes([0xff, 0xd8], app0, app1, app1Xmp, sof, [0xff, 0xda]);
}

test("reads a JPEG's size from its SOF segment", () => {
  assert.deepEqual(imageDimensions(jpeg(4032, 3024)), { width: 4032, height: 3024 });
});

test("swaps a JPEG's edges for an EXIF rotation of 90 or 270 degrees", () => {
  assert.deepEqual(imageDimensions(jpeg(4032, 3024, 6)), { width: 3024, height: 4032 });
  assert.deepEqual(imageDimensions(jpeg(4032, 3024, 3)), { width: 4032, height: 3024 });
});

test("an XMP APP1 after the EXIF one keeps the EXIF rotation", () => {
  assert.deepEqual(imageDimensions(jpeg(4032, 3024, 6, true)), { width: 3024, height: 4032 });
  assert.deepEqual(imageDimensions(jpeg(4032, 3024, undefined, true)), { width: 4032, height: 3024 });
});

test("reads PNG, GIF and BMP headers", () => {
  const png = bytes([0x89], "PNG\r\n\x1a\n", be32(13), "IHDR", be32(800), be32(600), [8, 6, 0, 0, 0]);
  assert.deepEqual(imageDimensions(png), { width: 800, height: 600 });
  const gif = bytes("GIF89a", le16(320), le16(240), [0, 0, 0]);
  assert.deepEqual(imageDimensions(gif), { width: 320, height: 240 });
  const bmp = bytes("BM", le32(0), le32(0), le32(54), le32(40), le32(100), le32((-50 >>> 0)), [1, 0]);
  assert.deepEqual(imageDimensions(bmp), { width: 100, height: 50 });
});

test("reads the three WebP flavours", () => {
  const riff = (chunk: string, data: number[]) => bytes("RIFF", le32(0), "WEBP", chunk, le32(data.length), data);
  const vp8 = riff("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(640), ...le16(480), 0, 0]);
  assert.deepEqual(imageDimensions(vp8), { width: 640, height: 480 });
  const bits = (1000 - 1) | ((500 - 1) << 14);
  const vp8l = riff("VP8L", [0x2f, ...le32(bits), 0, 0, 0, 0, 0]);
  assert.deepEqual(imageDimensions(vp8l), { width: 1000, height: 500 });
  const vp8x = riff("VP8X", [0, 0, 0, 0, ...[(3000 - 1) & 255, ((3000 - 1) >> 8) & 255, 0], ...[(2000 - 1) & 255, ((2000 - 1) >> 8) & 255, 0]]);
  assert.deepEqual(imageDimensions(vp8x), { width: 3000, height: 2000 });
});

test("reads an AVIF's largest ispe box", () => {
  const avif = bytes(be32(24), "ftypavif", be32(0), "mif1avif",
    be32(20), "ispe", be32(0), be32(512), be32(512),
    be32(20), "ispe", be32(0), be32(4000), be32(3000));
  assert.deepEqual(imageDimensions(avif), { width: 4000, height: 3000 });
});

test("an unknown format or a truncated header is null", () => {
  assert.equal(imageDimensions(bytes("<svg xmlns='http://www.w3.org/2000/svg'>")), null);
  assert.equal(imageDimensions(jpeg(100, 100).slice(0, 24)), null);
  assert.equal(imageDimensions(new Uint8Array(0)), null);
});
