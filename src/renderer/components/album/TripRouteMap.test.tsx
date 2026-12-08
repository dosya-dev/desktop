import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// maplibre is mocked (jsdom has no WebGL) so the map's options, the route
// layer and the markers can be read back, the way the Map page tests do.
const m = vi.hoisted(() => ({
  opts: [] as Record<string, unknown>[],
  layers: [] as { id: string; paint?: Record<string, unknown> }[],
  sources: [] as { id: string; data: { geometry: { coordinates: number[][] } } }[],
  markers: [] as { el: HTMLElement; lngLat: [number, number]; removed: boolean }[],
  removed: 0,
  protocols: [] as string[],
  throwOnCreate: false,
}));
vi.mock("maplibre-gl", () => {
  class Map {
    handlers: Record<string, () => void> = {};
    constructor(o: Record<string, unknown>) {
      if (m.throwOnCreate) throw new Error("WebGL not supported");
      m.opts.push(o);
    }
    on(ev: string, cb: () => void) { this.handlers[ev] = cb; if (ev === "load") cb(); return this; }
    once(ev: string, cb: () => void) { return this.on(ev, cb); }
    addControl() { return this; }
    addSource(id: string, s: { data: { geometry: { coordinates: number[][] } } }) { m.sources.push({ id, data: s.data }); }
    addLayer(l: { id: string; paint?: Record<string, unknown> }) { m.layers.push(l); }
    getContainer() { return document.createElement("div"); }
    getCanvas() { return document.createElement("canvas"); }
    remove() { m.removed++; }
  }
  class Marker {
    rec: { el: HTMLElement; lngLat: [number, number]; removed: boolean };
    constructor(o: { element: HTMLElement }) { this.rec = { el: o.element, lngLat: [0, 0], removed: false }; m.markers.push(this.rec); }
    setLngLat(ll: [number, number]) { this.rec.lngLat = ll; return this; }
    addTo() { return this; }
    remove() { this.rec.removed = true; }
  }
  class NavigationControl {}
  const lib = { Map, Marker, NavigationControl, addProtocol: (name: string) => { m.protocols.push(name); } };
  return { default: lib, ...lib };
});
vi.mock("maplibre-gl/dist/maplibre-gl.css", () => ({}));
vi.mock("pmtiles", () => ({ Protocol: class { tile = () => {}; } }));
vi.mock("@/lib/map/map-style", () => ({
  buildMapStyleNoLabels: (dark: boolean, has: boolean) => ({ dark, has, noLabels: true }),
  checkBasemapAvailable: async () => true,
}));

const { TripRouteMap } = await import("./TripRouteMap");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

const STOPS = [
  { name: "Antalya", detail: "Aug 3 – 4", latitude: 36.89, longitude: 30.71 },
  { name: "Fethiye", detail: "Aug 5 – 7", latitude: 36.62, longitude: 29.12 },
  { name: "Bodrum", detail: "Aug 8 – 9", latitude: 37.04, longitude: 27.43 },
];

let root: Root | null = null;
let container: HTMLDivElement | null = null;
beforeEach(() => {
  Object.assign(m, { opts: [], layers: [], sources: [], markers: [], removed: 0, protocols: [], throwOnCreate: false });
});
afterEach(() => { if (root) act(() => root!.unmount()); container?.remove(); root = null; container = null; });

const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
async function mount(stops = STOPS) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<TripRouteMap stops={stops} />); });
  await flush();
}

describe("TripRouteMap", () => {
  it("frames the stops with cooperative gestures, numbered markers in route order and a green route line", async () => {
    await mount();
    expect(m.protocols).toContain("pmtiles");
    expect(m.opts).toHaveLength(1);
    expect(m.opts[0]).toMatchObject({ cooperativeGestures: true, style: { has: true, noLabels: true } });
    const bounds = m.opts[0].bounds as number[][];
    expect(bounds[0][0]).toBeCloseTo(27.43);
    expect(bounds[1][1]).toBeCloseTo(37.04);
    expect(m.markers.map((x) => x.el.textContent)).toEqual(["1AntalyaAug 3 – 4", "2FethiyeAug 5 – 7", "3BodrumAug 8 – 9"]);
    expect(m.markers[0].lngLat).toEqual([30.71, 36.89]);
    expect(m.sources[0].data.geometry.coordinates).toEqual([[30.71, 36.89], [29.12, 36.62], [27.43, 37.04]]);
    expect(m.layers[0].paint).toMatchObject({ "line-color": "#22c55e" });
    expect(document.querySelector("[data-trip-route-map]")).not.toBeNull();
  });

  it("one stop: a marker and no line", async () => {
    await mount([STOPS[0]]);
    expect(m.markers).toHaveLength(1);
    expect(m.layers).toHaveLength(0);
  });

  it("hides itself when no map can be made (no WebGL)", async () => {
    m.throwOnCreate = true;
    await mount();
    expect(document.querySelector("[data-trip-route-map]")).toBeNull();
  });

  it("draws nothing without stops", async () => {
    await mount([]);
    expect(document.querySelector("[data-trip-route-map]")).toBeNull();
    expect(m.opts).toHaveLength(0);
  });

  it("removes the map and its markers on unmount", async () => {
    await mount();
    act(() => root!.unmount()); root = null;
    expect(m.removed).toBe(1);
    expect(m.markers.every((x) => x.removed)).toBe(true);
  });
});
