/**
 * Ported from apps/web/src/hooks/use-memories.ts - keep the two in step.
 * Album Memories, cached. Glue only: the calls live in @/lib/album-api.
 *
 * Keys: ['album-memories', ws, date] is the day's cards (a card's items sit
 * under it, ['album-memories', ws, date, 'items', key]); ['album-memory-prefs', ws]
 * is the settings page. Every write invalidates the cards and the settings of
 * the workspace, because a dismiss, a hidden photo or the switch changes both;
 * the items of a card are left alone (an open story keeps its own list).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  dismissMemory, getMemories, getMemoryItems, getMemoryPrefs, hideFromMemories, localDateParam,
  setMemoriesOff, undismissMemory, unhideFromMemories,
} from '@/lib/album-api';

export const MEMORIES_QUERY_ROOT = 'album-memories';
export const MEMORY_PREFS_QUERY_ROOT = 'album-memory-prefs';
export const memoriesQueryKey = (ws: string, date: string) => [MEMORIES_QUERY_ROOT, ws, date] as const;
export const memoryItemsQueryKey = (ws: string, date: string, key: string) => [MEMORIES_QUERY_ROOT, ws, date, 'items', key] as const;
export const memoryPrefsQueryKey = (ws: string) => [MEMORY_PREFS_QUERY_ROOT, ws] as const;

/** The day's cards, read for this device's calendar day. */
export function useMemories(ws: string | null, enabled = true) {
  const date = localDateParam();
  return useQuery({
    queryKey: memoriesQueryKey(ws ?? '', date),
    queryFn: () => getMemories(ws!, { date }),
    enabled: !!ws && enabled,
    // The cards change once a day: no refetch on every focus.
    staleTime: 10 * 60_000,
    retry: false,
  });
}

/**
 * One card's photos, in story order, for the day `date` (YYYY-MM-DD). The
 * story fixes `date` when it opens, so a story left open past midnight does
 * not re-read a card the new day no longer has (404).
 */
export function useMemoryItems(ws: string, key: string, date: string) {
  return useQuery({
    queryKey: memoryItemsQueryKey(ws, date, key),
    queryFn: () => getMemoryItems(ws, key, { date }),
    enabled: !!ws && !!key,
    // An open story keeps its list: a re-read on window focus could 404 for
    // a card a hide just pushed under its minimum.
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function useMemoryPrefs(ws: string | null, enabled = true) {
  return useQuery({
    queryKey: memoryPrefsQueryKey(ws ?? ''),
    queryFn: () => getMemoryPrefs(ws!),
    enabled: !!ws && enabled,
    retry: false,
  });
}

/** The Memories writes; each one invalidates the cards and the settings of the workspace. */
export function useMemoryWrites(ws: string) {
  const qc = useQueryClient();
  // The cards refresh; an open story's items do not. Re-reading them after a
  // hide can drop the card under its minimum (items 404) and flip the story
  // to its error; the story drops what was hidden itself.
  const onSettled = () => Promise.all([
    qc.invalidateQueries({ queryKey: [MEMORIES_QUERY_ROOT, ws], predicate: (q) => q.queryKey[3] !== 'items' }),
    qc.invalidateQueries({ queryKey: memoryPrefsQueryKey(ws) }),
  ]);
  return {
    dismiss: useMutation({ mutationFn: (key: string) => dismissMemory(ws, key), onSettled }),
    undismiss: useMutation({ mutationFn: (key: string) => undismissMemory(ws, key), onSettled }),
    hideFiles: useMutation({ mutationFn: (ids: string[]) => hideFromMemories(ws, ids), onSettled }),
    unhideFiles: useMutation({ mutationFn: (ids: string[]) => unhideFromMemories(ws, ids), onSettled }),
    setOff: useMutation({ mutationFn: (off: boolean) => setMemoriesOff(ws, off), onSettled }),
  };
}
