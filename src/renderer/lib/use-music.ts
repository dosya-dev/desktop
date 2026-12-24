/**
 * Music data, cached. Glue only: the calls live in @/lib/music-api.
 *
 * Keys all sit under ['music', ws]: the lists, one list, its items, the
 * library views and the Listen now home. Every mutation invalidates that
 * whole root, since a write can change a list, its counts, the library
 * shelves and the home page at once.
 */
import { useEffect, useMemo, useRef } from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { api, ApiError } from '@/lib/api-client';
import { useWorkspace } from '@/lib/workspace-context';
import {
  listMusic, createMusicList, getMusicList, updateMusicList, deleteMusicList, listItems, addItems, removeItems,
  reorderItems, getMembers, setMembers, ensureMusicHomeFolder, getLibrary, getMusicHome, recordPlay,
  type LibraryParams, type MusicCreateInput, type MusicKind, type MusicListPatch, type MusicMemberEntry,
} from '@/lib/music-api';

export const MUSIC_QUERY_ROOT = 'music';
export const musicQueryKey = (ws: string) => [MUSIC_QUERY_ROOT, ws] as const;

/** The library and Listen now are recomputed over every song on the server, so a
 *  read stays fresh for five minutes and window focus never re-reads it. Music
 *  writes still refresh them at once (they invalidate the whole root). */
export const MUSIC_STALE_MS = 5 * 60_000;

function useWs(): string {
  return useWorkspace().active?.id ?? '';
}

export function useMusicLists(kind?: MusicKind) {
  const ws = useWs();
  return useQuery({ queryKey: [MUSIC_QUERY_ROOT, ws, 'lists', kind ?? 'all'], queryFn: () => listMusic(ws, kind), enabled: !!ws });
}

export function useMusicList(id: string | null | undefined) {
  const ws = useWs();
  return useQuery({ queryKey: [MUSIC_QUERY_ROOT, ws, 'list', id ?? ''], queryFn: () => getMusicList(ws, id!), enabled: !!ws && !!id });
}

export function useMusicItems(id: string | null | undefined) {
  const ws = useWs();
  return useQuery({ queryKey: [MUSIC_QUERY_ROOT, ws, 'items', id ?? ''], queryFn: () => listItems(ws, id!), enabled: !!ws && !!id });
}

export const musicMembersQueryKey = (ws: string, id: string) => [MUSIC_QUERY_ROOT, ws, 'members', id] as const;

/** Who has access, for the share dialog: never fresh, so every opening asks again behind the list it has. */
export function useMusicMembers(id: string | null | undefined, enabled = true) {
  const ws = useWs();
  return useQuery({ queryKey: musicMembersQueryKey(ws, id ?? ''), queryFn: () => getMembers(ws, id!), enabled: !!ws && !!id && enabled, staleTime: 0 });
}

/**
 * Read that list again for a dialog that has to go on from it. Asked beside the
 * query on purpose: when another refresh takes the place of the query's own
 * read, that read ends with the list as it was.
 */
export function useRereadMusicMembers(id: string) {
  const ws = useWs();
  const qc = useQueryClient();
  return async () => {
    const key = musicMembersQueryKey(ws, id);
    const seen = qc.getQueryState(key)?.dataUpdateCount;
    const fresh = await getMembers(ws, id);
    // A save or a refetch that landed meanwhile is newer than this answer.
    if (qc.getQueryState(key)?.dataUpdateCount === seen) qc.setQueryData(key, fresh);
    return fresh;
  };
}

export function useMusicLibrary(params: LibraryParams = {}, enabled = true) {
  const ws = useWs();
  return useQuery({ queryKey: [MUSIC_QUERY_ROOT, ws, 'library', params], queryFn: () => getLibrary(ws, params), enabled: !!ws && enabled,
    staleTime: MUSIC_STALE_MS, refetchOnWindowFocus: false,
  });
}

/** The library API's largest page (library.ts accepts limit 1..500). */
export const LIBRARY_MAX_PAGE = 500;

type LibraryItem = { file_id?: string; key?: string };
const itemKey = (i: LibraryItem) => i.file_id ?? i.key ?? '';

function useLibraryPages(params: Omit<LibraryParams, 'cursor' | 'limit'>, pageSize: number, tag: string, enabled: boolean) {
  const ws = useWs();
  const query = useInfiniteQuery({
    queryKey: [MUSIC_QUERY_ROOT, ws, tag, params, pageSize],
    queryFn: ({ pageParam }) => getLibrary(ws, { ...params, cursor: pageParam, limit: pageSize }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    enabled: !!ws && enabled,
    staleTime: MUSIC_STALE_MS,
    refetchOnWindowFocus: false,
  });
  // The cursor is an offset over a live list, so a row can come back on the next page: keep the first copy.
  const items = useMemo(() => {
    const seen = new Map<string, unknown>();
    for (const p of query.data?.pages ?? []) for (const i of p.items as LibraryItem[]) if (!seen.has(itemKey(i))) seen.set(itemKey(i), i);
    return [...seen.values()];
  }, [query.data]);
  return { query, items, total: query.data?.pages[0]?.total ?? 0 };
}

/**
 * One library view read page by page: `items` so far, the server's `total`,
 * and `loadMore` for a "Load more" button (`hasMore` says whether one is due).
 */
export function useMusicLibraryPaged(params: Omit<LibraryParams, 'cursor' | 'limit'>, pageSize = 100) {
  const { query, items, total } = useLibraryPages(params, pageSize, 'library-paged', true);
  return {
    items, total,
    isLoading: query.isLoading,
    isError: query.isError && !query.data,
    error: query.error,
    /** Asks again after a failed first page. */
    retry: () => { void query.refetch(); },
    retrying: query.isFetching,
    hasMore: !!query.hasNextPage,
    loadingMore: query.isFetchingNextPage,
    loadMoreFailed: query.isFetchNextPageError && !query.isFetching,
    loadMore: () => { if (query.hasNextPage && !query.isFetchingNextPage) void query.fetchNextPage(); },
  };
}

/**
 * EVERY row of one library view (an artist's songs, a tag album), read in the
 * largest pages so Play queues the whole set. `done` once the last page is in;
 * a failed page stops the reading (no retry loop) and sets `isError`.
 */
export function useMusicLibraryAll(params: Omit<LibraryParams, 'cursor' | 'limit'>, enabled = true) {
  const { query, items, total } = useLibraryPages(params, LIBRARY_MAX_PAGE, 'library-all', enabled);
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = query;
  // The page count is a dependency too: a page that lands in the same render batch it was asked in
  // leaves every flag as it was, and the next page must still be asked for.
  const pages = query.data?.pages.length ?? 0;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && !isFetchNextPageError) void fetchNextPage();
  }, [pages, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage]);
  return {
    items, total,
    done: query.isSuccess && !hasNextPage,
    isError: query.isError && !query.isFetching,
    error: query.error,
    /** Reads again from the first page after a failure; the effect above carries on to the end. */
    retry: () => { void query.refetch(); },
  };
}

export function useMusicHome() {
  const ws = useWs();
  return useQuery({ queryKey: [MUSIC_QUERY_ROOT, ws, 'home'], queryFn: () => getMusicHome(ws), enabled: !!ws,
    staleTime: MUSIC_STALE_MS, refetchOnWindowFocus: false,
  });
}

/**
 * A mutation bound to the active workspace that refreshes every Music query on
 * success. `keep` runs first and puts what the answer says into the cache.
 */
function useMusicMutation<V, R>(fn: (ws: string, vars: V) => Promise<R>, keep?: (qc: QueryClient, ws: string, vars: V, answer: R) => void) {
  const qc = useQueryClient();
  const wsRef = useRef(useWs());
  wsRef.current = useWs();
  return useMutation({
    // The workspace is read once, when the write starts (onMutate), and that same
    // id is used for the request and the invalidation: a switch while the write is
    // in flight still refreshes the workspace that was written to.
    onMutate: () => ({ ws: wsRef.current }),
    mutationFn: (vars: V) => fn(wsRef.current, vars),
    onSuccess: (answer, vars, ctx) => {
      keep?.(qc, ctx.ws, vars, answer);
      void qc.invalidateQueries({ queryKey: musicQueryKey(ctx.ws) });
    },
  });
}

export const useCreateMusicList = () => useMusicMutation((ws, v: MusicCreateInput) => createMusicList(ws, v));
export const useUpdateMusicList = () => useMusicMutation((ws, v: { id: string; patch: MusicListPatch }) => updateMusicList(ws, v.id, v.patch));
export const useDeleteMusicList = () => useMusicMutation((ws, v: { id: string; keepFolder: boolean }) => deleteMusicList(ws, v.id, v.keepFolder));
export const useAddMusicItems = () => useMusicMutation((ws, v: { id: string; fileIds: string[] }) => addItems(ws, v.id, v.fileIds));
export const useRemoveMusicItems = () => useMusicMutation((ws, v: { id: string; fileIds: string[] }) => removeItems(ws, v.id, v.fileIds));
/**
 * Stores moves one after the other: two sent at once can arrive the wrong way round, and the older order
 * would stay. They wait here and not in react-query's `scope`, which starts a waiting write only in a
 * visible window, and in whichever workspace is open by then.
 */
let lastReorder: Promise<unknown> = Promise.resolve();
function reorderInTurn(ws: string, v: { id: string; fileIds: string[] }): Promise<void> {
  const mine = lastReorder.then(() => reorderItems(ws, v.id, v.fileIds));
  lastReorder = mine.catch(() => {});
  return mine;
}
export const useReorderMusicItems = () => useMusicMutation(reorderInTurn);
/** The stored list goes straight into the cache: a dialog opened next starts from it. */
export const useSetMusicMembers = () =>
  useMusicMutation(
    (ws, v: { id: string; members: MusicMemberEntry[]; base?: MusicMemberEntry[] }) => setMembers(ws, v.id, v.members, v.base),
    (qc, ws, v, members) => { if (members) qc.setQueryData(musicMembersQueryKey(ws, v.id), members); },
  );
export const useEnsureMusicHomeFolder = () => useMusicMutation((ws, v: { id: string }) => ensureMusicHomeFolder(ws, v.id));

/** Fire-and-forget play history: does not refresh queries (Listen now reloads when opened). */
export function useRecordPlay() {
  const ws = useWs();
  // Nobody pressed anything: a play offline may be written down once the connection is back.
  return useMutation({ networkMode: 'online', mutationFn: (v: { fileId: string; listId?: string | null }) => recordPlay(ws, v.fileId, v.listId) });
}

/** One workspace member, as GET /api/team lists them (the Share dialog and "Added by"). */
export interface RosterMember {
  user_id: string;
  name: string;
  email: string;
  is_you?: boolean;
}

/** PUT members takes at most this many entries. */
export const MAX_MUSIC_MEMBERS = 100;

/** A role that may not list the members: asking again cannot help. */
const isRefused = (err: unknown) => err instanceof ApiError && (err.status === 403 || err.status === 404);

/**
 * The workspace's members, or `unavailable` when this role may not list them.
 * Kept outside the Music root so a Music write does not re-read the roster.
 *
 * `reread` is for a dialog that saves a member list: it asks again at every
 * opening, and `loaded` waits for that answer. Names read earlier do not know
 * somebody who has joined since, and a save must not drop them for it. If only
 * that second read fails, the names it has are still good to pick from.
 */
export function useMusicRoster(enabled = true, reread = false) {
  const ws = useWs();
  const q = useQuery({
    queryKey: ['music-roster', ws],
    queryFn: async () => (await api.get<{ ok: boolean; members?: RosterMember[] }>(`/api/team?workspace_id=${encodeURIComponent(ws)}`)).members ?? [],
    enabled: !!ws && enabled,
    retry: false,
    staleTime: reread ? 0 : 60_000,
  });
  return {
    members: q.data ?? [], unavailable: q.isError && (!q.data || isRefused(q.error)),
    loaded: q.isSuccess && (!reread || q.fetchStatus === 'idle'),
    error: q.error, retry: () => { void q.refetch(); }, retrying: q.isFetching,
  };
}
