import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/api-client", () => ({ apiBase: () => "https://api.example.com" }));

import { createHeicCache } from "./heic-cache";

function controllable() {
  const pending: Array<{ url: string; resolve: (b: Blob) => void }> = [];
  const decoder = (url: string) => new Promise<Blob>((resolve) => pending.push({ url, resolve }));
  return { pending, decoder };
}

describe("heic cache under the resource budget", () => {
  it("drops a queued decode when its last holder lets go", async () => {
    const { pending, decoder } = controllable();
    let n = 0;
    const cache = createHeicCache({ decoder, concurrency: 1, createUrl: () => `blob:${++n}`, revokeUrl: () => {} });
    const a = { fileId: "a", maxDim: 256 };
    const b = { fileId: "b", maxDim: 256 };
    void cache.get(a);
    const second = cache.get(b);
    expect(cache.queued()).toBe(1);
    cache.release(b);
    expect(cache.queued()).toBe(0);
    await expect(second).rejects.toMatchObject({ name: "AbortError" });
    pending[0].resolve(new Blob(["x"]));
    await Promise.resolve();
    // b never reached the decoder.
    expect(pending).toHaveLength(1);
  });

  it("evicts at once when the entry cap is lowered, and widens when concurrency rises", async () => {
    const { pending, decoder } = controllable();
    let n = 0;
    const revoked: string[] = [];
    const cache = createHeicCache({ decoder, concurrency: 1, maxEntries: 10, createUrl: () => `blob:${++n}`, revokeUrl: (u) => revoked.push(u) });
    const reqs = ["a", "b", "c"].map((fileId) => ({ fileId, maxDim: 256 }));
    const done = reqs.map((r) => cache.get(r));
    expect(pending).toHaveLength(1);
    cache.setLimits({ concurrency: 3 });
    expect(pending).toHaveLength(3);
    pending.forEach((p) => p.resolve(new Blob(["x"])));
    await Promise.all(done);
    reqs.forEach((r) => cache.release(r));
    expect(cache.size()).toBe(3);
    cache.setLimits({ maxEntries: 1 });
    expect(cache.size()).toBe(1);
    expect(revoked).toHaveLength(2);
  });

  it("never reads or writes the persistent store for a file opened with an unlock token", async () => {
    const { pending, decoder } = controllable();
    const persistGet = vi.fn(async () => new Blob(["p"]));
    const persistPut = vi.fn();
    const cache = createHeicCache({ decoder, persistGet, persistPut, createUrl: () => "blob:u", revokeUrl: () => {} });
    const got = cache.get({ fileId: "a", maxDim: 256, query: "ut=tok" });
    await new Promise((r) => setTimeout(r, 0));
    expect(persistGet).not.toHaveBeenCalled();
    pending[0].resolve(new Blob(["d"]));
    expect(await got).toBe("blob:u");
    expect(persistPut).not.toHaveBeenCalled();
  });

  it("still persists an ordinary file", async () => {
    const { pending, decoder } = controllable();
    const persistGet = vi.fn(async () => null);
    const persistPut = vi.fn();
    const cache = createHeicCache({ decoder, persistGet, persistPut, createUrl: () => "blob:o", revokeUrl: () => {} });
    const got = cache.get({ fileId: "a", maxDim: 256 });
    await new Promise((r) => setTimeout(r, 0));
    pending[0].resolve(new Blob(["d"]));
    await got;
    expect(persistGet).toHaveBeenCalledTimes(1);
    expect(persistPut).toHaveBeenCalledTimes(1);
  });
});
