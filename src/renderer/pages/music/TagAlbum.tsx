/**
 * Music > one album made from song tags (/music/albums/tags/:key). Not a list
 * the member made: nothing can be edited or shared here. The songs arrive in
 * disc and track order and play in that order. Ported from
 * apps/web/src/pages/music/tag-album.tsx.
 */
import { useMemo } from "react";
import { useParams } from "react-router-dom";
import { Disc3 } from "lucide-react";
import { ListCover } from "@/components/music/ListCover";
import { listDuration } from "@/components/music/format";
import { MusicEmpty, PAGE, RowSkeletons, Skeleton, SongGroup } from "@/components/music/ui";
import { ErrorState, isNotFoundError } from "@/components/ErrorState";
import { useT } from "@/lib/i18n";
import type { LibrarySong } from "@/lib/music-api";
import { useMusicLibraryAll } from "@/lib/use-music";
import { useWorkspace } from "@/lib/workspace-context";

export function TagAlbumPage() {
  const { key = "" } = useParams<{ key: string }>();
  const ws = useWorkspace().active?.id ?? "";
  // Keyed, so nothing carries over from one album or workspace to the next.
  return <TagAlbum key={`${ws}|${key}`} albumKey={key} />;
}

function TagAlbum({ albumKey }: { albumKey: string }) {
  const t = useT();
  // Every track, however long the album: read to the end so Play queues them all.
  const q = useMusicLibraryAll({ view: "songs", album: albumKey });
  const songs = useMemo(() => q.items as LibrarySong[], [q.items]);

  // Gone or not ours: say so, no retry. Anything else is a failed read that can be asked again.
  if (q.isError && !isNotFoundError(q.error)) {
    return <ErrorState testId="tag-album-error" icon={Disc3} cards="rows" title={t("music.error.couldNotLoadThisAlbum")} error={q.error} onRetry={q.retry} />;
  }
  if (q.isError || (q.done && songs.length === 0)) {
    return <MusicEmpty icon={Disc3} title={t("music.empty.albumNotFound")} description={t("music.description.tagAlbumNotFound")} />;
  }
  if (!q.done) {
    return (
      <div className={PAGE} aria-busy="true">
        <div className="flex gap-6"><Skeleton className="size-44 !rounded-2xl" /><Skeleton className="h-10 w-72" /></div>
        <RowSkeletons />
      </div>
    );
  }

  const first = songs[0];
  const artist = first.album_artist?.trim() || first.artist?.trim() || "";
  const year = songs.map((s) => s.year).find((y) => y) ?? null;
  const duration = songs.reduce((sum, s) => sum + (s.duration_ms ?? 0), 0);
  const line = [year, `${t("music.label.countSongs", { count: q.total })}, ${listDuration(duration, t)}`].filter(Boolean).join(" · ");

  return (
    <div className={PAGE} data-music-page="tag-album">
      <header className="flex items-end gap-6">
        <ListCover fileIds={[first.file_id]} size="hero" kind="album" />
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <span className="text-xs font-semibold uppercase tracking-widest text-[var(--color-text-muted)]">{t("music.label.album")}</span>
          <h1 className="truncate text-4xl font-bold tracking-tight" dir="auto">{first.album?.trim() || t("music.label.unknownAlbum")}</h1>
          {artist && <p className="truncate text-lg font-medium text-[var(--color-text-secondary)]" dir="auto">{artist}</p>}
          <p className="text-sm text-[var(--color-text-secondary)] tabular-nums">{line}</p>
        </div>
      </header>
      <SongGroup songs={songs} numbering="track" />
    </div>
  );
}
