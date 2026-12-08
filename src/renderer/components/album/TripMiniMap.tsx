// The small route map in a Places card's corner: a still picture of the
// basemap (tripSnapshot.ts) with the trip's stops as white dots joined by a
// green line in the order the trip reached them. It asks for its picture only
// once the card nears the view, and shows nothing at all when no picture can
// be made (no WebGL), so the card is never left with a broken box. Decorative:
// the card's title already names the places.
// Ported from apps/web/src/components/album/trip-mini-map.tsx.
import { useEffect, useRef, useState } from "react";
import type { TripStop } from "@/lib/album-api";
import { subscribeThemeChange } from "@/lib/theme";
import { SNAP_H, SNAP_W, tripSnapshot, type TripSnapshot } from "./tripSnapshot";

const isDark = () => document.documentElement.classList.contains("dark");

function useIsDark(): boolean {
  const [dark, setDark] = useState(isDark);
  useEffect(() => subscribeThemeChange(() => setDark(isDark())), []);
  return dark;
}

export function TripMiniMap({ stops, className = "" }: { stops: TripStop[]; className?: string }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const dark = useIsDark();
  const [near, setNear] = useState(typeof IntersectionObserver === "undefined");
  const [snap, setSnap] = useState<TripSnapshot | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el || near) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { setNear(true); io.disconnect(); }
    }, { rootMargin: "300px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [near]);

  useEffect(() => {
    if (!near || stops.length === 0) return;
    let live = true;
    tripSnapshot(stops, dark).then(
      (s) => { if (live) { setSnap(s); setFailed(false); } },
      () => { if (live) setFailed(true); },
    );
    return () => { live = false; };
  }, [near, stops, dark]);

  if (failed || stops.length === 0) return null;
  // The bright green reads on the dark map; the pale light map needs a deeper one.
  const green = dark ? "#22c55e" : "#15803d";
  const line = snap?.points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ") ?? "";

  return (
    <div
      ref={ref}
      aria-hidden="true"
      data-trip-map
      className={`overflow-hidden rounded-xl bg-[var(--color-bg-tertiary)] shadow-[0_0_0_2px_var(--color-bg),0_8px_24px_rgb(0_0_0/0.35)] ${className}`}
    >
      {snap && (
        <>
          <img src={snap.url} alt="" className="size-full object-cover" draggable={false} />
          <svg viewBox={`0 0 ${SNAP_W} ${SNAP_H}`} preserveAspectRatio="none" className="absolute inset-0 size-full">
            {snap.points.length > 1 && (
              <polyline points={line} fill="none" stroke={green} strokeWidth={6} strokeLinecap="round" strokeLinejoin="round" />
            )}
            {snap.points.map((p, i) => (
              <circle key={i} cx={p.x} cy={p.y} r={10} fill="#ffffff" stroke={green} strokeWidth={6} />
            ))}
          </svg>
        </>
      )}
    </div>
  );
}
