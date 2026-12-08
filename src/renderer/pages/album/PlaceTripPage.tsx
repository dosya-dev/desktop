// Album > Places > one trip: the trip's title and dates, then one section per
// place ("Kaş · Jul 12 – 15") in the order the server sends them, each drawn
// with the Library's own tiles, open-only: no selection here. A tile opens the
// file viewer, whose previous and next walk the whole trip, across sections.
// Above the sections a route map numbers each place, and each section heading
// carries its number. A trip that no longer exists says so rather than failing.
// Ported in spirit from apps/web/src/pages/album/place-trip.tsx.
import { useCallback, useMemo, useState, type MouseEvent as ReactMouseEvent } from "react";
import { Link, useParams } from "react-router-dom";
import { Archive, ArrowLeft, ImagePlus, Images, MapPin } from "lucide-react";
import { toast } from "sonner";
import { FileViewer } from "@/components/files/FileViewer";
import { CtxItem } from "@/components/files/FileContextMenu";
import { useFileActionDialogs } from "@/components/files/useFileActionDialogs";
import { AlbumFileMenu, type AlbumMenuAt } from "@/components/album/AlbumFileMenu";
import { AddToAlbumDialog } from "@/components/album/AddToAlbumDialog";
import { TripRouteMap } from "@/components/album/TripRouteMap";
import { AlbumTile, BodyError } from "@/components/album/layouts/parts";
import type { ItemHandlers } from "@/components/files/LibraryGrid";
import { menuPoint } from "@/components/ui/Menu";
import { isAlbumNotEnabled } from "@/lib/album-api";
import { placeName, routeStops, sectionRange, tripRange, tripTitle } from "@/lib/album-places";
import { ApiError } from "@/lib/api-client";
import { useArchivePhotos, usePlaceTrip } from "@/lib/use-albums";
import { useFavourites } from "@/lib/use-favourites";
import { useWorkspace } from "@/lib/workspace-context";
import { copyKind, plural, type LibraryItem } from "@/lib/library-request";
import { useDir, useT } from "@/lib/i18n";

const EMPTY_SET = new Set<string>();
const noop = () => {};

export function PlaceTripPage() {
  const { tripId } = useParams<{ tripId: string }>();
  const wsId = useWorkspace().active?.id ?? "";
  // Keyed, so the open viewer never carries over to another trip or workspace.
  return <Trip key={`${wsId}|${tripId ?? ""}`} wsId={wsId} tripId={tripId ?? ""} />;
}

function Trip({ wsId, tripId }: { wsId: string; tripId: string }) {
  const t = useT();
  const dir = useDir();
  const trip = usePlaceTrip(tripId || null);
  const favouriteStore = useFavourites(wsId);
  const favourites = favouriteStore.ids;
  const archive = useArchivePhotos();
  const [viewing, setViewing] = useState<LibraryItem | null>(null);
  const [menu, setMenu] = useState<AlbumMenuAt | null>(null);
  const [albumIds, setAlbumIds] = useState<string[] | null>(null);

  const sections = useMemo(() => trip.data?.sections ?? [], [trip.data]);
  const files = useMemo(() => sections.flatMap((s) => s.items), [sections]);
  const unnamed = t("album.label.unnamedPlace");
  const stops = useMemo(() => routeStops(sections, unnamed), [sections, unnamed]);
  // Numbers only make sense next to the map: every section must be on it.
  const numbered = stops.length > 0 && stops.length === sections.length;

  const onOpen = useCallback((f: LibraryItem) => {
    // A locked file opens from Files, where its unlock prompt lives.
    if (f.lock_mode === "full_lock") return;
    setViewing(f);
  }, []);
  const fail = () => toast.error(t("files.error.somethingWentWrong"));
  const onFavourite = useCallback((id: string) => {
    favouriteStore.toggle(id).catch(() => toast.error(t("files.error.somethingWentWrong"), { description: t("files.error.couldNotUpdateFavourites") }));
  }, [favouriteStore, t]);
  const onContextMenu = useCallback((e: ReactMouseEvent, f: LibraryItem) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ ...menuPoint(e as ReactMouseEvent<HTMLElement>, dir), file: f });
  }, [dir]);

  const dialogs = useFileActionDialogs({ wsId, onView: onOpen, onChanged: () => void trip.refetch() });
  const handlers = useMemo<ItemHandlers>(() => ({ selectable: false, open: onOpen, toggle: noop, favourite: onFavourite, contextMenu: onContextMenu }), [onOpen, onFavourite, onContextMenu]);
  const opts = { handlers, selected: EMPTY_SET, favourites, activeId: viewing?.id ?? null, selectable: false };

  const back = (
    <Link
      to="/album/places"
      data-testid="back-to-places"
      className="inline-flex w-fit items-center gap-1.5 rounded-md text-sm text-[var(--color-text-secondary)] hover:text-[var(--color-text)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-primary)]"
    >
      <ArrowLeft size={16} className="rtl:-scale-x-100" aria-hidden="true" /> {t("album.label.places")}
    </Link>
  );

  // 404 is "this trip has changed" - unless Album itself is off here.
  const off = isAlbumNotEnabled(trip.error);
  const gone = !off && trip.error instanceof ApiError && trip.error.status === 404;
  const stateBlock = (icon: React.ReactNode, text: string) => (
    <div data-album-empty className="flex flex-col items-center gap-3 py-20 text-center">
      {icon}
      <p className="m-0 text-sm font-medium">{text}</p>
    </div>
  );

  let body;
  if (trip.isLoading) {
    body = (
      <div className="flex flex-col gap-4" aria-busy="true" data-album-loading>
        <div className="h-9 w-64 animate-pulse rounded-lg bg-[var(--color-bg-tertiary)]" />
        <div className="grid grid-cols-[repeat(auto-fill,minmax(112px,1fr))] gap-1">
          {Array.from({ length: 12 }, (_, i) => <div key={i} className="aspect-square animate-pulse rounded-[7px] bg-[var(--color-bg-tertiary)]" />)}
        </div>
      </div>
    );
  } else if (off) {
    body = stateBlock(<Images size={32} className="text-[var(--color-text-muted)]" aria-hidden="true" />, t("album.empty.albumIsNotAvailableInThisWorkspace"));
  } else if (gone || (trip.data && sections.length === 0)) {
    body = stateBlock(<MapPin size={32} className="text-[var(--color-text-muted)]" aria-hidden="true" />, t("album.empty.thisTripIsNoLongerHere"));
  } else if (trip.error || !trip.data) {
    body = <BodyError message={t("files.error.somethingWentWrong")} onRetry={() => void trip.refetch()} />;
  } else {
    const info = trip.data.trip;
    body = (
      <>
        <header className="flex flex-col gap-0.5">
          <h1 className="m-0 text-2xl font-semibold" dir="auto">{tripTitle(info, unnamed)}</h1>
          <p className="m-0 text-xs text-[var(--color-text-secondary)] tabular-nums">
            {tripRange(info.from_day, info.to_day)} · {plural(copyKind("media"), info.count)}
          </p>
        </header>
        {numbered && <TripRouteMap stops={stops} />}
        <div className="flex flex-col gap-8">
          {sections.map((s, i) => (
            <section key={s.key} data-place-section={s.key} className="flex flex-col gap-2">
              <h2 className="m-0 flex items-center gap-2 text-base font-semibold">
                {numbered && (
                  <span data-marker className="grid size-[22px] shrink-0 place-items-center rounded-full bg-[var(--color-text)] text-[11.5px] font-bold text-[var(--color-bg)]">
                    {i + 1}
                  </span>
                )}
                <bdi>{placeName(s, unnamed)}</bdi>
                <span className="text-[12.5px] font-normal tabular-nums text-[var(--color-text-secondary)]">
                  {sectionRange(s.from_day, s.to_day)} · {plural("photos", s.items.length)}
                </span>
              </h2>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(112px,1fr))] gap-1 [&>div]:aspect-square [&>div]:rounded-[7px]">
                {s.items.map((f) => <AlbumTile key={f.id} file={f} opts={opts} />)}
              </div>
            </section>
          ))}
        </div>
      </>
    );
  }

  return (
    <div className="flex flex-col gap-5 px-7 py-5">
      {back}
      {body}
      {menu && (
        <AlbumFileMenu
          at={menu}
          onClose={() => setMenu(null)}
          canLock={false}
          canHide={false}
          isFavourite={favourites.has(menu.file.id)}
          handlers={{ ...dialogs.handlersFor(menu.file), onView: () => onOpen(menu.file), onFavourite: () => onFavourite(menu.file.id) }}
          extra={
            <>
              <CtxItem id="add-to-album" icon={<ImagePlus size={14} />} label={t("album.action.addToAlbum")} onClick={() => { const f = menu.file; setMenu(null); setAlbumIds([f.id]); }} />
              <CtxItem
                id="archive"
                icon={<Archive size={14} />}
                label={t("album.action.archive")}
                disabled={archive.isPending}
                onClick={() => { const f = menu.file; setMenu(null); archive.mutate({ fileIds: [f.id] }, { onError: fail }); }}
              />
            </>
          }
        />
      )}
      {albumIds && <AddToAlbumDialog fileIds={albumIds} onClose={() => setAlbumIds(null)} onDone={() => setAlbumIds(null)} />}
      {dialogs.element}
      {viewing && (
        <FileViewer
          file={viewing}
          files={files.filter((f) => f.lock_mode !== "full_lock")}
          workspaceId={wsId}
          onClose={() => setViewing(null)}
          onNavigate={(f) => setViewing(f as LibraryItem)}
        />
      )}
    </div>
  );
}
