/**
 * Music > Listen now, as the Desktop app · Listen now board draws it: a
 * header with search (which opens Songs with the query) and New playlist;
 * Jump back in (the playlists and albums played lately, three across, two
 * rows); Albums in your workspace (the albums members made, then the albums
 * the song tags describe, six across); and Recently played (the songs played
 * lately, in two columns; a click plays them from that song).
 *
 * A library with no songs shows none of those empty sections: the compact
 * "No songs yet" with Get started back to the intro (components/music/MusicIntro).
 */
import { useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Disc3, History, Music, Plus, Search } from "lucide-react";
import { CARD_GRID, ListCard, TagAlbumCard } from "@/components/music/ListCard";
import { libraryIsEmpty, MusicEmptyLibrary } from "@/components/music/MusicIntro";
import { ListCover } from "@/components/music/ListCover";
import { songTime } from "@/components/music/format";
import { songTitleOf, songToTrack } from "@/components/music/queue-tracks";
import { BTN_PRIMARY, CardSkeletons, MusicEmpty, PAGE, Skeleton } from "@/components/music/ui";
import { ErrorState } from "@/components/ErrorState";
import { useT } from "@/lib/i18n";
import type { LibrarySong, MusicList, TagAlbum } from "@/lib/music-api";
import { useMusicHome, useMusicLibrary, useMusicLists } from "@/lib/use-music";
import { useMusicPlayer } from "@/stores/music-player";
import { useMusicUi } from "@/stores/music-ui";

const JUMP_SHOWN = 6;
const ALBUMS_SHOWN = 6;
const RECENT_SHOWN = 8;

function SectionHead({ id, title, to }: { id: string; title: string; to?: string }) {
  const t = useT();
  return (
    <div className="flex items-baseline justify-between gap-3">
      <h2 id={id} className="text-lg font-semibold">{title}</h2>
      {to && (
        <Link to={to} className="text-[13px] font-semibold text-[var(--color-primary-text)] hover:underline focus-visible:outline-2 focus-visible:outline-[var(--color-primary)]">
          {t("music.action.seeAll")}
        </Link>
      )}
    </div>
  );
}

function JumpTile({ list }: { list: MusicList }) {
  const t = useT();
  const meta = list.kind === "album" ? t("music.label.album") : t("music.label.countSongs", { count: list.song_count });
  return (
    <Link
      to={`/music/lists/${encodeURIComponent(list.id)}`}
      data-jump={list.id}
      className="flex h-[60px] min-w-0 items-center gap-3 overflow-hidden rounded-[10px] bg-[var(--color-bg-secondary)] transition-colors hover:bg-[var(--color-bg-tertiary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-primary)]"
    >
      <ListCover fileIds={list.cover_file_ids} coverFileId={list.cover_file_id} size="tile" kind={list.kind} />
      <span className="min-w-0 flex-1 truncate text-sm font-semibold" dir="auto">{list.title}</span>
      <span className="shrink-0 pe-3 text-xs text-[var(--color-text-muted)] tabular-nums">{meta}</span>
    </Link>
  );
}

export function ListenNowPage() {
  const t = useT();
  const navigate = useNavigate();
  const home = useMusicHome();
  const albums = useMusicLists("album");
  const tags = useMusicLibrary({ view: "albums", limit: ALBUMS_SHOWN });
  const currentFileId = useMusicPlayer((s) => s.queue[s.index]?.fileId ?? null);
  const [search, setSearch] = useState("");

  const recent = home.data?.recent ?? [];
  const jump = recent.flatMap((r) => (r.kind === "list" ? [r.list] : [])).slice(0, JUMP_SHOWN);
  const songs: LibrarySong[] = recent.flatMap((r) => (r.kind === "song" ? [r.song] : [])).slice(0, RECENT_SHOWN);
  const madeAlbums = albums.data ?? [];
  const tagAlbums = ((tags.data?.items ?? []) as TagAlbum[]).slice(0, Math.max(0, ALBUMS_SHOWN - madeAlbums.length));
  const albumsLoading = albums.isLoading || tags.isLoading;
  // Either read failing is a failed section, never "No albums yet".
  const albumsFailed = (albums.isError && !albums.data) || (tags.isError && !tags.data);
  const retryAlbums = () => {
    if (albums.isError) void albums.refetch();
    if (tags.isError) void tags.refetch();
  };
  const homeFailed = home.isError && !home.data;

  const onSearch = (e: FormEvent) => {
    e.preventDefault();
    const q = search.trim();
    navigate(q ? `/music/songs?q=${encodeURIComponent(q)}` : "/music/songs");
  };
  // The songs on screen play in order, from the one clicked.
  const playFrom = (index: number) => useMusicPlayer.getState().playQueue(songs.map(songToTrack), index);

  if (libraryIsEmpty(home.data)) {
    return <div className={PAGE} data-music-page="listen"><MusicEmptyLibrary /></div>;
  }

  return (
    <div className={PAGE} data-music-page="listen">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <h1 className="text-[34px] font-bold tracking-tight">{t("music.label.listenNow")}</h1>
        <div className="flex flex-wrap items-center gap-2">
          <form role="search" onSubmit={onSearch} className="relative">
            <Search className="pointer-events-none absolute start-3 top-2.5 size-4 text-[var(--color-text-muted)]" aria-hidden="true" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("music.placeholder.searchYourSongs")}
              aria-label={t("music.placeholder.searchYourSongs")}
              data-testid="music-search"
              className="h-9 w-64 rounded-full border bg-transparent ps-9 pe-3 text-[13px] outline-none focus:border-[var(--color-primary)]"
              style={{ borderColor: "var(--color-border)" }}
            />
          </form>
          <button type="button" className={BTN_PRIMARY} onClick={() => useMusicUi.getState().openNewPlaylist()} data-testid="new-playlist">
            <Plus className="size-4" aria-hidden="true" /> {t("music.action.newPlaylist")}
          </button>
        </div>
      </header>

      <section className="flex flex-col gap-3" aria-labelledby="jump-back-in" data-section="jump-back-in">
        <SectionHead id="jump-back-in" title={t("music.heading.jumpBackIn")} />
        {home.isLoading ? (
          <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-3" aria-busy="true">
            {Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-[60px] !rounded-[10px]" />)}
          </div>
        ) : homeFailed ? (
          <ErrorState compact inline icon={History} cards="rows" title={t("music.error.couldNotLoadWhatYouPlayed")} testId="listen-home-error" error={home.error} onRetry={() => { void home.refetch(); }} retrying={home.isFetching} />
        ) : jump.length === 0 ? (
          <MusicEmpty size="inline" icon={History} title={t("music.empty.nothingPlayedYet")} description={t("music.description.playSomethingToSeeItHere")} />
        ) : (
          <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-3">
            {jump.map((l) => <JumpTile key={l.id} list={l} />)}
          </div>
        )}
      </section>

      <section className="flex flex-col gap-3" aria-labelledby="workspace-albums" data-section="workspace-albums">
        <SectionHead id="workspace-albums" title={t("music.heading.albumsInYourWorkspace")} to="/music/albums" />
        {albumsLoading ? (
          <CardSkeletons />
        ) : albumsFailed ? (
          <ErrorState compact inline icon={Disc3} cards="rows" title={t("music.error.couldNotLoadAlbums")} testId="listen-albums-error" error={albums.error ?? tags.error} onRetry={retryAlbums} retrying={albums.isFetching || tags.isFetching} />
        ) : madeAlbums.length + tagAlbums.length === 0 ? (
          <MusicEmpty size="inline" icon={Disc3} title={t("music.empty.noAlbumsYet")} description={t("music.description.noAlbumsYet")} />
        ) : (
          <div className={CARD_GRID}>
            {madeAlbums.slice(0, ALBUMS_SHOWN).map((l) => <ListCard key={l.id} list={l} />)}
            {tagAlbums.map((a) => <TagAlbumCard key={a.key} album={a} />)}
          </div>
        )}
      </section>

      {/* The same read as Jump back in: its error and Try again stand for both. */}
      {!homeFailed && <section className="flex flex-col gap-2.5" aria-labelledby="recently-played" data-section="recently-played">
        <SectionHead id="recently-played" title={t("music.heading.recentlyPlayed")} />
        {home.isLoading ? (
          <div className="grid grid-cols-1 gap-x-6 gap-y-1 md:grid-cols-2" aria-busy="true">
            {Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-12" />)}
          </div>
        ) : songs.length === 0 ? (
          <MusicEmpty size="inline" icon={Music} title={t("music.empty.noSongsPlayedYet")} description={t("music.description.playSomethingToSeeItHere")} />
        ) : (
          <ul className="grid grid-cols-1 gap-x-6 gap-y-1 md:grid-cols-2">
            {songs.map((s, i) => {
              const title = songTitleOf(s);
              const current = s.file_id === currentFileId;
              return (
                <li key={s.file_id}>
                  <button
                    type="button"
                    data-recent-song={s.file_id}
                    aria-current={current ? "true" : undefined}
                    onClick={() => playFrom(i)}
                    className={`flex h-12 w-full items-center gap-3 rounded-lg border-b px-2 text-start transition-colors hover:bg-[var(--color-bg-secondary)] focus-visible:outline-2 focus-visible:outline-[var(--color-primary)] ${
                      current ? "text-[var(--color-primary-text)]" : ""
                    }`}
                    style={{ borderColor: "var(--color-border)" }}
                  >
                    {/* The name is the row's own text after a hidden verb, never a
                        shorter aria-label: a label that leaves out what the row shows
                        fails WCAG 2.5.3 (label in name) for voice control users. */}
                    <span className="sr-only">{t("common.accessibility.play")} </span>
                    <ListCover fileIds={[s.file_id]} size="row" kind="album" />
                    <span className="min-w-0 flex-1 truncate text-sm font-semibold" dir="auto">{title}</span>
                    {s.artist && <span className="max-w-[40%] truncate text-xs text-[var(--color-text-muted)]" dir="auto">{s.artist}</span>}
                    <span className="w-10 shrink-0 text-end text-xs text-[var(--color-text-muted)] tabular-nums">{songTime(s.duration_ms)}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>}
    </div>
  );
}
