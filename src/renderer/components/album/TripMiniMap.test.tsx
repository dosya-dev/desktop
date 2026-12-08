import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const snap = vi.hoisted(() => ({ tripSnapshot: vi.fn() }));
vi.mock("./tripSnapshot", () => ({ SNAP_W: 320, SNAP_H: 240, tripSnapshot: snap.tripSnapshot }));

const { TripMiniMap } = await import("./TripMiniMap");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

const stops = [
  { key: "a", name: "A", count: 1, latitude: 36, longitude: 29 },
  { key: "b", name: "B", count: 1, latitude: 37, longitude: 30 },
];
let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); container?.remove(); root = null; container = null; vi.clearAllMocks(); });
const flush = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
async function mount(s = stops) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<TripMiniMap stops={s} />); });
  await flush();
}

describe("TripMiniMap", () => {
  it("draws the picture with a route line and a dot per stop", async () => {
    snap.tripSnapshot.mockResolvedValue({ url: "blob:x", points: [{ x: 10, y: 20 }, { x: 100, y: 120 }] });
    await mount();
    expect(container!.querySelector("img")?.getAttribute("src")).toBe("blob:x");
    expect(container!.querySelectorAll("circle").length).toBe(2);
    expect(container!.querySelector("polyline")?.getAttribute("points")).toBe("10.0,20.0 100.0,120.0");
    expect(container!.querySelector("[data-trip-map]")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("hides itself when no picture can be made (no WebGL)", async () => {
    snap.tripSnapshot.mockRejectedValue(new Error("no webgl"));
    await mount();
    expect(container!.querySelector("[data-trip-map]")).toBeNull();
  });

  it("draws nothing without stops", async () => {
    await mount([]);
    expect(container!.querySelector("[data-trip-map]")).toBeNull();
    expect(snap.tripSnapshot).not.toHaveBeenCalled();
  });
});
