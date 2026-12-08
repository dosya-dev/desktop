// The route map at the top of a Trip album (and of a Places trip page): a live
// MapLibre map framed on the stops, joined by a green line in the order the
// trip reached them, each stop a numbered pin with its name and dates; the
// place sections below carry the same numbers. Scrolling the page never zooms
// the map (cooperative gestures: Ctrl or ⌘ plus scroll). MapLibre and the
// pmtiles basemap (the Map page's setup, lib/map/map-style) load with this
// component only. When no map can be made (no WebGL) the box goes away
// rather than sit empty.
// Ported from apps/web/src/components/album/trip-route-map.tsx.
import { useEffect, useRef, useState } from "react";
import type { Map as MapLibreMap, Marker } from "maplibre-gl";
import { subscribeThemeChange } from "@/lib/theme";
import { stopsBounds, type RouteStop } from "@/lib/album-places";
import { useDir, useT } from "@/lib/i18n";

export type { RouteStop };

const ROUTE_SOURCE = "trip-route";
const GREEN = "#22c55e";

let pmtilesRegistered = false;

const isDark = () => document.documentElement.classList.contains("dark");

function useIsDark(): boolean {
  const [dark, setDark] = useState(isDark);
  useEffect(() => subscribeThemeChange(() => setDark(isDark())), []);
  return dark;
}

function pinElement(n: number, stop: RouteStop): HTMLElement {
  const el = document.createElement("div");
  el.className = "pointer-events-none flex flex-col items-center gap-1";
  const dot = document.createElement("span");
  dot.className = "grid size-6 place-items-center rounded-full bg-white text-xs font-bold text-neutral-900";
  dot.style.boxShadow = `0 0 0 3px ${GREEN}`;
  dot.textContent = String(n);
  const label = document.createElement("span");
  label.className = "flex flex-col items-center whitespace-nowrap rounded-lg border bg-[var(--color-bg)]/90 px-2 py-1 leading-tight shadow-sm";
  label.style.borderColor = "var(--color-border)";
  const name = document.createElement("span");
  name.className = "text-[12.5px] font-semibold text-[var(--color-text)]";
  name.dir = "auto";
  name.textContent = stop.name;
  const detail = document.createElement("span");
  detail.className = "text-[11px] tabular-nums text-[var(--color-text-secondary)]";
  detail.textContent = stop.detail;
  label.append(name, detail);
  el.append(dot, label);
  return el;
}

function RouteMap({ stops, dark, onFail }: { stops: RouteStop[]; dark: boolean; onFail: () => void }) {
  const t = useT();
  const dir = useDir();
  const ref = useRef<HTMLDivElement | null>(null);
  // Read through refs: a new onFail or label each render must not remake the map.
  const failRef = useRef(onFail);
  failRef.current = onFail;
  const labels = useRef({ zoomIn: "", zoomOut: "", attribution: "", dir });
  labels.current = { zoomIn: t("map.accessibility.zoomIn"), zoomOut: t("map.accessibility.zoomOut"), attribution: t("map.accessibility.toggleAttribution"), dir };

  useEffect(() => {
    const container = ref.current;
    const bounds = stopsBounds(stops);
    if (!container || !bounds) return;
    let map: MapLibreMap | null = null;
    const markers: Marker[] = [];
    let live = true;
    (async () => {
      try {
        const [{ default: maplibregl }, { Protocol }, { buildMapStyleNoLabels, checkBasemapAvailable }] = await Promise.all([
          import("maplibre-gl"),
          import("pmtiles"),
          import("@/lib/map/map-style"),
          import("maplibre-gl/dist/maplibre-gl.css"),
        ]);
        if (!pmtilesRegistered) {
          maplibregl.addProtocol("pmtiles", new Protocol().tile);
          pmtilesRegistered = true;
        }
        const hasBasemap = await checkBasemapAvailable();
        if (!live) return;
        map = new maplibregl.Map({
          container,
          style: buildMapStyleNoLabels(dark, hasBasemap),
          bounds,
          fitBoundsOptions: { padding: 64, maxZoom: 11 },
          cooperativeGestures: true,
          attributionControl: { compact: true },
          dragRotate: false,
        });
        map.addControl(new maplibregl.NavigationControl({ showCompass: false }), labels.current.dir === "rtl" ? "top-left" : "top-right");
        map.on("load", () => {
          if (!map) return;
          const root = map.getContainer();
          const relabel = (sel: string, label: string) => root.querySelectorAll(sel).forEach((el) => { el.setAttribute("aria-label", label); el.setAttribute("title", label); });
          relabel(".maplibregl-ctrl-zoom-in", labels.current.zoomIn);
          relabel(".maplibregl-ctrl-zoom-out", labels.current.zoomOut);
          relabel(".maplibregl-ctrl-attrib-button", labels.current.attribution);
          if (stops.length < 2) return;
          map.addSource(ROUTE_SOURCE, {
            type: "geojson",
            data: { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: stops.map((s) => [s.longitude, s.latitude]) } },
          });
          map.addLayer({
            id: ROUTE_SOURCE, type: "line", source: ROUTE_SOURCE,
            layout: { "line-cap": "round", "line-join": "round" },
            paint: { "line-color": GREEN, "line-width": 3 },
          });
        });
        stops.forEach((s, i) => {
          // Anchored at the top so the number sits on the spot and the label hangs below it.
          const marker = new maplibregl.Marker({ element: pinElement(i + 1, s), anchor: "top", offset: [0, -12] })
            .setLngLat([s.longitude, s.latitude])
            .addTo(map!);
          markers.push(marker);
        });
      } catch {
        if (live) failRef.current();
      }
    })();
    return () => {
      live = false;
      markers.forEach((mk) => mk.remove());
      map?.remove();
    };
  }, [stops, dark]);

  return <div ref={ref} className="size-full" />;
}

export function TripRouteMap({ stops }: { stops: RouteStop[] }) {
  const dark = useIsDark();
  const [failed, setFailed] = useState(false);
  if (failed || stops.length === 0) return null;
  return (
    <div data-trip-route-map className="relative h-[250px] shrink-0 overflow-hidden rounded-[14px] border bg-[var(--color-bg-tertiary)]" style={{ borderColor: "var(--color-border)" }}>
      {/* Remade on a theme change: a new style would drop the route layer. */}
      <RouteMap key={dark ? "d" : "l"} stops={stops} dark={dark} onFail={() => setFailed(true)} />
    </div>
  );
}
