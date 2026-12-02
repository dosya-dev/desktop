import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("@/lib/api-client", () => ({ apiBase: () => "https://api.example.com" }));

import { ensurePoster, releasePoster, posterCount, trimPosters, clearPosters, __resetPosters } from "./video-poster";
import { __setBudgetForTests } from "./resource-budget";
import { computeBudget } from "../../main/resource-budget";

// jsdom has no media pipeline; grabFrame calls load() to drop the source.
HTMLMediaElement.prototype.load = () => {};

afterEach(() => {
  vi.useRealTimers();
  __resetPosters();
});

describe("video posters under the resource budget", () => {
  it("drops a queued grab when its card goes away, and stops a running one", async () => {
    // The low tier allows one grab at a time.
    __setBudgetForTests(computeBudget({ totalMemBytes: 4 * 1024 ** 3, cpuCount: 2 }));
    const first = new AbortController();
    const second = new AbortController();
    const p1 = ensurePoster({ id: "v1" }, first.signal);
    const p2 = ensurePoster({ id: "v2" }, second.signal);
    second.abort();
    await expect(p2).resolves.toBeNull();
    first.abort();
    await expect(p1).resolves.toBeNull();
    // Abandoned grabs are not remembered as failures.
    expect(posterCount()).toBe(0);
    releasePoster({ id: "v1" });
    releasePoster({ id: "v2" });
  });

  it("remembers a failed grab, and trims to the cap", async () => {
    vi.useFakeTimers();
    const p = ensurePoster({ id: "v3" });
    await vi.advanceTimersByTimeAsync(21_000);
    await expect(p).resolves.toBeNull();
    expect(posterCount()).toBe(1);
    releasePoster({ id: "v3" });
    trimPosters(0);
    expect(posterCount()).toBe(0);
  });

  it("clearPosters revokes every poster, held or not, and stops grabs in flight", async () => {
    vi.useFakeTimers();
    // A failed grab is remembered (null); a held one stays held.
    const done = ensurePoster({ id: "v4" });
    await vi.advanceTimersByTimeAsync(21_000);
    await done;
    expect(posterCount()).toBe(1);
    // One running grab and one queued behind it (the low tier runs one at a time).
    __setBudgetForTests(computeBudget({ totalMemBytes: 4 * 1024 ** 3, cpuCount: 2 }));
    const running = ensurePoster({ id: "v5" });
    const queued = ensurePoster({ id: "v6" });
    clearPosters();
    await expect(queued).resolves.toBeNull();
    await expect(running).resolves.toBeNull();
    expect(posterCount()).toBe(0);
    // Nothing from before the logout lands in the new session's LRU.
    await vi.advanceTimersByTimeAsync(21_000);
    expect(posterCount()).toBe(0);
  });

  it("starts no new grab under critical memory pressure", async () => {
    __setBudgetForTests(computeBudget({ totalMemBytes: 16 * 1024 ** 3, cpuCount: 8 }, "critical"));
    const create = vi.spyOn(document, "createElement");
    await expect(ensurePoster({ id: "v7" })).resolves.toBeNull();
    expect(create).not.toHaveBeenCalledWith("video");
    // Not remembered as a failure: the card tries again once pressure eases.
    expect(posterCount()).toBe(0);
    releasePoster({ id: "v7" });
    create.mockRestore();
    __setBudgetForTests(computeBudget({ totalMemBytes: 16 * 1024 ** 3, cpuCount: 8 }));
  });
});
