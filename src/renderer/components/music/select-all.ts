/**
 * "Select all" in the Add songs picker: ticks every song that matches the
 * current search and is not in the list yet, reading the pages the picker has
 * not loaded, and never more than still fit in the list (MUSIC_LIST_MAX_ITEMS).
 * Pure helpers; the picker owns the state. Mirrors apps/web/src/components/music/select-all.ts.
 */
import { MUSIC_LIST_MAX_ITEMS, type LibrarySong } from '@/lib/music-api';

export type SelectAllState = 'none' | 'some' | 'all';

export interface SelectAllModel {
  state: SelectAllState;
  /** How many songs of this search may be ticked in all (the list's free room less ticks from other searches). */
  room: number;
  /** How many songs of this search are ticked now. */
  ticked: number;
}

/**
 * `matchIds`: the songs of the current search known so far that are not in the
 * list, in result order. `complete`: no page of the search is left unread.
 * `selectedElsewhere`: ticked songs outside this search (they take room too).
 * "all" also when nothing more fits: every song that can still go in is ticked.
 */
export function selectAllModel(
  matchIds: readonly string[],
  complete: boolean,
  isSelected: (id: string) => boolean,
  selectedElsewhere: number,
  existingCount: number,
): SelectAllModel {
  const room = Math.max(0, MUSIC_LIST_MAX_ITEMS - existingCount - selectedElsewhere);
  const ticked = matchIds.reduce((n, id) => (isSelected(id) ? n + 1 : n), 0);
  const all = ticked > 0 && ((complete && ticked === matchIds.length) || ticked >= room);
  return { state: ticked === 0 ? 'none' : all ? 'all' : 'some', room, ticked };
}

export interface LibraryPageLike {
  items: unknown[];
  next_cursor: string | null;
}

/**
 * Reads the pages after `cursor` until more than `need` new addable songs are
 * known, or the last page is in. `fresh` says whether a song counts (not in the
 * list, not ticked, not seen before). `exhausted`: every page was read.
 * Stops after `maxPages` (the server caps the library at 10 000 rows, 20 pages of 500).
 */
export async function readRemainingSongs(
  cursor: string | null,
  fetchPage: (cursor: string) => Promise<LibraryPageLike>,
  fresh: (song: LibrarySong) => boolean,
  need: number,
  alreadyFresh: number,
  maxPages = 20,
): Promise<{ songs: LibrarySong[]; exhausted: boolean }> {
  const songs: LibrarySong[] = [];
  // The cursor is an offset over a live list, so a row can come back on the next page.
  const got = new Set<string>();
  let next = cursor;
  let count = alreadyFresh;
  for (let i = 0; next && count <= need && i < maxPages; i++) {
    const page = await fetchPage(next);
    for (const s of page.items as LibrarySong[]) {
      if (got.has(s.file_id) || !fresh(s)) continue;
      got.add(s.file_id);
      songs.push(s);
      count++;
    }
    next = page.next_cursor;
  }
  return { songs, exhausted: !next };
}
