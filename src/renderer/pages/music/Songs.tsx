/**
 * Music > Songs: every song the member can open, read from the library API in
 * pages of 500 (its largest), with "Load more" for the next page. Search goes
 * to the API's `q` and lives in the URL (?q=), so Listen now's search lands
 * here already filtered. A row plays the loaded songs from itself, in the
 * order shown. Adapted from apps/web/src/pages/music/songs.tsx.
 */
import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import { Music, Search } from "lucide-react";
import { SongTable } from "@/components/music/SongTable";
import { songToItem, songToTrack } from "@/components/music/queue-tracks";
import { LoadMore, MusicEmpty, PAGE, RowSkeletons } from "@/components/music/ui";
import { ErrorState } from "@/components/ErrorState";
import { MusicEmptyLibrary, useMusicLibraryEmpty } from "@/components/music/MusicIntro";
import { useT } from "@/lib/i18n";
import { getLibrary, type LibrarySong } from "@/lib/music-api";
import { LIBRARY_MAX_PAGE, MUSIC_QUERY_ROOT, MUSIC_STALE_MS } from "@/lib/use-music";
import { useWorkspace } from "@/lib/workspace-context";
import { useMusicPlayer } from "@/stores/music-player";

export function SongsPage() {
  const t = useT();
  const ws = useWorkspace().active?.id ?? "";
  const [params, setParams] = useSearchParams();
  const q = (params.get("q") ?? "").trim();
  const [search, setSearch] = useState(q);
  const currentFileId = useMusicPlayer((s) => s.queue[s.index]?.fileId ?? null);
  const libraryEmpty = useMusicLibraryEmpty();

  // Typing settles for 300 ms before it becomes the query (and the URL).
  useEffect(() => {
    const next = search.trim();
    if (next === q) return;
    const id = setTimeout(() => {
      setParams((p) => {
        const n = new URLSearchParams(p);
        if (next) n.set("q", next); else n.delete("q");
        return n;
      }, { replace: true });
    }, 300);
    return () => clearTimeout(id);
  }, [search, q, setParams]);

  const query = useInfiniteQuery({
    queryKey: [MUSIC_QUERY_ROOT, ws, "songs-table", q],
    queryFn: ({ pageParam }) => getLibrary(ws, { view: "songs", q: q || undefined, cursor: pageParam, limit: LIBRARY_MAX_PAGE }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    enabled: !!ws,
    // A new search keeps the old rows on screen until its own arrive.
    placeholderData: keepPreviousData,
    staleTime: MUSIC_STALE_MS,
    refetchOnWindowFocus: false,
  });

  // The cursor is an offset over a live list, so a song can come back on the next page: keep the first copy.
  const songs = useMemo(() => {
    const seen = new Map<string, LibrarySong>();
    for (const p of query.data?.pages ?? []) for (const s of p.items as LibrarySong[]) if (!seen.has(s.file_id)) seen.set(s.file_id, s);
    return [...seen.values()];
  }, [query.data]);
  const items = useMemo(() => songs.map(songToItem), [songs]);
  const total = query.data?.pages[0]?.total ?? 0;
  const failed = query.isError && !query.data && !query.isFetching;
  const moreFailed = query.isFetchNextPageError && !query.isFetching;

  const playFrom = (index: number) => useMusicPlayer.getState().playQueue(songs.map(songToTrack), index);

  return (
    <div className={PAGE} data-music-page="songs">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-[34px] font-bold tracking-tight">{t("music.label.songs")}</h1>
          <p className="min-h-5 text-sm text-[var(--color-text-secondary)] tabular-nums">{query.data ? t("music.label.countSongs", { count: total }) : ""}</p>
        </div>
        <div className="relative">
          <Search className="pointer-events-none absolute start-3 top-2.5 size-4 text-[var(--color-text-muted)]" aria-hidden="true" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("music.placeholder.searchYourSongs")}
            aria-label={t("music.placeholder.searchYourSongs")}
            data-testid="songs-search"
            className="h-9 w-64 rounded-full border bg-transparent ps-9 pe-3 text-[13px] outline-none focus:border-[var(--color-primary)]"
            style={{ borderColor: "var(--color-border)" }}
          />
        </div>
      </header>

      {failed ? (
        <ErrorState testId="songs-error" icon={Music} cards="rows" title={t("music.error.couldNotLoadYourSongs")} error={query.error} onRetry={() => void query.refetch()} retrying={query.isFetching} />
      ) : query.isLoading ? (
        <RowSkeletons count={8} />
      ) : items.length === 0 && libraryEmpty ? (
        <MusicEmptyLibrary />
      ) : items.length === 0 ? (
        <MusicEmpty icon={q ? Search : Music} title={t("music.empty.noSongsFound")} description={q ? t("music.description.tryAnotherTitleArtistOrAlbum") : undefined} />
      ) : (
        <>
          <SongTable items={items} currentFileId={currentFileId} numbering="index" onPlay={playFrom} />
          <LoadMore
            hasMore={!!query.hasNextPage}
            failed={moreFailed}
            loading={query.isFetchingNextPage}
            onClick={() => { if (!query.isFetchingNextPage) void query.fetchNextPage(); }}
            testId="more-songs"
          />
        </>
      )}
    </div>
  );
}
