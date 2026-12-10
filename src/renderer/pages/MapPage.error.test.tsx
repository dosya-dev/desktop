// The map's pins request failing used to leave the "No geotagged photos yet"
// empty state on screen. It now shows the shared error state, and Try again
// asks again.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

class FakeMap {
  private el: HTMLElement;
  constructor(opts: { container: HTMLElement }) { this.el = opts.container; }
  on() { return this; } once() { return this; } off() { return this; }
  loaded() { return false; } resize() {} remove() {}
  addControl() {} removeControl() {} setStyle() {} fitBounds() {}
  getZoom() { return 1; }
  getBounds() { return { getWest: () => -180, getSouth: () => -90, getEast: () => 180, getNorth: () => 90 }; }
  getCanvas() { return document.createElement("canvas"); }
  getContainer() { return this.el; }
}
vi.mock("maplibre-gl", () => ({
  default: { Map: FakeMap, Marker: class { setLngLat() { return this; } addTo() { return this; } remove() {} }, NavigationControl: class {}, AttributionControl: class {}, addProtocol: () => {} },
}));
vi.mock("maplibre-gl/dist/maplibre-gl.css", () => ({}));
vi.mock("pmtiles", () => ({ Protocol: class { tile = () => {}; } }));
vi.mock("@/lib/map/map-style", () => ({ buildMapStyle: () => ({}), checkBasemapAvailable: async () => true }));
const fetchMapPins = vi.hoisted(() => vi.fn());
vi.mock("@/lib/map/map-pins", async (orig) => ({ ...(await orig<typeof import("@/lib/map/map-pins")>()), fetchMapPins: (...a: unknown[]) => fetchMapPins(...a) }));
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ active: { id: "ws1", name: "Team" }, workspaces: [{ id: "ws1", name: "Team" }], setActive: () => {} }),
}));
vi.mock("@/components/map/MapFilterPanel", () => ({ MapFilterPanel: () => null }));

const { ApiError } = await import("@/lib/api-client");
const { MapPage } = await import("./MapPage");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
let root: Root | null = null; let container: HTMLDivElement | null = null;
beforeEach(() => { fetchMapPins.mockReset(); });
afterEach(() => { if (root) act(() => root!.unmount()); container?.remove(); root = null; container = null; });
const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const tid = (id: string) => document.body.querySelector(`[data-testid="${id}"]`);

describe("MapPage load failure", () => {
  it("shows the error with Try again, not the empty map, and Try again asks again", async () => {
    fetchMapPins
      .mockRejectedValueOnce(new ApiError("Internal error", 500))
      .mockResolvedValue({ ok: true, pins: [], counts: { gps: 0, approximate: 0, pending: 0 } });
    container = document.createElement("div"); document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => { root!.render(<MemoryRouter><MapPage /></MemoryRouter>); });
    await flush();
    expect(tid("map-error")).toBeTruthy();
    expect(tid("map-empty")).toBeNull();
    await act(async () => { tid("map-error")!.querySelector<HTMLButtonElement>("[data-error-retry]")!.click(); });
    await flush();
    expect(fetchMapPins).toHaveBeenCalledTimes(2);
    expect(tid("map-error")).toBeNull();
    expect(tid("map-empty")).toBeTruthy();
  });
});
