// Ported from apps/web/src/hooks/use-library.ts - keep in sync with the web copy.
import { useCallback, useMemo } from "react";
import { useInfiniteQuery, useQueryClient, type InfiniteData, type QueryClient } from "@tanstack/react-query";
import { api, ApiError } from "@/lib/api-client";
import { t } from "@/lib/i18n";
import { useResourceBudget } from "@/lib/resource-budget";
import {
  mergeLibraryPages, libraryHeadMeta, libraryQueryKey, libraryRequestPath, LIBRARY_QUERY_ROOT, LIBRARY_PAGE_SIZE, cursorDepth,
  type Library, type LibraryHeadMeta, type LibraryPage, type LibraryView,
} from "@/lib/library-request";

export interface LibraryResult extends Library {
  isLoading: boolean;
  isPlaceholder: boolean;
  isLoadingMore: boolean;
  error: string | null;
  loadMore: () => void;
  /** True when the page cap dropped pages from the front of the feed. */
  hasPrevious: boolean;
  isLoadingPrevious: boolean;
  loadPrevious: () => void;
  refresh: () => void;
  /** The feed's query key as JSON ("" with no view): what LibraryGrid takes as `viewKey`. */
  viewKey: string;
}

/**
 * A page's position in the feed. `GET /api/library` pages forward only (its
 * cursor is the keyset of a page's last row), so to walk back to a page the
 * cap dropped, each param remembers the one before it. The chain is shared
 * references to small objects, one per page ever loaded.
 */
export interface LibraryCursor {
  cursor: string | null;
  prev: LibraryCursor | null;
}

const HEAD: LibraryCursor = { cursor: null, prev: null };

// The head page's totals, by query key, for when the cap has dropped the
// head from the window (see mergeLibraryPages). Every sort and search the
// user tries adds a key, so it is a small LRU, and it is per-account state:
// clearLibraryHeadMeta runs at logout.
const HEAD_META_MAX = 50;
const headMetaByKey = new Map<string, LibraryHeadMeta>();

function rememberHeadMeta(key: string, meta: LibraryHeadMeta): void {
  headMetaByKey.delete(key);
  headMetaByKey.set(key, meta);
  while (headMetaByKey.size > HEAD_META_MAX) headMetaByKey.delete(headMetaByKey.keys().next().value as string);
}

/** Forget every remembered head (logout). */
export function clearLibraryHeadMeta(): void {
  headMetaByKey.clear();
}

/** For tests: how many heads are remembered. */
export function libraryHeadMetaSize(): number {
  return headMetaByKey.size;
}

/** For tests and the sync refresh: the remembered head for a query key. */
export function libraryHeadMetaFor(key: readonly unknown[]): LibraryHeadMeta | undefined {
  return headMetaByKey.get(JSON.stringify(key));
}

/** Remember a head for a query key (exported for tests). */
export function rememberLibraryHeadMeta(key: readonly unknown[], meta: LibraryHeadMeta): void {
  rememberHeadMeta(JSON.stringify(key), meta);
}

async function fetchLibraryPage(path: string): Promise<LibraryPage> {
  const data = await api.get<LibraryPage>(path);
  if (!data.ok) throw new Error(t("files.error.yourLibraryCouldNotBeLoaded"));
  return data;
}

export function useLibrary(view: LibraryView | null): LibraryResult {
  const queryClient = useQueryClient();

  const { maxListPages } = useResourceBudget();

  // Capped at the budget's maxListPages. Past the cap, loading the next page
  // drops the oldest one, so a 10k-photo scroll keeps a bounded window in
  // memory and an invalidation refetches at most that many pages, not every
  // page ever loaded. The dropped head is not lost: each page param carries
  // the one before it (LibraryCursor), so scrolling back up walks the feed
  // backwards with getPreviousPageParam.
  const query = useInfiniteQuery({
    queryKey: view ? libraryQueryKey(view) : [LIBRARY_QUERY_ROOT, "none"],
    queryFn: ({ pageParam }) => fetchLibraryPage(libraryRequestPath(view!, pageParam.cursor)),
    initialPageParam: HEAD,
    getNextPageParam: (last, _all, lastParam): LibraryCursor | undefined =>
      last.next_cursor ? { cursor: last.next_cursor, prev: lastParam } : undefined,
    getPreviousPageParam: (_first, _all, firstParam): LibraryCursor | undefined => firstParam.prev ?? undefined,
    maxPages: maxListPages,
    enabled: !!view,
    // Previous pages are kept only WITHIN one kind. A sort or search hop
    // inside Videos still renders the old cards while the new ones load, but a
    // Videos -> Documents hop must not: the view is already rendering as
    // documents, so the previous kind's rows would come back as document rows
    // under a "Documents" title with the videos' total, and `isLoading` would
    // be false for the whole placeholder round-trip, so nothing would even
    // draw a skeleton. The key is [root, workspaceId, kind, sort, q], so
    // index 2 is the kind. Never across workspaces either (index 1): the old
    // workspace's rows would show, and be actionable, under the new one.
    placeholderData: (previousData, previousQuery) =>
      (view &&
      (previousQuery?.queryKey[1] as string | undefined) === view.workspaceId &&
      (previousQuery?.queryKey[2] as string | undefined) === view.kind
        ? previousData
        : undefined),
    staleTime: 60_000,
  });

  // Keyed on the pages themselves, not on `query.data`: the wrapper object is
  // replaced on changes that leave the pages alone (a `pageParams` update, a
  // placeholder swap), and each of those used to redo the whole merge.
  const pages = query.data?.pages;
  const firstParam = query.data?.pageParams[0] as LibraryCursor | undefined;
  const metaKey = view ? JSON.stringify(libraryQueryKey(view)) : "";
  const library = useMemo(() => {
    const list = pages ?? [];
    const meta = libraryHeadMeta(list);
    if (meta && metaKey) rememberHeadMeta(metaKey, meta);
    // Every page before the window was full (it had a next cursor), so the
    // dropped ones held exactly LIBRARY_PAGE_SIZE items each.
    const skipped = cursorDepth(firstParam) * LIBRARY_PAGE_SIZE;
    return mergeLibraryPages(list, headMetaByKey.get(metaKey) ?? null, skipped, view?.sort === "taken_asc" ? "asc" : "desc");
  }, [pages, metaKey, firstParam, view?.sort]);

  const { hasNextPage, isFetchingNextPage, fetchNextPage, hasPreviousPage, isFetchingPreviousPage, fetchPreviousPage } = query;
  const loadMore = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage && !isFetchingPreviousPage) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, isFetchingPreviousPage, fetchNextPage]);
  const loadPrevious = useCallback(() => {
    if (hasPreviousPage && !isFetchingPreviousPage && !isFetchingNextPage) void fetchPreviousPage();
  }, [hasPreviousPage, isFetchingPreviousPage, isFetchingNextPage, fetchPreviousPage]);

  const workspaceId = view?.workspaceId;
  const refresh = useCallback(() => {
    // Workspace-scoped: any file mutation (delete, move, rename, favourite)
    // can change the library, whatever sort or search is on screen.
    queryClient.invalidateQueries({ queryKey: [LIBRARY_QUERY_ROOT, workspaceId] });
  }, [queryClient, workspaceId]);

  return {
    ...library,
    isLoading: query.isLoading,
    isPlaceholder: query.isPlaceholderData,
    isLoadingMore: query.isFetchingNextPage,
    error: query.isError ? (query.error instanceof ApiError ? query.error.message : t("files.error.yourLibraryCouldNotBeLoaded")) : null,
    loadMore,
    hasPrevious: !!hasPreviousPage,
    isLoadingPrevious: isFetchingPreviousPage,
    loadPrevious,
    refresh,
    viewKey: metaKey,
  };
}

function sameMeta(a: LibraryHeadMeta | undefined, b: LibraryPage): boolean {
  if (!a) return false;
  return a.total === b.total && JSON.stringify(a.counts ?? {}) === JSON.stringify(b.counts ?? {});
}

/** A page's rows as the grid shows them: which files, at which version, under which name. */
function samePage(a: LibraryPage | undefined, b: LibraryPage): boolean {
  if (!a) return false;
  const ids = (p: LibraryPage) => p.months.flatMap((m) => m.files.map((f) => `${f.id}:${f.current_version}:${f.name}`)).join("|");
  return a.next_cursor === b.next_cursor && ids(a) === ids(b);
}

function sameHead(a: LibraryPage | undefined, b: LibraryPage): boolean {
  if (!a) return false;
  return a.total === b.total && JSON.stringify(a.counts ?? {}) === JSON.stringify(b.counts ?? {}) && samePage(a, b);
}

// The rows each library grid has mounted, by query key (JSON): the first and
// last file id. The sync check below looks at the pages holding them rather
// than at the whole window. Set by LibraryGrid, dropped when it unmounts.
const visibleByKey = new Map<string, { first: string; last: string }>();

/** LibraryGrid: these are the first and last files it has mounted (null when it unmounts). */
export function noteLibraryVisibleFiles(viewKey: string, range: { first: string; last: string } | null): void {
  if (range) visibleByKey.set(viewKey, range);
  else visibleByKey.delete(viewKey);
}

/** The window pages to check besides the head: those holding mounted rows, at most two. */
function pagesToCheck(key: string, pages: LibraryPage[], headIndex: number): number[] {
  const holding = (id: string) => pages.findIndex((p) => p.months.some((m) => m.files.some((f) => f.id === id)));
  const seen = visibleByKey.get(key);
  const picked: number[] = [];
  if (seen) {
    for (const id of [seen.first, seen.last]) {
      const i = holding(id);
      if (i >= 0 && i !== headIndex && !picked.includes(i)) picked.push(i);
    }
    if (picked.length > 0 || holding(seen.first) === headIndex) return picked;
  }
  // Nothing mounted that we know of: the front of the window, where a list
  // opens.
  for (let i = 0; i < pages.length && picked.length < 2; i++) if (i !== headIndex) picked.push(i);
  return picked;
}

const isHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

// One check in flight per library key; a settle during it asks for one more
// round when it ends instead of starting a second check beside it.
const inFlight = new Map<string, { again: boolean; done: Promise<void> }>();

// While the window is hidden a settle only marks lists stale; the check runs
// once, when it is shown again.
let checkOnShow: QueryClient | null = null;
let showListener: (() => void) | null = null;

function deferUntilVisible(queryClient: QueryClient): void {
  checkOnShow = queryClient;
  if (showListener || typeof document === "undefined") return;
  showListener = () => {
    if (isHidden()) return;
    document.removeEventListener("visibilitychange", showListener!);
    showListener = null;
    const qc = checkOnShow;
    checkOnShow = null;
    if (qc) void refreshLibraryAfterSync(qc);
  };
  document.addEventListener("visibilitychange", showListener);
}

/** For tests: forget in-flight checks, mounted rows and a pending check-on-show. */
export function resetLibrarySyncCheck(): void {
  inFlight.clear();
  visibleByKey.clear();
  if (showListener && typeof document !== "undefined") document.removeEventListener("visibilitychange", showListener);
  showListener = null;
  checkOnShow = null;
}

/**
 * Refresh the library caches after the sync engine settles, which happens
 * many times an hour, usually without touching the library at all.
 *
 * An invalidation of an infinite query refetches every loaded page and
 * re-renders the grid. Instead: an inactive list is only marked stale (it
 * reloads when next shown), and a list on screen is CHECKED first: the head
 * page (for the totals and month counts) and the pages holding the rows the
 * grid has mounted, compared by ids, versions and names. If nothing differs,
 * nothing the user can see moved, so the list is just marked stale for its
 * next visit; otherwise it gets a normal (page-capped) refetch. A change on a
 * page nobody is looking at is picked up by that stale mark.
 *
 * The settle event says only which pairs stopped syncing, not which files
 * changed, so the visible pages have to be looked at: a new version or a
 * rename on page 2 leaves the head and the totals as they were (2026-11-28).
 * A check costs at most 3 GETs, none while the window is hidden, and
 * overlapping settles share one check per list.
 */
export async function refreshLibraryAfterSync(queryClient: QueryClient): Promise<void> {
  const queries = queryClient.getQueryCache().findAll({ queryKey: [LIBRARY_QUERY_ROOT] });
  if (isHidden()) {
    for (const q of queries) void queryClient.invalidateQueries({ queryKey: q.queryKey, exact: true, refetchType: "none" });
    if (queries.length > 0) deferUntilVisible(queryClient);
    return;
  }
  await Promise.all(queries.map((q) => checkCoalesced(queryClient, q.queryKey)));
}

function checkCoalesced(queryClient: QueryClient, key: readonly unknown[]): Promise<void> {
  const id = JSON.stringify(key);
  const running = inFlight.get(id);
  if (running) {
    running.again = true;
    return running.done;
  }
  const entry = { again: false, done: Promise.resolve() };
  entry.done = (async () => {
    try {
      do {
        entry.again = false;
        await checkOne(queryClient, key, id);
      } while (entry.again);
    } finally {
      inFlight.delete(id);
    }
  })();
  inFlight.set(id, entry);
  return entry.done;
}

async function checkOne(queryClient: QueryClient, key: readonly unknown[], id: string): Promise<void> {
  const q = queryClient.getQueryCache().find({ queryKey: key, exact: true });
  if (!q) return;
  if (q.getObserversCount() === 0) {
    void queryClient.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
    return;
  }
  const data = q.state.data as InfiniteData<LibraryPage, LibraryCursor> | undefined;
  const [, workspaceId, kind, sort, qText, extra] = key;
  if (!data || typeof workspaceId !== "string" || typeof kind !== "string") {
    void queryClient.invalidateQueries({ queryKey: key, exact: true });
    return;
  }
  const headIndex = data.pageParams.findIndex((p) => p?.cursor == null);
  try {
    // The Album options ride in the key's trailing object (libraryQueryKey).
    const opts = (extra && typeof extra === "object" ? extra : {}) as { archived?: string | null; filter?: string | null; albumId?: string | null };
    const view = {
      workspaceId, kind, sort, q: typeof qText === "string" ? qText : "",
      ...(opts.archived ? { archived: opts.archived } : {}),
      ...(opts.filter ? { filter: opts.filter } : {}),
      ...(opts.albumId ? { albumId: opts.albumId } : {}),
    } as LibraryView;
    const fresh = await fetchLibraryPage(libraryRequestPath(view, null));
    // Once the cap has dropped the head page, there is no head to compare
    // the fresh one with. The remembered head meta stands in for its
    // totals: the same total and month counts mean nothing was added or
    // removed in front of the window.
    let unchanged = headIndex >= 0 ? sameHead(data.pages[headIndex], fresh) : sameMeta(libraryHeadMetaFor(key), fresh);
    for (const i of unchanged ? pagesToCheck(id, data.pages, headIndex) : []) {
      const cursor = data.pageParams[i]?.cursor;
      if (cursor == null) { unchanged = false; break; }
      unchanged = samePage(data.pages[i], await fetchLibraryPage(libraryRequestPath(view, cursor)));
      if (!unchanged) break;
    }
    void queryClient.invalidateQueries(unchanged ? { queryKey: key, exact: true, refetchType: "none" } : { queryKey: key, exact: true });
  } catch {
    void queryClient.invalidateQueries({ queryKey: key, exact: true });
  }
}
