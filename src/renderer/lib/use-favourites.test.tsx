import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/api-client", () => ({ api }));
import { useFavourites, type Favourites } from "./use-favourites";

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(() => vi.clearAllMocks());

async function setup() {
  let cur!: Favourites;
  function H() { cur = useFavourites("ws_1"); return null; }
  const box = document.createElement("div");
  const root = createRoot(box);
  await act(async () => { root.render(<H />); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return { get: () => cur, done: () => act(() => root.unmount()) };
}

describe("useFavourites", () => {
  it("loads, toggles on and off through /api/favourites, and keeps the set on failure", async () => {
    api.get.mockResolvedValue({ ok: true, files: [{ file_id: "b" }] });
    api.post.mockResolvedValue({ ok: true }); api.delete.mockResolvedValue({ ok: true });
    const h = await setup();
    expect(api.get).toHaveBeenCalledWith("/api/favourites?workspace_id=ws_1");
    expect([...h.get().ids]).toEqual(["b"]);
    await act(async () => { await h.get().toggle("a"); });
    expect(api.post).toHaveBeenCalledWith("/api/favourites", { file_id: "a", workspace_id: "ws_1" });
    expect(h.get().ids.has("a")).toBe(true);
    await act(async () => { await h.get().toggle("b"); });
    expect(api.delete).toHaveBeenCalledWith("/api/favourites?workspace_id=ws_1&file_id=b");
    expect(h.get().ids.has("b")).toBe(false);
    api.post.mockRejectedValue(new Error("x"));
    await act(async () => { await h.get().toggle("z").catch(() => {}); });
    expect(h.get().ids.has("z")).toBe(false);
    h.done();
  });
});
