import { describe, it, expect, vi } from "vitest";
import { createThumbUploader, type ThumbUploadJob } from "./thumb-upload";
import type { PressureLevel } from "../../main/resource-budget";

const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(responses: Array<number | "network">, pressure: PressureLevel = "normal", reencode?: (b: Blob, size: number) => Promise<Blob>) {
  let level = pressure;
  const listeners = new Set<() => void>();
  const timers: Array<() => void> = [];
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let resolveNext: Array<() => void> = [];
  const fetchImpl = vi.fn((url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses.shift() ?? 201;
    return new Promise<Response>((resolve, reject) => {
      resolveNext.push(() => (r === "network" ? reject(new TypeError("Failed to fetch")) : resolve(new Response(null, { status: r }))));
    });
  }) as unknown as typeof fetch;
  const up = createThumbUploader({
    url: (j) => `https://api.test/api/files/${j.fileId}/thumb?w=${j.size}&v=${j.version}`,
    pressure: () => level,
    subscribe: (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
    fetchImpl,
    schedule: (fn) => { timers.push(fn); },
    reencode,
  });
  const answer = async () => { const next = resolveNext; resolveNext = []; next.forEach((f) => f()); await flush(); };
  const setPressure = (p: PressureLevel) => { level = p; listeners.forEach((l) => l()); };
  return { up, calls, answer, timers, setPressure };
}

const job = (fileId: string, extra: Partial<ThumbUploadJob> = {}): ThumbUploadJob => ({
  fileId, version: 3, size: 256, blob: new Blob(["w"], { type: "image/webp" }), ...extra,
});

describe("thumbnail upload", () => {
  it("PUTs the WebP with credentials, one at a time", async () => {
    const { up, calls, answer } = setup([201, 201]);
    up.enqueue(job("a"));
    up.enqueue(job("b"));
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.test/api/files/a/thumb?w=256&v=3");
    expect(calls[0].init).toMatchObject({ method: "PUT", credentials: "include", headers: { "Content-Type": "image/webp" } });
    expect(up.pending()).toBe(1);
    await answer();
    expect(calls).toHaveLength(2);
    await answer();
    expect(up.isInflight()).toBe(false);
  });

  it("treats 409 as done and never sends the same thumbnail twice", async () => {
    const { up, calls, answer, timers } = setup([409]);
    up.enqueue(job("a"));
    await answer();
    up.enqueue(job("a"));
    expect(calls).toHaveLength(1);
    expect(timers).toHaveLength(0);
  });

  it("stops for the session on 404 or 405", async () => {
    const { up, calls, answer } = setup([405]);
    up.enqueue(job("a"));
    up.enqueue(job("b"));
    await answer();
    expect(up.isUnsupported()).toBe(true);
    expect(up.pending()).toBe(0);
    up.enqueue(job("c"));
    expect(calls).toHaveLength(1);
    up.reset();
    up.enqueue(job("d"));
    expect(calls).toHaveLength(1);
  });

  it("retries a network error once, later, and then gives up", async () => {
    const { up, calls, answer, timers } = setup(["network", "network"]);
    up.enqueue(job("a"));
    await answer();
    expect(timers).toHaveLength(1);
    timers.shift()!();
    expect(calls).toHaveLength(2);
    await answer();
    expect(timers).toHaveLength(0);
  });

  it("keeps a 5xx retry in the queue, under the cap and the pressure trim", async () => {
    const { up, calls, answer, timers, setPressure } = setup([503, 201, 201]);
    up.enqueue(job("a"));
    await answer();
    // Held for its delay, but waiting in the queue, not in a timer only.
    expect(up.pending()).toBe(1);
    expect(calls).toHaveLength(1);
    // Other jobs go past a held one.
    up.enqueue(job("b"));
    expect(calls).toHaveLength(2);
    await answer();
    // Critical pressure drops it like any waiting job; its timer is then a no-op.
    setPressure("critical");
    expect(up.pending()).toBe(0);
    setPressure("normal");
    timers.shift()!();
    expect(calls).toHaveLength(2);
  });

  it("sends a held retry once its delay passes", async () => {
    const { up, calls, answer, timers } = setup([500, 201]);
    up.enqueue(job("a"));
    await answer();
    timers.shift()!();
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toContain("/a/");
  });

  it("skips a job offered under pressure and holds the queue until pressure is normal", async () => {
    const { up, calls, answer, setPressure } = setup([201, 201], "elevated");
    up.enqueue(job("a"));
    expect(calls).toHaveLength(0);
    expect(up.pending()).toBe(0);

    setPressure("normal");
    up.enqueue(job("b"));
    up.enqueue(job("c"));
    setPressure("elevated");
    await answer(); // b finishes; c waits
    expect(calls).toHaveLength(1);
    expect(up.pending()).toBe(1);
    setPressure("normal");
    expect(calls).toHaveLength(2);
  });

  it("drops waiting jobs under critical pressure, and offers them again later", async () => {
    const { up, calls, answer, setPressure } = setup([201, 201, 201]);
    up.enqueue(job("a"));
    up.enqueue(job("b"));
    expect(up.pending()).toBe(1);
    setPressure("critical");
    expect(up.pending()).toBe(0);
    await answer(); // a, already in flight, finishes
    setPressure("normal");
    up.enqueue(job("b"));
    expect(calls).toHaveLength(2);
  });

  it("remembers at most maxSeen keys", () => {
    const up = createThumbUploader({
      url: () => "https://api.test/x", pressure: () => "normal", maxSeen: 3,
      fetchImpl: (() => new Promise<Response>(() => {})) as unknown as typeof fetch,
    });
    for (const id of ["a", "b", "c", "d"]) up.enqueue(job(id));
    const before = up.pending();
    up.enqueue(job("a")); // forgotten: offered again
    expect(up.pending()).toBe(before + 1);
    up.enqueue(job("d")); // still remembered
    expect(up.pending()).toBe(before + 1);
  });

  it("ignores a file with no known version", () => {
    const { up, calls } = setup([]);
    up.enqueue(job("a", { version: 0 }));
    expect(calls).toHaveLength(0);
  });

  it("treats 403, 415 and 422 as final", async () => {
    const { up, calls, answer, timers } = setup([403, 415, 422]);
    up.enqueue(job("a"));
    await answer();
    up.enqueue(job("b"));
    await answer();
    up.enqueue(job("c"));
    await answer();
    expect(calls).toHaveLength(3);
    expect(timers).toHaveLength(0);
    expect(up.isUnsupported()).toBe(false);
  });

  it("re-encodes once at a lower quality after a 413, then gives up", async () => {
    const smaller = new Blob(["s"], { type: "image/webp" });
    const reencode = vi.fn(async () => smaller);
    const { up, calls, answer, timers } = setup([413, 413], "normal", reencode);
    up.enqueue(job("a"));
    await answer();
    expect(reencode).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
    expect(calls[1].init.body).toBe(smaller);
    await answer();
    expect(reencode).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
    expect(timers).toHaveLength(0);
  });
});
