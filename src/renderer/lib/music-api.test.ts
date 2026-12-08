import { beforeEach, describe, expect, it, vi } from "vitest";

const post = vi.fn();
const put = vi.fn();
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  api: { get: vi.fn(), post: (...a: unknown[]) => post(...a), put: (...a: unknown[]) => put(...a), patch: vi.fn(), delete: vi.fn() },
}));

const { addItems, reorderItems, isMusicNotEnabled, StaleOrderError, ListFullError } = await import("./music-api");
const { ApiError } = await import("@/lib/api-client");

beforeEach(() => { post.mockReset(); put.mockReset(); });

describe("music-api", () => {
  it("addItems chunks 1200 ids", async () => {
    post.mockResolvedValue({ ok: true, added: 500 });
    const ids = Array.from({ length: 1200 }, (_, i) => `f${i}`);
    await addItems("ws_1", "l1", ids);
    expect(post).toHaveBeenCalledTimes(3);
    expect(post.mock.calls.map((c) => (c[1] as { file_ids: string[] }).file_ids.length)).toEqual([500, 500, 200]);
    expect(post.mock.calls[0][1]).toMatchObject({ workspace_id: "ws_1" });
  });

  it("reorder 409 -> StaleOrderError", async () => {
    put.mockRejectedValue(new ApiError("conflict", 409, { error: "stale_order" }));
    await expect(reorderItems("ws_1", "l1", ["a"])).rejects.toBeInstanceOf(StaleOrderError);
  });

  it("addItems 409 list_full -> ListFullError with max", async () => {
    post.mockRejectedValue(new ApiError("full", 409, { error: "list_full", max: 5000 }));
    await expect(addItems("ws_1", "l1", ["a"])).rejects.toMatchObject({ name: "ListFullError", max: 5000 });
    expect(ListFullError).toBeDefined();
  });

  it("isMusicNotEnabled maps 404 data.error", () => {
    expect(isMusicNotEnabled(new ApiError("x", 404, { error: "music_not_enabled" }))).toBe(true);
    expect(isMusicNotEnabled(new ApiError("x", 404, { error: "other" }))).toBe(false);
    expect(isMusicNotEnabled(new ApiError("x", 500, { error: "music_not_enabled" }))).toBe(false);
    expect(isMusicNotEnabled(new Error("x"))).toBe(false);
  });
});
