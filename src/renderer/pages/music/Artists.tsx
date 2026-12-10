/**
 * Music > Artists: the artists the song tags name, as a grid, 100 at a time
 * with "Load more". Each opens its artist page. Ported from
 * apps/web/src/pages/music/artists.tsx.
 */
import { Link } from "react-router-dom";
import { MicVocal } from "lucide-react";
import { CARD_GRID } from "@/components/music/ListCard";
import { ListCover } from "@/components/music/ListCover";
import { CardSkeletons, LoadMore, MusicEmpty, PAGE } from "@/components/music/ui";
import { MusicEmptyLibrary, useMusicLibraryEmpty } from "@/components/music/MusicIntro";
import { ErrorState } from "@/components/ErrorState";
import { useT } from "@/lib/i18n";
import type { TagArtist } from "@/lib/music-api";
import { useMusicLibraryPaged } from "@/lib/use-music";

export function ArtistsPage() {
  const t = useT();
  const artists = useMusicLibraryPaged({ view: "artists" });
  const libraryEmpty = useMusicLibraryEmpty();
  // Songs with no artist tag have no artist (the server skips them); they are still on Songs.
  const items = (artists.items as TagArtist[]).filter((a) => a.key);

  return (
    <div className={PAGE} data-music-page="artists">
      <header className="flex flex-col gap-1">
        <h1 className="text-[34px] font-bold tracking-tight">{t("music.label.artists")}</h1>
        <p className="min-h-5 text-sm text-[var(--color-text-secondary)] tabular-nums">
          {!artists.isLoading && !artists.isError ? t("music.label.countArtists", { count: artists.total }) : ""}
        </p>
      </header>
      {artists.isLoading ? (
        <CardSkeletons round />
      ) : artists.isError ? (
        <ErrorState testId="artists-error" icon={MicVocal} cards="rows" title={t("music.error.couldNotLoadArtists")} error={artists.error} onRetry={artists.retry} retrying={artists.retrying} />
      ) : items.length === 0 && libraryEmpty ? (
        <MusicEmptyLibrary />
      ) : items.length === 0 ? (
        <MusicEmpty icon={MicVocal} title={t("music.empty.noArtistsYet")} description={t("music.description.noArtistsYet")} />
      ) : (
        <div className={CARD_GRID} data-testid="artist-grid">
          {items.map((a) => (
            <Link
              key={a.key}
              to={`/music/artists/${encodeURIComponent(a.key)}`}
              data-artist={a.key}
              className="group flex min-w-0 flex-col items-center gap-2 rounded-2xl text-center focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--color-primary)]"
            >
              <span className="block w-full overflow-hidden rounded-full transition-[filter] group-hover:brightness-105 [&>*]:!rounded-full">
                <ListCover fileIds={[a.cover_file_id]} size="card" kind="album" />
              </span>
              <span className="flex min-w-0 max-w-full flex-col gap-0.5">
                <span className="truncate text-sm font-semibold" dir="auto">{a.artist || t("music.label.unknownArtist")}</span>
                <span className="text-xs text-[var(--color-text-muted)] tabular-nums">
                  {t("music.label.songsAndAlbums", {
                    songs: t("music.label.countSongs", { count: a.song_count }),
                    albums: t("music.label.countAlbums", { count: a.album_count }),
                  })}
                </span>
              </span>
            </Link>
          ))}
        </div>
      )}
      <LoadMore hasMore={artists.hasMore} failed={artists.loadMoreFailed} loading={artists.loadingMore} onClick={artists.loadMore} testId="more-artists" />
    </div>
  );
}
