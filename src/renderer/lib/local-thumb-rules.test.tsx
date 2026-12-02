import { describe, it, expect, vi } from "vitest";
import { canMakeLocalThumb, mayUploadLocalThumb, planLocalThumb, localThumbMaxBytes, LOCAL_THUMB_MAX_BYTES, readCappedBody } from "./local-thumb-rules";

describe("which tiles may be made locally", () => {
  it("takes rasters Chromium decodes", () => {
    for (const n of ["a.jpg", "a.JPEG", "a.png", "a.webp", "a.avif", "a.gif", "a.bmp"]) expect(canMakeLocalThumb(n)).toBe(true);
  });
  it("skips SVG, HEIC and non-images", () => {
    for (const n of ["logo.svg", "a.heic", "a.ico", "a.tiff", "notes.txt", "noext"]) expect(canMakeLocalThumb(n)).toBe(false);
  });
  it("skips originals over 200 MB", () => {
    expect(canMakeLocalThumb("big.jpg", LOCAL_THUMB_MAX_BYTES)).toBe(true);
    expect(canMakeLocalThumb("big.jpg", LOCAL_THUMB_MAX_BYTES + 1)).toBe(false);
  });
});

describe("which local thumbnails may be uploaded", () => {
  it("never a GIF (the server keeps GIFs animated), never an SVG", () => {
    expect(mayUploadLocalThumb("a.jpg")).toBe(true);
    expect(mayUploadLocalThumb("a.webp")).toBe(true);
    expect(mayUploadLocalThumb("anim.GIF")).toBe(false);
    expect(mayUploadLocalThumb("logo.svg")).toBe(false);
  });
});

describe("the local decode plan", () => {
  it("resizes along the long edge, landscape or portrait", () => {
    expect(planLocalThumb({ width: 4000, height: 3000 }, 256)).toEqual({ resizeWidth: 256, small: false });
    expect(planLocalThumb({ width: 3000, height: 4000 }, 256)).toEqual({ resizeHeight: 256, small: false });
  });
  it("never makes a huge bitmap from a long strip", () => {
    // Width-only resizing would have made 512 x 51200.
    expect(planLocalThumb({ width: 100, height: 10_000 }, 512)).toEqual({ resizeHeight: 512, small: false });
  });
  it("never upscales, and marks a source smaller than the tile", () => {
    expect(planLocalThumb({ width: 200, height: 100 }, 256)).toEqual({ small: true });
    expect(planLocalThumb({ width: 256, height: 100 }, 256)).toEqual({ small: false });
  });
  it("skips unknown sizes and sources with too many pixels", () => {
    expect(planLocalThumb(null, 256)).toBeNull();
    expect(planLocalThumb({ width: 20_000, height: 20_000 }, 256)).toBeNull();
  });
});

describe("the local thumbnail byte cap", () => {
  it("is 200 MB, 50 MB on a low-tier machine and 25 MB under pressure", () => {
    expect(localThumbMaxBytes({ tier: "standard", pressure: "normal" })).toBe(200 * 1024 * 1024);
    expect(localThumbMaxBytes({ tier: "low", pressure: "normal" })).toBe(50 * 1024 * 1024);
    expect(localThumbMaxBytes({ tier: "standard", pressure: "elevated" })).toBe(25 * 1024 * 1024);
    expect(localThumbMaxBytes({ tier: "low", pressure: "critical" })).toBe(25 * 1024 * 1024);
  });
  it("refuses a known size over the cap it is given", () => {
    expect(canMakeLocalThumb("a.jpg", 30 * 1024 * 1024, localThumbMaxBytes({ tier: "standard", pressure: "elevated" }))).toBe(false);
  });
});

describe("reading an original under the byte cap", () => {
  /** A body with no content-length, served in `n` chunks of `size` bytes; counts the chunks pulled. */
  function streamed(n: number, size: number) {
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulled >= n) { c.close(); return; }
        pulled++;
        c.enqueue(new Uint8Array(size));
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    return { res: new Response(body), pulled: () => pulled, cancelled: () => cancelled };
  }

  it("stops reading and cancels as soon as an undeclared body passes the cap", async () => {
    const s = streamed(100, 1024);
    await expect(readCappedBody(s.res, 4 * 1024)).rejects.toThrow("too-large");
    expect(s.pulled()).toBeLessThanOrEqual(6);
    expect(s.cancelled()).toBe(true);
  });

  it("returns a body under the cap whole", async () => {
    const s = streamed(3, 1024);
    const blob = await readCappedBody(s.res, 4 * 1024);
    expect(blob.size).toBe(3 * 1024);
  });

  it("reads a declared length within the cap with res.blob(), not chunk by chunk", async () => {
    const res = new Response(new Uint8Array(3 * 1024), { headers: { "content-length": String(3 * 1024), "content-type": "image/jpeg" } });
    const blobSpy = vi.spyOn(res, "blob");
    const blob = await readCappedBody(res, 4 * 1024);
    expect(blob.size).toBe(3 * 1024);
    expect(blobSpy).toHaveBeenCalledTimes(1);
  });

  it("still refuses a declared-length body that turns out larger than the cap", async () => {
    const res = new Response(new Uint8Array(8 * 1024), { headers: { "content-length": "100" } });
    await expect(readCappedBody(res, 4 * 1024)).rejects.toThrow("too-large");
  });

  it("stops between chunks when the signal aborts on an undeclared body", async () => {
    const ctrl = new AbortController();
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        if (pulled === 2) ctrl.abort();
        c.enqueue(new Uint8Array(10));
      },
    }, { highWaterMark: 0 });
    await expect(readCappedBody(new Response(body), 4 * 1024, ctrl.signal)).rejects.toThrow();
    expect(pulled).toBeLessThanOrEqual(3);
  });

  it("refuses a declared length over the cap without reading", async () => {
    const s = streamed(100, 1024);
    const res = new Response(s.res.body, { headers: { "content-length": String(1024 * 1024) } });
    await expect(readCappedBody(res, 4 * 1024)).rejects.toThrow("too-large");
    expect(s.pulled()).toBe(0);
  });
});
