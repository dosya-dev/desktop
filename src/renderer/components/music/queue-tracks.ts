// Turning what the Music pages hold (list items, library songs) into queue tracks and song-table rows.
// Ported from apps/web/src/components/music/queue-tracks.ts - keep in sync with the web copy.
import type { LibrarySong, MusicItem } from '@/lib/music-api';
import type { QueueTrack } from '@/stores/music-player';

/** A song's name without its extension. */
export const bareName = (name: string) => name.replace(/\.[^.]+$/, '');

export function itemToTrack(item: MusicItem, listId: string | null): QueueTrack {
  return {
    fileId: item.file_id,
    name: item.name,
    title: item.meta?.title?.trim() || bareName(item.name),
    artist: item.meta?.artist ?? null,
    durationMs: item.meta?.duration_ms ?? null,
    listId,
    sizeBytes: item.size_bytes,
  };
}

export const songTitleOf = (s: LibrarySong) => s.title?.trim() || bareName(s.name);

export function songToTrack(s: LibrarySong): QueueTrack {
  return {
    fileId: s.file_id,
    name: s.name,
    title: songTitleOf(s),
    artist: s.artist ?? null,
    durationMs: s.duration_ms ?? null,
    listId: null,
    sizeBytes: s.size_bytes,
  };
}

/** A library song as a song-table row (no one "added" it to a list, so added_by is empty). */
export function songToItem(s: LibrarySong, position: number): MusicItem {
  return {
    file_id: s.file_id,
    position,
    added_by: '',
    added_at: s.created_at,
    name: s.name,
    size_bytes: s.size_bytes,
    extension: s.extension,
    meta: {
      title: s.title, artist: s.artist, album: s.album, album_artist: s.album_artist, track_no: s.track_no, disc_no: s.disc_no,
      year: s.year, genre: s.genre, duration_ms: s.duration_ms, status: s.status,
    },
  };
}

const n = (v: number | null | undefined, d: number) => (typeof v === 'number' ? v : d);

/** An artist's songs in album order: albums by year (undated last) then name, each album by disc and track, then title. */
export function inAlbumOrder(songs: LibrarySong[]): LibrarySong[] {
  const cmp = (a: string | null | undefined, b: string | null | undefined) => (a ?? '').localeCompare(b ?? '');
  return songs.slice().sort((a, b) =>
    n(a.year, 1e9) - n(b.year, 1e9) || cmp(a.album, b.album) || n(a.disc_no, 1) - n(b.disc_no, 1)
    || n(a.track_no, 1e9) - n(b.track_no, 1e9) || cmp(songTitleOf(a), songTitleOf(b)));
}
