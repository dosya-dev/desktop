import { describe, it, expect } from "vitest";
import { createLocalThumbPool } from "./local-thumb-pool";
import type { PoolWorker } from "./heic-pool";

class FakeWorker implements PoolWorker {
  posted: unknown[] = [];
  terminated = false;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onmessageerror: ((e: unknown) => void) | null = null;
  postMessage(msg: unknown) { this.posted.push(msg); }
  terminate() { this.terminated = true; }
  reply(data: unknown) { this.onmessage?.({ data }); }
}

describe("local thumbnail pool", () => {
  it("removes an aborted queued job and tells the worker to cancel a running one", async () => {
    const spawned: FakeWorker[] = [];
    const pool = createLocalThumbPool({ spawn: () => { const w = new FakeWorker(); spawned.push(w); return w; }, size: 1 });
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const first = pool.decode("u1", 256, ac1.signal);
    const second = pool.decode("u2", 256, ac2.signal);
    expect(spawned).toHaveLength(1);
    expect(spawned[0].posted).toEqual([{ type: "decode", id: 1, url: "u1", size: 256 }]);

    ac2.abort();
    await expect(second).rejects.toMatchObject({ name: "AbortError" });

    ac1.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(spawned[0].posted).toContainEqual({ type: "cancel", id: 1 });

    // The worker answers the cancelled job; the aborted queued job never runs.
    spawned[0].reply({ id: 1, error: "aborted" });
    expect(spawned[0].posted.filter((m) => (m as { type: string }).type === "decode")).toHaveLength(1);
    pool.destroy();
  });

  it("resolves with the worker's WebP", async () => {
    const w = new FakeWorker();
    const pool = createLocalThumbPool({ spawn: () => w, size: 1 });
    const p = pool.decode("u", 512);
    const blob = new Blob(["webp"], { type: "image/webp" });
    w.reply({ id: 1, blob });
    expect(await p).toBe(blob);
    pool.destroy();
    expect(w.terminated).toBe(true);
  });
});
