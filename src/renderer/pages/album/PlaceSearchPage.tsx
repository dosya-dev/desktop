// Album > Photos search > one place: every visible photo and video of a
// place from the search's Places row (a town or a whole country), newest
// first, grouped by month and drawn with the Library's own tiles, open-only.
// Archived photos are included and carry the Archived badge. Pages follow
// next_cursor (never the page length); an id already shown is dropped. The
// back link returns to Photos with the search that opened this page.
// Ported in spirit from apps/web/src/pages/album/search-place.tsx.
import { useMemo } from "react";
import { Link, useLocation, useParams } from "react-router-dom";
import { useInfiniteQuery } from "@tanstack/react-query";
import { ArrowLeft, Images, MapPin } from "lucide-react";
import { BodyError, LoadMore } from "@/components/album/layouts/parts";
import { SearchGrid, type SearchGroup } from "@/components/album/SearchGrid";
import { isAlbumSearchOff, mergeSearchItems, searchAlbumPlace, type SearchItem } from "@/lib/album-api";
import { albumsQueryKey } from "@/lib/use-albums";
import { takenIsWallClockOf } from "@/lib/library-request";
import { intlLocale } from "@/lib/locale-state";
import { useWorkspace } from "@/lib/workspace-context";
import { useT } from "@/lib/i18n";
import { toast } from "sonner";

/** Under the albums root: an archive or unarchive from the menu refreshes the badges. */
export const searchPlaceKey = (ws: string, key: string) => [...albumsQueryKey(ws), "search-place", key] as const;

/** Consecutive items of the same month (in the item's zone, as the Library's days), newest first as loaded. */
export function monthGroupsOf(items: SearchItem[]): SearchGroup[] {
  const groups: SearchGroup[] = [];
  for (const f of items) {
    const utc = takenIsWallClockOf(f, "media");
    const d = new Date(f.taken_at * 1000);
    const y = utc ? d.getUTCFullYear() : d.getFullYear();
    const m = (utc ? d.getUTCMonth() : d.getMonth()) + 1;
    const key = `${y}-${String(m).padStart(2, "0")}`;
    const last = groups[groups.length - 1];
    if (last && last.key === key) { last.files.push(f); continue; }
    const label = d.toLocaleDateString(intlLocale(), { month: "long", year: "numeric", ...(utc ? { timeZone: "UTC" } : {}) });
    groups.push({ key, label, files: [f] });
  }
  return groups;
}

export function PlaceSearchPage() {
  const { key } = useParams<{ key: string }>();
  const wsId = useWorkspace().active?.id ?? "";
  // Keyed, so an open viewer or menu never carries over to another place or workspace.
  return <Place key={`${wsId}|${key ?? ""}`} wsId={wsId} placeKey={key ?? ""} />;
}

function Place({ wsId, placeKey }: { wsId: string; placeKey: string }) {
  const t = useT();
  const from = useLocation().state as { q?: unknown } | null;
  const backQuery = typeof from?.q === "string" ? from.q : "";
  const q = useInfiniteQuery({
    queryKey: searchPlaceKey(wsId, placeKey),
    queryFn: ({ pageParam }) => searchAlbumPlace(wsId, placeKey, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: !!wsId && !!placeKey,
  });

  const pages = q.data?.pages;
  const place = pages?.[0]?.place ?? null;
  const items = useMemo(() => (pages ?? []).reduce<SearchItem[]>((acc, p) => mergeSearchItems(acc, p.items), []), [pages]);
  const groups = useMemo(() => monthGroupsOf(items), [items]);
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = q;
  // A failed next page keeps what is shown and says so, as PhotoSearch's load-more does.
  const loadMore = () => {
    if (!hasNextPage || isFetchingNextPage) return;
    void fetchNextPage().then((r) => { if (r.isFetchNextPageError) toast.error(t("album.search.error")); });
  };

  const back = (
    <Link
      to={backQuery ? `/album/photos?${new URLSearchParams({ q: backQuery })}` : "/album/photos"}
      data-testid="back-to-photos"
      className="inline-flex w-fit items-center gap-1.5 rounded-md text-sm text-[var(--color-text-secondary)] hover:text-[var(--color-text)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-primary)]"
    >
      <ArrowLeft size={16} className="rtl:-scale-x-100" aria-hidden="true" /> {t("common.heading.photos")}
    </Link>
  );
  const stateBlock = (icon: React.ReactNode, text: string) => (
    <div data-album-empty className="flex flex-col items-center gap-3 py-20 text-center">
      {icon}
      <p className="m-0 text-sm font-medium" dir="auto">{text}</p>
    </div>
  );

  let body;
  if (q.isLoading) {
    body = (
      <div className="flex flex-col gap-4" aria-busy="true" data-album-loading>
        <div className="h-9 w-64 animate-pulse rounded-lg bg-[var(--color-bg-tertiary)]" />
        <div className="grid grid-cols-[repeat(auto-fill,minmax(112px,1fr))] gap-1">
          {Array.from({ length: 12 }, (_, i) => <div key={i} className="aspect-square animate-pulse rounded-[7px] bg-[var(--color-bg-tertiary)]" />)}
        </div>
      </div>
    );
  } else if (isAlbumSearchOff(q.error)) {
    // Album or its search switched off (or a deep link into a workspace without it): not a retry.
    body = stateBlock(<Images size={32} className="text-[var(--color-text-muted)]" aria-hidden="true" />, t("album.empty.albumIsNotAvailableInThisWorkspace"));
  } else if (q.error && items.length === 0) {
    body = <BodyError message={t("album.search.error")} onRetry={() => void q.refetch()} />;
  } else {
    body = (
      <>
        {place && (
          <header className="flex flex-col gap-0.5">
            <h1 className="m-0 text-2xl font-semibold" dir="auto">{place.name}</h1>
            {place.country && place.country !== place.name && <p className="m-0 text-[13px] text-[var(--color-text-secondary)]" dir="auto">{place.country}</p>}
          </header>
        )}
        {items.length === 0 ? (
          stateBlock(<MapPin size={32} className="text-[var(--color-text-muted)]" aria-hidden="true" />, t("album.search.noResults", { query: place?.name ?? "" }))
        ) : (
          <div>
            <SearchGrid wsId={wsId} groups={groups} onChanged={() => void q.refetch()} />
            <LoadMore hasMore={!!hasNextPage} isLoadingMore={isFetchingNextPage} loadMore={loadMore} />
          </div>
        )}
      </>
    );
  }

  return (
    <div className="flex flex-col gap-5 px-7 py-5">
      {back}
      {body}
    </div>
  );
}
