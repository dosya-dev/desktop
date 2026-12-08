// Album > Places: one card per trip, newest first. A trip is a stretch of
// geotagged photos and videos (real EXIF GPS only) with no gap of more than
// two days, at most a month long; it can cover several places. When the
// member has more than 20,000 such items the server groups only the newest
// (`truncated`) and a line under the grid says so. The server builds the trips
// and names the places; this page only draws them. Each card opens the trip
// (PlaceTripPage). Its corner holds a small route map of the trip's stops.
// Ported in spirit from apps/web/src/pages/album/places.tsx.
import { Link } from "react-router-dom";
import { MapPin } from "lucide-react";
import { FilePreviewImage } from "@/components/files/FilePreviewImage";
import { TripMiniMap } from "@/components/album/TripMiniMap";
import { usePlaceTrips } from "@/lib/use-albums";
import { PLACES_MAX_ITEMS, type PlaceTrip } from "@/lib/album-api";
import { tripRange, tripTitle } from "@/lib/album-places";
import { intlLocale } from "@/lib/format";
import { copyKind, plural } from "@/lib/library-request";
import { useT } from "@/lib/i18n";

function CoverImage({ fileId }: { fileId: string }) {
  return (
    <FilePreviewImage
      fileId={fileId}
      fileName="cover.jpg"
      size={512}
      className="size-full object-cover transition-[filter] group-hover:brightness-105"
      fallback={<div className="size-full bg-[var(--color-bg-tertiary)]" />}
    />
  );
}

/** One photo fills the card; two sit side by side; three put the first tall on the start side; four make a 2x2. */
function Collage({ ids }: { ids: string[] }) {
  const covers = ids.slice(0, 4);
  if (covers.length === 0) {
    return <div className="flex size-full items-center justify-center"><MapPin size={32} className="text-[var(--color-text-muted)]" aria-hidden="true" /></div>;
  }
  if (covers.length === 1) return <CoverImage fileId={covers[0]} />;
  const grid = covers.length === 2 ? "grid-cols-2 grid-rows-1" : "grid-cols-2 grid-rows-2";
  return (
    <div className={`grid size-full gap-0.5 ${grid}`}>
      {covers.map((id, i) => (
        <div key={id} className={`min-h-0 overflow-hidden ${covers.length === 3 && i === 0 ? "row-span-2" : ""}`}>
          <CoverImage fileId={id} />
        </div>
      ))}
    </div>
  );
}

function TripCard({ trip }: { trip: PlaceTrip }) {
  const t = useT();
  return (
    <Link
      to={`/album/places/${encodeURIComponent(trip.id)}`}
      data-trip={trip.id}
      className="group flex flex-col gap-2.5 rounded-2xl focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--color-primary)]"
    >
      <div className="relative aspect-[4/3] overflow-hidden rounded-2xl bg-[var(--color-bg-tertiary)]">
        <Collage ids={trip.cover_file_ids} />
        {/* `stops` is absent from a response an older API sent. */}
        <TripMiniMap stops={trip.stops ?? []} className="absolute bottom-2.5 end-2.5 aspect-[4/3] w-[36%]" />
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <span className="truncate text-[15px] font-semibold" dir="auto">{tripTitle(trip, t("album.label.unnamedPlace"))}</span>
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--color-text-secondary)] tabular-nums">
          <span>{tripRange(trip.from_day, trip.to_day)}</span>
          <span>· {plural(copyKind("media"), trip.count)}</span>
        </span>
      </div>
    </Link>
  );
}

export function PlacesTab() {
  const t = useT();
  const trips = usePlaceTrips();
  const list = trips.data?.trips ?? [];

  let body;
  if (trips.isLoading) {
    body = (
      <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-5" aria-busy="true" data-album-loading>
        {Array.from({ length: 4 }, (_, i) => <div key={i} className="aspect-[4/3] animate-pulse rounded-2xl bg-[var(--color-bg-tertiary)]" />)}
      </div>
    );
  } else if (trips.error) {
    body = (
      <div role="alert" className="flex flex-col items-center gap-3 py-20 text-center">
        <p className="m-0 text-sm font-medium">{t("files.error.somethingWentWrong")}</p>
        <button type="button" onClick={() => void trips.refetch()} className="rounded-lg border px-3 py-1.5 text-xs hover:bg-[var(--color-bg-secondary)]" style={{ borderColor: "var(--color-border)" }}>
          {t("common.action.tryAgain")}
        </button>
      </div>
    );
  } else if (list.length === 0) {
    body = (
      <div data-album-empty className="flex flex-col items-center gap-2 py-20 text-center">
        <MapPin size={32} className="text-[var(--color-text-muted)]" aria-hidden="true" />
        <p className="m-0 text-sm font-medium">{t("album.empty.noTripsYet")}</p>
        <p className="m-0 max-w-80 text-[13px] text-[var(--color-text-secondary)]">{t("album.empty.photosWithALocationShowUpHere")}</p>
      </div>
    );
  } else {
    body = (
      <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-x-5 gap-y-7" data-testid="trip-grid">
        {list.map((trip) => <TripCard key={trip.id} trip={trip} />)}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6 px-7 py-5">
      <header className="flex flex-col gap-0.5">
        <h1 className="m-0 text-2xl font-semibold">{t("album.label.places")}</h1>
        <p className="m-0 min-h-[18px] text-xs text-[var(--color-text-secondary)] tabular-nums">{trips.data ? t("album.label.countTrips", { count: list.length }) : ""}</p>
      </header>
      {body}
      {trips.data?.truncated && list.length > 0 && (
        <p data-places-truncated className="m-0 text-center text-xs tabular-nums text-[var(--color-text-muted)]">
          {t("album.label.showingYourNewestPhotosWithAPlace", { count: PLACES_MAX_ITEMS.toLocaleString(intlLocale()) })}
        </p>
      )}
    </div>
  );
}
