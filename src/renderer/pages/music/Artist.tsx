/**
 * Music > one artist (from the song tags): the name and cover, Play /
 * Shuffle over all their songs in album order, their albums, and the songs.
 * Both library reads go to the end, so Play queues every song. Ported from
 * apps/web/src/pages/music/artist.tsx.
 */
import { useMemo } from "react";
import { useParams } from "react-router-dom";
import { MicVocal } from "lucide-react";
import { CARD_GRID, TagAlbumCard } from "@/components/music/ListCard";
import { ListCover } from "@/components/music/ListCover";
import { inAlbumOrder } from "@/components/music/queue-tracks";
import { MusicEmpty, PAGE, RowSkeletons, Skeleton, SongGroup } from "@/components/music/ui";
import { ErrorState, isNotFoundError } from "@/components/ErrorState";
import { useT } from "@/lib/i18n";
import type { LibrarySong, TagAlbum } from "@/lib/music-api";
import { useMusicLibraryAll } from "@/lib/use-music";
import { useWorkspace } from "@/lib/workspace-context";

export function ArtistPage() {
  const { key = "" } = useParams<{ key: string }>();
  const ws = useWorkspace().active?.id ?? "";
  return <Artist key={`${ws}|${key}`} artistKey={key} />;
}

function Artist({ artistKey }: { artistKey: string }) {
  const t = useT();
  const albums = useMusicLibraryAll({ view: "albums", artist: artistKey });
  const songs = useMusicLibraryAll({ view: "songs", artist: artistKey });
  const albumRows = albums.items as TagAlbum[];
  const ordered = useMemo(() => inAlbumOrder(songs.items as LibrarySong[]), [songs.items]);

  // Gone or not ours: say so, no retry. Anything else is a failed read that can be asked again.
  if (songs.isError && !isNotFoundError(songs.error)) {
    return <ErrorState testId="artist-error" icon={MicVocal} cards="rows" title={t("music.error.couldNotLoadThisArtist")} error={songs.error} onRetry={songs.retry} />;
  }
  if (songs.isError || (songs.done && ordered.length === 0)) {
    return <MusicEmpty icon={MicVocal} title={t("music.empty.artistNotFound")} description={t("music.description.artistNotFound")} />;
  }
  if (!songs.done) {
    return (
      <div className={PAGE} aria-busy="true">
        <div className="flex gap-6"><Skeleton className="size-44 !rounded-full" /><Skeleton className="h-10 w-72" /></div>
        <RowSkeletons />
      </div>
    );
  }

  const name = ordered[0]?.album_artist?.trim() || ordered[0]?.artist?.trim() || t("music.label.unknownArtist");
  // The server's artist cover: the first song whose tags carry artwork, else the first song.
  const coverId = (ordered.find((s) => s.has_artwork === 1) ?? ordered[0]).file_id;

  return (
    <div className={PAGE} data-music-page="artist">
      <header className="flex items-end gap-6">
        <span className="block overflow-hidden rounded-full [&>*]:!rounded-full">
          <ListCover fileIds={[coverId]} size="hero" kind="album" />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <span className="text-xs font-semibold uppercase tracking-widest text-[var(--color-text-muted)]">{t("music.label.artist")}</span>
          <h1 className="truncate text-4xl font-bold tracking-tight" dir="auto">{name}</h1>
          <p className="text-sm text-[var(--color-text-secondary)] tabular-nums">
            {t("music.label.songsAndAlbums", {
              songs: t("music.label.countSongs", { count: songs.total }),
              albums: t("music.label.countAlbums", { count: albums.total }),
            })}
          </p>
        </div>
      </header>

      {albumRows.length > 0 && (
        <section className="flex flex-col gap-4" aria-labelledby="artist-albums" data-section="artist-albums">
          <h2 id="artist-albums" className="text-lg font-semibold">{t("music.label.albums")}</h2>
          <div className={CARD_GRID}>{albumRows.map((a) => <TagAlbumCard key={a.key} album={a} />)}</div>
        </section>
      )}

      <SongGroup songs={ordered} numbering="index" />
    </div>
  );
}
