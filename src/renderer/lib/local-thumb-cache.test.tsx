import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/api-client", () => ({ apiBase: () => "https://api.example.com" }));

import { createLocalThumbCache } from "./local-thumb-cache";

function controllable() {
  const pending: Array<{ url: string; size: number; signal: AbortSignal; resolve: (b: Blob) => void; reject: (e: Error) => void }> = [];
  const decoder = (url: string, size: number, signal: AbortSignal) =>
    new Promise<Blob>((resolve, reject) => pending.push({ url, size, signal, resolve, reject }));
  return { pending, decoder };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("local thumbnail cache", () => {
  it("decodes /raw at the tile size and shares one decode between holders", async () => {
    const { pending, decoder } = controllable();
    const cache = createLocalThumbCache({ decoder, createUrl: () => "blob:1", revokeUrl: () => {} });
    const req = { fileId: "a", version: 2, size: 512 };
    const p1 = cache.get(req);
    const p2 = cache.get(req);
    await flush();
    expect(pending).toHaveLength(1);
    expect(pending[0].url).toBe("https://api.example.com/api/files/a/raw?version=2");
    expect(pending[0].size).toBe(512);
    pending[0].resolve(new Blob(["x"]));
    expect(await p1).toBe("blob:1");
    expect(await p2).toBe("blob:1");
  });

  it("drops a queued job when its last holder lets go, and keeps it while another holds it", async () => {
    const { pending, decoder } = controllable();
    const cache = createLocalThumbCache({ decoder, concurrency: 1, createUrl: () => "blob:x", revokeUrl: () => {} });
    const a = { fileId: "a", size: 256 };
    const b = { fileId: "b", size: 256 };
    void cache.get(a);
    const second = cache.get(b);
    void cache.get(b); // a second tile showing b
    expect(cache.queued()).toBe(1);
    cache.release(b);
    expect(cache.queued()).toBe(1); // one holder left
    cache.release(b);
    expect(cache.queued()).toBe(0);
    await expect(second).rejects.toMatchObject({ name: "AbortError" });
    await flush();
    pending[0].resolve(new Blob(["x"]));
    await flush();
    expect(pending).toHaveLength(1); // b never reached the decoder
  });

  it("aborts a running decode's fetch when the tile unmounts, and stores nothing", async () => {
    const { pending, decoder } = controllable();
    const onFresh = vi.fn();
    const persistPut = vi.fn();
    const cache = createLocalThumbCache({ decoder, onFresh, persistPut, createUrl: () => "blob:x", revokeUrl: () => {} });
    const req = { fileId: "a", size: 256 };
    const p = cache.get(req);
    await flush();
    expect(cache.running()).toBe(1);
    cache.release(req);
    expect(pending[0].signal.aborted).toBe(true);
    pending[0].reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
    expect(cache.running()).toBe(0);
    expect(cache.size()).toBe(0);
    expect(onFresh).not.toHaveBeenCalled();
    expect(persistPut).not.toHaveBeenCalled();
  });

  it("evicts least recently used URLs, revoking them, but defers a URL a tile still shows", async () => {
    const { pending, decoder } = controllable();
    let n = 0;
    const revoked: string[] = [];
    const cache = createLocalThumbCache({ decoder, concurrency: 3, maxEntries: 2, createUrl: () => `blob:${++n}`, revokeUrl: (u) => revoked.push(u) });
    const reqs = ["a", "b", "c"].map((fileId) => ({ fileId, size: 256 }));
    const done = reqs.map((r) => cache.get(r));
    await flush();
    pending.forEach((p) => p.resolve(new Blob(["x"])));
    await Promise.all(done);
    // a is evicted while still held: not revoked yet.
    expect(cache.size()).toBe(2);
    expect(revoked).toEqual([]);
    cache.release(reqs[0]);
    expect(revoked).toEqual(["blob:1"]);
    // Shrinking under pressure evicts at once what nobody holds.
    cache.release(reqs[1]);
    cache.setLimits({ maxEntries: 1 });
    expect(cache.size()).toBe(1);
    expect(revoked).toEqual(["blob:1", "blob:2"]);
  });

  it("revives a URL parked for a deferred revoke instead of decoding it again", async () => {
    const { pending, decoder } = controllable();
    let n = 0;
    const revoked: string[] = [];
    const cache = createLocalThumbCache({ decoder, concurrency: 3, maxEntries: 2, createUrl: () => `blob:${++n}`, revokeUrl: (u) => revoked.push(u) });
    const reqs = ["a", "b", "c"].map((fileId) => ({ fileId, size: 256 }));
    const done = reqs.map((r) => cache.get(r));
    await flush();
    pending.forEach((p) => p.resolve(new Blob(["x"])));
    await Promise.all(done);
    // a was evicted but is still held, so its URL is parked. A second tile asks for it.
    const decodes = pending.length;
    expect(await cache.get(reqs[0])).toBe("blob:1");
    expect(pending.length).toBe(decodes);
    // It is an entry again; the LRU made room by parking b (still held).
    cache.release(reqs[0]);
    cache.release(reqs[0]);
    expect(revoked).toEqual([]);
    cache.release(reqs[1]);
    expect(revoked).toEqual(["blob:2"]);
  });

  it("serves a persisted thumbnail without decoding or calling onFresh", async () => {
    const { pending, decoder } = controllable();
    const onFresh = vi.fn();
    const persistGet = vi.fn(async (key: string) => (key === "raster:a:4:256" ? new Blob(["p"]) : null));
    const persistPut = vi.fn();
    const cache = createLocalThumbCache({ decoder, persistGet, persistPut, onFresh, createUrl: () => "blob:p", revokeUrl: () => {} });
    expect(await cache.get({ fileId: "a", version: 4, size: 256 })).toBe("blob:p");
    expect(pending).toHaveLength(0);
    expect(onFresh).not.toHaveBeenCalled();
    expect(persistPut).not.toHaveBeenCalled();

    const fresh = cache.get({ fileId: "b", version: 1, size: 512 });
    await flush();
    const blob = new Blob(["d"]);
    pending[0].resolve(blob);
    await fresh;
    expect(persistPut).toHaveBeenCalledWith("raster:b:1:512", blob);
    expect(onFresh).toHaveBeenCalledWith(expect.objectContaining({ fileId: "b" }), blob);
  });

  it("never reads or writes the persistent store for a file opened with an unlock token", async () => {
    const { pending, decoder } = controllable();
    const persistGet = vi.fn(async () => new Blob(["p"]));
    const persistPut = vi.fn();
    const cache = createLocalThumbCache({ decoder, persistGet, persistPut, createUrl: () => "blob:u", revokeUrl: () => {} });
    const got = cache.get({ fileId: "a", version: 1, size: 256, query: "ut=tok" });
    await flush();
    expect(persistGet).not.toHaveBeenCalled();
    pending[0].resolve(new Blob(["d"]));
    expect(await got).toBe("blob:u");
    expect(persistPut).not.toHaveBeenCalled();
  });

  it("frees the slot when a decode fails", async () => {
    const { pending, decoder } = controllable();
    const cache = createLocalThumbCache({ decoder, concurrency: 1, createUrl: () => "blob:x", revokeUrl: () => {} });
    const a = cache.get({ fileId: "a", size: 256 });
    const b = cache.get({ fileId: "b", size: 256 });
    await flush();
    pending[0].reject(new Error("HTTP 500"));
    await expect(a).rejects.toThrow("HTTP 500");
    await flush();
    expect(pending).toHaveLength(2);
    pending[1].resolve(new Blob(["x"]));
    expect(await b).toBe("blob:x");
  });
});
