// Still pictures of trip maps for the Places cards. A window allows only a
// handful of live WebGL maps, so a grid of trips can't hold one map per card.
// Instead ONE hidden MapLibre map, made on first use, frames each trip in turn
// and hands back a picture of itself plus where each stop landed; the card
// draws the route and dots over the picture (TripMiniMap.tsx). Jobs run one at
// a time and the results are kept for the session, keyed by theme and stops.
// MapLibre and the basemap protocol load only when the first picture is asked
// for, so the Places page itself stays light.
// Ported from apps/web/src/components/album/trip-snapshot.ts.
import type { Map as MapLibreMap } from "maplibre-gl";
import type { TripStop } from "@/lib/album-api";
import { stopsBounds } from "@/lib/album-places";

/** The picture's size in CSS px; cards scale it into their 4:3 corner. */
export const SNAP_W = 320;
export const SNAP_H = 240;
const PADDING = 36;
const MAX_ZOOM = 11;
const IDLE_TIMEOUT_MS = 8000;

export interface TripSnapshot {
  /** An object URL of the picture. */
  url: string;
  /** Each stop's position in the picture, in SNAP_W x SNAP_H px, in stop order. */
  points: { x: number; y: number }[];
}

type Stop = Pick<TripStop, "latitude" | "longitude">;

const cache = new Map<string, Promise<TripSnapshot>>();
interface Renderer {
  map: MapLibreMap;
  /** The theme the map is styled for; null until the first job. */
  dark: boolean | null;
  hasBasemap: Promise<boolean>;
}

let mapPromise: Promise<Renderer> | null = null;
let queue: Promise<unknown> = Promise.resolve();
let pmtilesRegistered = false;

export function snapshotKey(stops: Stop[], dark: boolean): string {
  return `${dark ? "d" : "l"}|${stops.map((s) => `${s.latitude},${s.longitude}`).join(";")}`;
}

async function getMap(): Promise<Renderer> {
  if (!mapPromise) {
    mapPromise = (async () => {
      const [{ default: maplibregl }, { Protocol }, { checkBasemapAvailable }] = await Promise.all([
        import("maplibre-gl"),
        import("pmtiles"),
        import("@/lib/map/map-style"),
      ]);
      if (!pmtilesRegistered) {
        maplibregl.addProtocol("pmtiles", new Protocol().tile);
        pmtilesRegistered = true;
      }
      const host = document.createElement("div");
      host.setAttribute("aria-hidden", "true");
      // rtl-ok: map, the hidden snapshot map is parked off-screen; direction does not matter
      host.style.cssText = `position:fixed;left:-10000px;top:0;width:${SNAP_W}px;height:${SNAP_H}px;pointer-events:none;`;
      document.body.appendChild(host);
      const map = new maplibregl.Map({
        container: host,
        style: { version: 8, sources: {}, layers: [] },
        interactive: false,
        attributionControl: false,
        fadeDuration: 0,
        canvasContextAttributes: { preserveDrawingBuffer: true },
      });
      return { map, dark: null, hasBasemap: checkBasemapAvailable() };
    })();
    // A failed start (no WebGL) is not cached: the next card may try again.
    mapPromise.catch(() => { mapPromise = null; });
  }
  return mapPromise;
}

function waitIdle(map: MapLibreMap): Promise<void> {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { map.off("idle", done); resolve(); }, IDLE_TIMEOUT_MS);
    map.once("idle", done);
    map.triggerRepaint();
  });
}

async function render(stops: Stop[], dark: boolean): Promise<TripSnapshot> {
  const state = await getMap();
  const { map } = state;
  if (state.dark !== dark) {
    const { buildMapStyleNoLabels } = await import("@/lib/map/map-style");
    map.setStyle(buildMapStyleNoLabels(dark, await state.hasBasemap));
    state.dark = dark;
  }
  const bounds = stopsBounds(stops);
  if (!bounds) throw new Error("no stops");
  map.fitBounds(bounds, { padding: PADDING, maxZoom: MAX_ZOOM, duration: 0 });
  await waitIdle(map);
  const points = stops.map((s) => {
    const p = map.project([s.longitude, s.latitude]);
    return { x: p.x, y: p.y };
  });
  const blob = await new Promise<Blob | null>((resolve) => map.getCanvas().toBlob(resolve, "image/webp", 0.85));
  if (!blob) throw new Error("snapshot failed");
  return { url: URL.createObjectURL(blob), points };
}

/** The trip's map picture, made once per theme and set of stops. */
export function tripSnapshot(stops: Stop[], dark: boolean): Promise<TripSnapshot> {
  const key = snapshotKey(stops, dark);
  const hit = cache.get(key);
  if (hit) return hit;
  // One job at a time: the hidden map can frame only one trip at once.
  const job = queue.then(() => render(stops, dark));
  queue = job.catch(() => {});
  cache.set(key, job);
  job.catch(() => cache.delete(key));
  return job;
}
