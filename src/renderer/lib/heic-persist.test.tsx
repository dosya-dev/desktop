import { describe, it, expect, vi, afterEach } from "vitest";
import { createPersistStore, PERSIST_CACHE_NAMES, bumpPersistEpoch } from "./heic-persist";
import { clearHeicCaches } from "./heic-cache";

/** A Cache API stand-in: one ordered map per store name. */
function fakeCaches() {
  const stores = new Map<string, Map<string, Blob>>();
  let keysCalls = 0;
  const open = async (name: string) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const m = stores.get(name)!;
    return {
      match: async (req: string) => (m.has(req) ? new Response(m.get(req)!) : undefined),
      put: async (req: string, res: Response) => { m.set(req, await res.blob()); },
      keys: async () => { keysCalls++; return [...m.keys()]; },
      delete: async (req: string) => m.delete(req),
    };
  };
  vi.stubGlobal("caches", { open, delete: async (name: string) => stores.delete(name) });
  return { stores, keysCalls: () => keysCalls };
}

const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("persisted thumbnail stores", () => {
  it("prune once per batch of writes, down to their own cap", async () => {
    vi.useFakeTimers();
    const fake = fakeCaches();
    const store = createPersistStore("raster-test", 3, 1000);
    for (let i = 0; i < 10; i++) store.put(`k${i}`, new Blob([String(i)]));
    await flush();
    expect(fake.keysCalls()).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    await flush();
    expect(fake.keysCalls()).toBe(1);
    expect(fake.stores.get("raster-test")!.size).toBe(3);
    // The newest survive.
    expect(await store.get("k9")).not.toBeNull();
    expect(await store.get("k0")).toBeNull();
  });

  it("keep rasters apart from HEIC, and both are named for logout", async () => {
    const fake = fakeCaches();
    const heic = createPersistStore("heic-test", 400);
    const raster = createPersistStore("raster-test2", 1500);
    raster.put("raster:a", new Blob(["r"]));
    heic.put("a", new Blob(["h"]));
    await flush();
    expect(fake.stores.get("heic-test")!.size).toBe(1);
    expect(fake.stores.get("raster-test2")!.size).toBe(1);
    expect(PERSIST_CACHE_NAMES).toEqual(["heic-thumbs-v1", "raster-thumbs-v1"]);
  });

  it("drop a put whose open was still running when logout deleted the stores", async () => {
    const fake = fakeCaches();
    const real = (globalThis as unknown as { caches: { open: (n: string) => Promise<unknown>; delete: (n: string) => Promise<boolean> } }).caches;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    vi.stubGlobal("caches", { open: async (n: string) => { await gate; return real.open(n); }, delete: real.delete });
    const store = createPersistStore("logout-open", 10);
    store.put("k", new Blob(["old account"]));
    await clearHeicCaches();
    release();
    await flush();
    expect(fake.stores.get("logout-open")?.size ?? 0).toBe(0);
  });

  it("take back a put that was writing when logout ran", async () => {
    const fake = fakeCaches();
    const real = (globalThis as unknown as { caches: { open: (n: string) => Promise<{ put: (r: string, res: Response) => Promise<void> } & Record<string, unknown>>; delete: (n: string) => Promise<boolean> } }).caches;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    vi.stubGlobal("caches", {
      open: async (n: string) => {
        const c = await real.open(n);
        return { ...c, put: async (r: string, res: Response) => { await gate; await c.put(r, res); } };
      },
      delete: real.delete,
    });
    const store = createPersistStore("logout-put", 10);
    store.put("k", new Blob(["old account"]));
    await flush();
    bumpPersistEpoch();
    release();
    await flush();
    expect(fake.stores.get("logout-put")!.size).toBe(0);
  });
});
