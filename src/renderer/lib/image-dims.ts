/**
 * An image's pixel size from its first bytes, without decoding it.
 *
 * The local-thumbnail worker needs the source size before it decodes: to
 * resize along the long edge, to never upscale, and to refuse a source whose
 * pixel count would blow up the decoder. `createImageBitmap` without a resize
 * decodes the whole image just to report its size, so instead the worker
 * slices the head of the blob (no decode, no copy of the rest) and reads the
 * header here.
 *
 * Formats: JPEG (SOF, plus the EXIF orientation, which swaps the edges for
 * 5..8), PNG (IHDR), GIF, BMP, WebP (VP8, VP8L, VP8X) and AVIF/HEIF (the
 * largest `ispe` box). Anything else, or a header cut short, is null and the
 * caller skips the image.
 *
 * No imports: the worker loads this file, and so does the node:test suite.
 */

export interface ImageDims {
  width: number;
  height: number;
}

/** How much of the blob the worker reads for the header. A JPEG's EXIF block alone can be 64 KB. */
export const IMAGE_HEADER_BYTES = 256 * 1024;

const be16 = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1];
const le16 = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8);
const be32 = (b: Uint8Array, i: number) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const le32 = (b: Uint8Array, i: number) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
const ascii = (b: Uint8Array, i: number, s: string) => {
  if (i + s.length > b.length) return false;
  for (let k = 0; k < s.length; k++) if (b[i + k] !== s.charCodeAt(k)) return false;
  return true;
};

function valid(width: number, height: number): ImageDims | null {
  return width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height) ? { width, height } : null;
}

/** The EXIF orientation (1..8) in a JPEG APP1 segment's payload starting at `i`, or 1. */
function exifOrientation(b: Uint8Array, i: number, end: number): number {
  if (!ascii(b, i, "Exif\0\0")) return 1;
  const tiff = i + 6;
  if (tiff + 8 > end) return 1;
  const little = ascii(b, tiff, "II");
  if (!little && !ascii(b, tiff, "MM")) return 1;
  const u16 = (o: number) => (little ? le16(b, o) : be16(b, o));
  const u32 = (o: number) => (little ? le32(b, o) : be32(b, o));
  const ifd = tiff + u32(tiff + 4);
  if (ifd + 2 > end) return 1;
  const n = u16(ifd);
  for (let k = 0; k < n; k++) {
    const e = ifd + 2 + k * 12;
    if (e + 12 > end) return 1;
    if (u16(e) === 0x0112) {
      const v = u16(e + 8);
      return v >= 1 && v <= 8 ? v : 1;
    }
  }
  return 1;
}

function jpeg(b: Uint8Array): ImageDims | null {
  let i = 2;
  let orientation = 1;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null;
    let marker = b[i + 1];
    // Fill bytes: any number of 0xFF before the marker.
    while (marker === 0xff && i + 2 < b.length) {
      i++;
      marker = b[i + 1];
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // end of image or scan data before any SOF
    const len = be16(b, i + 2);
    if (len < 2) return null;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (i + 9 > b.length) return null;
      const h = be16(b, i + 5);
      const w = be16(b, i + 7);
      return orientation >= 5 ? valid(h, w) : valid(w, h);
    }
    // APP1 also carries XMP ("http://ns.adobe.com/xap/1.0/"), often after
    // the EXIF one: only an Exif segment may set the orientation, or an XMP
    // packet would reset a rotated photo to 1.
    if (marker === 0xe1 && ascii(b, i + 4, "Exif\0\0")) orientation = exifOrientation(b, i + 4, Math.min(b.length, i + 2 + len));
    i += 2 + len;
  }
  return null;
}

function webp(b: Uint8Array): ImageDims | null {
  if (b.length < 30) return null;
  if (ascii(b, 12, "VP8 ")) {
    // Frame tag (3 bytes), start code 9d 01 2a, then 14-bit width and height.
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return valid(le16(b, 26) & 0x3fff, le16(b, 28) & 0x3fff);
  }
  if (ascii(b, 12, "VP8L")) {
    if (b[20] !== 0x2f) return null;
    const bits = le32(b, 21);
    return valid((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  if (ascii(b, 12, "VP8X")) {
    const w = 1 + (b[24] | (b[25] << 8) | (b[26] << 16));
    const h = 1 + (b[27] | (b[28] << 8) | (b[29] << 16));
    return valid(w, h);
  }
  return null;
}

function isobmff(b: Uint8Array): ImageDims | null {
  // Every `ispe` (image spatial extent) property in the head: the primary
  // image's is the largest; grid tiles and thumbnails carry smaller ones.
  let best: ImageDims | null = null;
  for (let i = 4; i + 16 <= b.length; i++) {
    if (b[i] !== 0x69 || !ascii(b, i, "ispe")) continue;
    const d = valid(be32(b, i + 8), be32(b, i + 12));
    if (d && (!best || d.width * d.height > best.width * best.height)) best = d;
  }
  return best;
}

export function imageDimensions(b: Uint8Array): ImageDims | null {
  if (b.length < 10) return null;
  if (b[0] === 0xff && b[1] === 0xd8) return jpeg(b);
  if (b[0] === 0x89 && ascii(b, 1, "PNG\r\n\x1a\n")) {
    if (b.length < 24 || !ascii(b, 12, "IHDR")) return null;
    return valid(be32(b, 16), be32(b, 20));
  }
  if (ascii(b, 0, "GIF87a") || ascii(b, 0, "GIF89a")) return valid(le16(b, 6), le16(b, 8));
  if (ascii(b, 0, "BM")) {
    if (b.length < 26) return null;
    const dib = le32(b, 14);
    if (dib === 12) return valid(le16(b, 18), le16(b, 20));
    const h = le32(b, 22) | 0; // negative = top-down rows
    return valid(le32(b, 18) | 0, Math.abs(h));
  }
  if (ascii(b, 0, "RIFF") && ascii(b, 8, "WEBP")) return webp(b);
  if (ascii(b, 4, "ftyp")) return isobmff(b);
  return null;
}
