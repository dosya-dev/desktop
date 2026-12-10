// An album drawn as a Trip: the route map numbering each place in the order
// the album's photos reached it, then one section per place under the same
// number, then "No location" last (no number, no map stop) holding every
// photo without a location, so nothing is dropped. With no geotagged photo
// there is no map and every photo sits under "No location". Numbers show only
// when every place is on the map. A locked photo never puts a place on the
// map (the server leaves locked files out of the route; should one arrive in
// a place anyway it is shown under "No location").
// Ported from apps/web/src/components/album/layouts/trip-body.tsx.
import { useEffect, useMemo } from "react";
import { TripRouteMap } from "@/components/album/TripRouteMap";
import { useAlbumPlaces } from "@/lib/use-albums";
import { PLACES_MAX_ITEMS, type AlbumPlaceSection } from "@/lib/album-api";
import { placeName, routeStops, sectionRange } from "@/lib/album-places";
import { intlLocale } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { plural, type LibraryItem } from "@/lib/library-request";
import { AlbumTile, BodyEmpty, BodyError, useTileHandlers } from "./parts";
import type { AlbumBodyProps } from "./types";

/** The section key of the no-location section. */
export const NO_LOCATION_KEY = "no-location";

const EMPTY: LibraryItem[] = [];
const isLocked = (f: LibraryItem) => f.lock_mode === "full_lock";

/** The places with their locked photos taken out (places left empty go), and those photos for No location. */
export function splitLocked(sections: AlbumPlaceSection[]): { places: AlbumPlaceSection[]; locked: LibraryItem[] } {
  const locked: LibraryItem[] = [];
  const places: AlbumPlaceSection[] = [];
  for (const s of sections) {
    const open = s.items.filter((f) => !isLocked(f));
    locked.push(...s.items.filter(isLocked));
    if (open.length === s.items.length) places.push(s);
    else if (open.length > 0) places.push({ ...s, items: open, count: open.length });
  }
  return { places, locked };
}

export function TripBody(props: AlbumBodyProps) {
  const { albumId, selected, selectable, favourites, activeId, onFilesChange } = props;
  const t = useT();
  const handlers = useTileHandlers(props);
  const query = useAlbumPlaces(albumId);
  const unnamed = t("album.label.unnamedPlace");

  const { places, noLocation } = useMemo(() => {
    const split = splitLocked(query.data?.sections ?? []);
    const rest = query.data?.noLocation ?? EMPTY;
    return { places: split.places, noLocation: split.locked.length ? [...rest, ...split.locked] : rest };
  }, [query.data]);
  const stops = useMemo(() => routeStops(places, unnamed), [places, unnamed]);
  // Numbers only make sense next to the map: every place must be on it.
  const numbered = stops.length > 0 && stops.length === places.length;

  // What the viewer and the right-click menu walk: the places in route order, then no-location.
  const files = useMemo(() => [...places.flatMap((s) => s.items), ...noLocation], [places, noLocation]);
  useEffect(() => { onFilesChange?.(files); }, [files, onFilesChange]);

  if (query.isLoading) {
    return (
      <div className="flex flex-col gap-4" aria-busy="true" data-album-loading>
        <div className="h-[250px] w-full animate-pulse rounded-[14px] bg-[var(--color-bg-tertiary)]" />
        <div className="grid grid-cols-[repeat(auto-fill,minmax(112px,1fr))] gap-1">
          {Array.from({ length: 12 }, (_, i) => <div key={i} className="aspect-square animate-pulse rounded-[7px] bg-[var(--color-bg-tertiary)]" />)}
        </div>
      </div>
    );
  }
  if (query.error || !query.data) return <BodyError message={t("album.error.yourPhotosAreStillHereTryAgain")} onRetry={() => void query.refetch()} />;
  if (files.length === 0) return <BodyEmpty />;

  const opts = { handlers, selected, favourites, activeId, selectable };
  const sections: { key: string; marker: string | null; name: string; sub: string | null; files: LibraryItem[] }[] = places.map((s, i) => ({
    key: s.key, marker: numbered ? String(i + 1) : null, name: placeName(s, unnamed), sub: `${sectionRange(s.from_day, s.to_day)} · ${plural("photos", s.items.length)}`, files: s.items,
  }));
  if (noLocation.length > 0) sections.push({ key: NO_LOCATION_KEY, marker: null, name: t("album.label.noLocation"), sub: plural("photos", noLocation.length), files: noLocation });

  return (
    <div className="flex flex-col gap-5" data-trip-body>
      {numbered && <TripRouteMap stops={stops} />}
      {sections.map((s) => (
        <section key={s.key} data-trip-section={s.key} className="flex flex-col gap-2">
          <h2 className="m-0 flex items-center gap-2 text-base font-semibold">
            {s.marker && (
              <span data-marker className="grid size-[22px] shrink-0 place-items-center rounded-full bg-[var(--color-text)] text-[11.5px] font-bold text-[var(--color-bg)]">
                {s.marker}
              </span>
            )}
            <bdi>{s.name}</bdi>
            {s.sub && <span className="text-[12.5px] font-normal tabular-nums text-[var(--color-text-secondary)]">{s.sub}</span>}
          </h2>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(112px,1fr))] gap-1 [&>div]:aspect-square [&>div]:rounded-[7px]">
            {s.files.map((f) => <AlbumTile key={f.id} file={f} opts={opts} />)}
          </div>
        </section>
      ))}
      {query.data.truncated && (
        <p data-trip-truncated className="m-0 text-center text-xs tabular-nums text-[var(--color-text-muted)]">
          {t("album.label.showingYourNewestPhotosWithAPlace", { count: PLACES_MAX_ITEMS.toLocaleString(intlLocale()) })}
        </p>
      )}
    </div>
  );
}
