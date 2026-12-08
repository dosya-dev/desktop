// Ported from apps/web/src/components/library/library-view.tsx - keep in sync with the web copy.
// Restyled to the desktop's --color-* tokens; the native checkbox matches FileBrowserPage's cards.
//
// Serves photos, videos and documents - one component, kind and layout picked
// at the call site. Presentational: selection, favourites, the viewer, the
// context menu and every mutation belong to FileBrowserPage, so the bulk bar
// and modals the folder listing already has keep working unchanged in library
// mode.
//
// Two layouts, every kind: `grid` draws the kind's tile (square photos, 16:9
// video cards, square document plates), `list` draws one row per item from the
// shared column definitions, under a single table header. The columns come from
// the caller (`libraryColumnsFor(kind)`) so the library table and the folder
// listing's table never drift apart.
//
// The grid is VIRTUALIZED: only the rows the viewport can see are mounted.
// Flattening months into rows and the sticky-header bookkeeping both live in
// `@/lib/library-window`, so they are tested without a renderer - see that
// file's header for why (audit finding DSK-004).
import {
  memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type MouseEvent as ReactMouseEvent, type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useVirtualizer, defaultRangeExtractor } from "@tanstack/react-virtual";
import { Image as ImageIcon, Lock, Search, Star, Upload, AlertCircle, RefreshCw, Loader2, Play, FileText } from "lucide-react";
import {
  tileColumns, buildLibraryRows, rowOffsets, rowIndexAtOffset, stickyHeaderIndex, rowIndexOfFile,
  type LibraryRow,
} from "@/lib/library-window";
import { FilePreviewImage } from "@/components/files/FilePreviewImage";
import { gridThumbSize } from "@/lib/thumb-size";
import type { ThumbSize } from "@/lib/file-url";
import { useResourceBudget } from "@/lib/resource-budget";
import { useFocusedRowKey, withFocusedIndex } from "@/lib/use-windowed-rows";
import { noteLibraryVisibleFiles } from "@/lib/use-library";
import { trackScrollbarDrag } from "@/lib/scrollbar-drag";
import {
  directionOf, directionOfKey, directionOfWheel, initialGate, mayAutoLoadNow, noteAutoLoad, noteUserInput,
  type AutoloadGate, type ScrollDirection,
} from "@/lib/autoload-direction";
import { VideoPoster } from "@/components/files/VideoPoster";
import { FileIcon } from "@/components/files/FileIcon";
import { extOf, colorFor, humanSize } from "@/lib/file-type";
import { NAME_COL_MIN, type ColumnDef } from "@/lib/file-columns";
import { formatItemDate, LIBRARY_PAGE_SIZE, KIND_COPY, plural, type MonthGroup, type LibraryItem, type LibraryKind, type LibraryLayout } from "@/lib/library-request";
import { useT } from "@/lib/i18n";
import { Part, useAutoDir } from "@/lib/bidi-ui";

export type TileSize = "small" | "large";

export interface LibraryGridProps {
  kind: LibraryKind;
  months: MonthGroup[];
  total: number;
  loaded: number;
  hasMore: boolean;
  isLoading: boolean;
  isLoadingMore: boolean;
  error: string | null;
  search: string;
  selected: Set<string>;
  favourites: Set<string>;
  unlockedFiles: Map<string, string>;
  /** Thumbnails made on this device may be uploaded for other devices. */
  uploadThumbs?: boolean;
  activeId: string | null;
  tileSize: TileSize;
  /** Tiles or a table. */
  layout: LibraryLayout;
  /** The active table columns for the list layout, name first, `taken` included - from `libraryColumnsFor(kind)`. */
  columns: ColumnDef[];
  onLoadMore: () => void;
  /** The page cap dropped pages from the front; scrolling to the top loads them back. */
  hasPrevious?: boolean;
  isLoadingPrevious?: boolean;
  onLoadPrevious?: () => void;
  onRetry: () => void;
  onUploadClick: () => void;
  onOpen: (file: LibraryItem) => void;
  onToggleSelect: (id: string) => void;
  onSelectMany: (ids: string[]) => void;
  onFavourite: (id: string) => void;
  onContextMenu: (e: ReactMouseEvent, file: LibraryItem) => void;
  /** False hides the checkboxes and Select all and ignores select gestures (an album viewer). Default true. */
  selectable?: boolean;
  /**
   * The feed this grid shows (the library query key, as JSON). A new key
   * resets the auto-load gate, and the sync check uses it to find the rows
   * mounted here.
   */
  viewKey?: string;
}

const GRID = {
  photos: { small: "grid gap-1.5 grid-cols-[repeat(auto-fill,minmax(148px,1fr))]", large: "grid gap-1.5 grid-cols-[repeat(auto-fill,minmax(228px,1fr))]" },
  videos: { small: "grid gap-2 grid-cols-[repeat(auto-fill,minmax(220px,1fr))]", large: "grid gap-2 grid-cols-[repeat(auto-fill,minmax(320px,1fr))]" },
  documents: { small: "grid gap-1.5 grid-cols-[repeat(auto-fill,minmax(148px,1fr))]", large: "grid gap-1.5 grid-cols-[repeat(auto-fill,minmax(228px,1fr))]" },
} as const;

/**
 * The same numbers GRID's class strings encode, as values the row model can do
 * arithmetic with: `minmax(<min>px,1fr)` and the `gap-*` step in px. They have
 * to agree - `tileColumns` reproduces what `auto-fill` would have chosen, and a
 * virtualized row then pins exactly that many columns, so a row can never wrap.
 */
const TILE = {
  photos: { small: { min: 148, gap: 6 }, large: { min: 228, gap: 6 } },
  videos: { small: { min: 220, gap: 8 }, large: { min: 320, gap: 8 } },
  documents: { small: { min: 148, gap: 6 }, large: { min: 228, gap: 6 } },
} as const;

/** `aspect-square` / `aspect-video`, as the ratio that turns a tile's width into its height. */
const ASPECT = { photos: 1, videos: 9 / 16, documents: 1 } as const;

/**
 * The month header's own box: pt-4 (16) + the heading's `leading-5` line box
 * (20) + pb-2.5 (10), plus 2px of slack for the baseline-aligned captions
 * beside it. The heading is pinned to an explicit line height for this reason -
 * the row model's offsets are exact arithmetic, so a header whose height
 * depended on the inherited line-height would bleed into the tiles below it.
 */
const HEADER_H = 48;
/** A table row: py-2 (8+8) around the 28px thumbnail slot, plus the gap-0.5 (2) under it. */
const LIST_ROW_H = 44;
const LIST_GAP = 2;

// Rows kept mounted above and below the viewport come from the resource
// budget (virtualOverscanRows): 3 on an ordinary machine, fewer on a small one
// or under memory pressure. Each photo row is several decoded thumbnails.

/** How far below the viewport the end of the feed starts loading the next page. */
const AUTOLOAD_MARGIN_PX = 800;

/** Every kind stacks the same way in the table layout. */
const LIST = "flex flex-col gap-0.5";

/** The kind's mark - the empty state's icon here, and the files page's stand-in for the breadcrumb. */
export const KIND_ICON = { photos: ImageIcon, videos: Play, documents: FileText } as const;

// The placeholder has to match the shape it stands in for, or the grid jumps
// when the real items land: square tiles for photos and documents, 16:9 cards
// for videos, and a uniform row for every kind in the table layout.
const SKELETON = { photos: "aspect-square rounded-lg", videos: "aspect-video rounded-lg", documents: "aspect-square rounded-lg" } as const;
const LIST_SKELETON = "h-10 rounded-lg";

const btn = "inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs hover:bg-[var(--color-bg-secondary)] disabled:opacity-50";

/** The caller's scroller - the nearest ancestor that actually scrolls. */
function scrollParentOf(el: HTMLElement): HTMLElement {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const { overflowY } = getComputedStyle(p);
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") return p;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.body;
}

export function LibraryGrid(props: LibraryGridProps) {
  const {
    kind, months, total, loaded, hasMore, isLoading, isLoadingMore, error, search,
    selected, favourites, unlockedFiles, uploadThumbs = false, activeId, tileSize, layout, columns,
    onLoadMore, onRetry, onUploadClick, onOpen, onToggleSelect, onSelectMany, onFavourite, onContextMenu,
    hasPrevious = false, isLoadingPrevious = false, onLoadPrevious, viewKey, selectable = true,
  } = props;
  const t = useT();
  const { virtualOverscanRows } = useResourceBudget();
  const copy = KIND_COPY[kind];
  const list = layout === "list";
  const bodyClass = list ? LIST : GRID[kind][tileSize];
  const skeletonClass = `animate-pulse bg-[var(--color-bg-tertiary)] ${list ? LIST_SKELETON : SKELETON[kind]}`;
  const EmptyIcon = KIND_ICON[kind];
  const anySelected = selected.size > 0;
  const remaining = Math.max(0, total - loaded);
  const pct = total > 0 ? Math.max(2, Math.round((loaded / total) * 100)) : 100;

  // ── The virtualized row model ──────────────────────────────
  //
  // The scroller belongs to the caller (FileBrowserPage wraps the grid in
  // `flex-1 overflow-auto`), and it is also what the month headers stick to, so
  // find it instead of introducing a second one: a nested scroller would give
  // the headers the wrong scrollport and leave the page's own scrollbar dead.
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!root) return;
    setScroller(scrollParentOf(root));
    setWidth(root.clientWidth);
    // The tile width - and with it the row height and the column count -
    // follows the window, the sidebar and the details panel. None of those
    // fire a window resize, so observe the element itself.
    const ro = new ResizeObserver((entries) => setWidth(entries[0].contentRect.width));
    ro.observe(root);
    return () => ro.disconnect();
  }, [root]);

  const spec = TILE[kind][tileSize];
  const cols = list ? 1 : tileColumns(width, spec.min, spec.gap);
  const gap = list ? LIST_GAP : spec.gap;
  // Exact rather than estimated: the row pins `cols` equal columns, so a tile
  // is the row's width divided by them, times the kind's aspect ratio. Before
  // the first measurement a tile is at its minimum - the narrowest it can be,
  // so the total height is never over-reported.
  const itemH = list
    ? LIST_ROW_H
    : Math.max(1, Math.round((width > 0 ? (width - gap * (cols - 1)) / cols : spec.min) * ASPECT[kind]));

  const skeletonCount = isLoadingMore ? (Math.min(LIBRARY_PAGE_SIZE, remaining) || 6) : 0;
  const rows = useMemo(() => buildLibraryRows(months, cols, skeletonCount), [months, cols, skeletonCount]);
  const offsets = useMemo(() => rowOffsets(rows, { headerH: HEADER_H, itemH, gap }), [rows, itemH, gap]);

  // In the table layout the shared column header sits above the rows, so the
  // model's offsets start that far down the scroller. It only changes when the
  // header itself appears or changes shape, which is why this is not measured
  // on every render - a forced layout per scroll frame is the cost this whole
  // change exists to remove.
  //
  // KNOWN LIMITATION, not a fixed one. These deps catch the things this
  // component can see change. They do NOT catch something ELSE inside the
  // same scroller changing height above the rows box - a bulk-selection bar
  // appearing, a header wrapping onto two lines at narrow width. When that
  // happens `scrollMargin` is stale by that delta, which offsets both
  // `vi.start - scrollMargin` below and the virtualizer's own range
  // calculation, so the grid sits that far off and the sticky header index
  // shifts with it.
  //
  // It is not fixed here because the element whose height changed belongs to
  // `FileBrowserPage`, not to this component, and a ResizeObserver cannot see
  // a POSITION change - only a size one - so there is nothing local to
  // observe. The fix is for the owner of that layout to pass a signal down
  // (or to hoist the measurement), and that is a change to the page, not to
  // the grid.
  const rowsBox = useRef<HTMLDivElement | null>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  useLayoutEffect(() => {
    const el = rowsBox.current;
    if (!el || !scroller) return;
    const top = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    setScrollMargin((prev) => (Math.abs(prev - top) > 0.5 ? top : prev));
  }, [scroller, root, list, columns.length, hasPrevious]);

  // The row holding keyboard focus stays mounted too, or scrolling it out of
  // view would unmount the focused tile and drop focus to <body>. Tracked by
  // row key, so a load that shifts the rows keeps the same row.
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const [rowsEl, setRowsEl] = useState<HTMLDivElement | null>(null);
  const setRowsBox = useCallback((el: HTMLDivElement | null) => { rowsBox.current = el; setRowsEl(el); }, []);
  const focusKey = useFocusedRowKey(rowsEl, (el) => rowsRef.current[Number(el.getAttribute("data-index"))]?.key ?? null);
  const focusIndex = useMemo(() => (focusKey === null ? -1 : rows.findIndex((r) => r.key === focusKey)), [rows, focusKey]);

  const rangeExtractor = useCallback(
    (range: { startIndex: number; endIndex: number; overscan: number; count: number }) => {
      const indexes = withFocusedIndex(defaultRangeExtractor(range), focusIndex, range.count);
      // The pinned month header must stay mounted even when its own row has
      // scrolled far above the viewport - it IS the sticky separator.
      const sticky = stickyHeaderIndex(rows, range.startIndex);
      if (sticky < 0 || indexes.includes(sticky)) return indexes;
      return [...indexes, sticky].sort((a, b) => a - b);
    },
    [rows, focusIndex],
  );

  // DO NOT wrap `getItemKey` in a useCallback, however much it looks like it
  // wants one. virtual-core memoizes its measurements on a dep list that
  // includes `getItemKey` but NOT `estimateSize`, so the fresh identity on
  // every render is the only thing currently forcing a re-measure. Stabilize
  // it and a width change that alters `itemH` without altering `rows.length`
  // - widening inside the same column count - would leave the virtualizer on
  // the old row heights, with nothing calling `virtualizer.measure()` to
  // correct them. If this ever needs to be memoized for its own sake, add an
  // explicit `virtualizer.measure()` on an `itemH` change in the same commit.
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller,
    estimateSize: (i) => (rows[i].type === "header" ? HEADER_H : itemH + gap),
    overscan: virtualOverscanRows,
    getItemKey: (i) => rows[i].key,
    rangeExtractor,
    scrollMargin,
    // Scrolling re-renders at React's own pace instead of forcing a
    // synchronous commit (flushSync) on every scroll event. With a few
    // hundred decoded thumbnails per screen, a forced commit per wheel tick
    // is what made fast scrolls stutter; rows are absolutely positioned and
    // the overscan covers the frame or two this can lag.
    useFlushSync: false,
  });

  // The first and last files mounted, for the sync check (it looks at the
  // pages holding them instead of the whole window).
  let firstMounted: string | undefined;
  let lastMounted: string | undefined;
  for (const vi of virtualizer.getVirtualItems()) {
    const r = rows[vi.index];
    if (r?.type !== "items" || r.count === 0) continue;
    const files = months[r.month]?.files;
    firstMounted ??= files?.[r.from]?.id;
    lastMounted = files?.[r.from + r.count - 1]?.id ?? lastMounted;
  }
  useEffect(() => {
    if (!viewKey) return;
    noteLibraryVisibleFiles(viewKey, firstMounted && lastMounted ? { first: firstMounted, last: lastMounted } : null);
  }, [viewKey, firstMounted, lastMounted]);
  useEffect(() => () => { if (viewKey) noteLibraryVisibleFiles(viewKey, null); }, [viewKey]);

  // Tiles are memoised, so every handler they get must keep its identity
  // across renders. The page passes fresh closures each time; these stable
  // wrappers call whatever the latest props are.
  const latest = useRef({ onOpen, onToggleSelect, onFavourite, onContextMenu });
  latest.current = { onOpen, onToggleSelect, onFavourite, onContextMenu };
  const handlers = useMemo<ItemHandlers>(() => ({
    selectable,
    open: (f) => latest.current.onOpen(f),
    toggle: (id) => { if (selectable) latest.current.onToggleSelect(id); },
    favourite: (id) => latest.current.onFavourite(id),
    contextMenu: (e, f) => latest.current.onContextMenu(e, f),
  }), [selectable]);

  // A tile covers itemH css px on its long side for photos and documents.
  const thumbSize = gridThumbSize(list ? 28 : itemH);

  // Load the next page on its own as the end of the feed comes near, instead
  // of waiting for a click. The button below stays for keyboard and screen
  // reader users, and for a scroller too short to ever reach the sentinel.
  const sentinel = useRef<HTMLDivElement | null>(null);
  const topSentinel = useRef<HTMLDivElement | null>(null);
  const busy = isLoadingMore || isLoadingPrevious || !!error;
  const wantMore = hasMore && !busy;
  const wantPrevious = hasPrevious && !busy && !!onLoadPrevious;
  const loadRef = useRef({ onLoadMore, onLoadPrevious });
  loadRef.current = { onLoadMore, onLoadPrevious };
  // Each end auto-loads only in the direction the user is scrolling, and each
  // auto-load spends the input that allowed it (see lib/autoload-direction.ts):
  // with a page cap the two ends would otherwise undo each other forever, and
  // a window shorter than the viewport would walk the whole feed. The gate
  // lives in a ref; `allow` is its verdict per end, state so that a change
  // re-arms the observers and an end already in range fires straight away.
  const gate = useRef<AutoloadGate>(initialGate());
  const [allow, setAllow] = useState(() => ({ next: mayAutoLoadNow("next", gate.current), previous: mayAutoLoadNow("previous", gate.current) }));
  const syncAllow = useCallback(() => {
    const next = mayAutoLoadNow("next", gate.current);
    const previous = mayAutoLoadNow("previous", gate.current);
    setAllow((a) => (a.next === next && a.previous === previous ? a : { next, previous }));
  }, []);
  // A new feed (another workspace, kind, sort or search) starts a fresh gate:
  // its first fill gets the free loads again instead of inheriting a spent
  // gate and waiting on the button.
  useLayoutEffect(() => {
    gate.current = initialGate();
    syncAllow();
  }, [viewKey, syncAllow]);
  // The scrollTop the anchor below last wrote, so its scroll event is never
  // mistaken for the user's (even during a scrollbar drag).
  const programmaticTop = useRef<number | null>(null);
  useEffect(() => {
    const el: HTMLElement | Window | null = !scroller || scroller === document.scrollingElement || scroller === document.body ? window : scroller;
    if (!el) return;
    const box: HTMLElement | null = el === window ? null : (el as HTMLElement);
    const topOf = () => (box ? box.scrollTop : window.scrollY);
    const input = (dir: ScrollDirection) => {
      gate.current = noteUserInput(gate.current, dir);
      syncAllow();
    };
    const onWheel = (e: Event) => input(directionOfWheel((e as WheelEvent).deltaY));
    const onKey = (e: Event) => {
      const k = e as KeyboardEvent;
      if (k.defaultPrevented || k.altKey || k.ctrlKey || k.metaKey) return;
      const dir = directionOfKey(k.key, k.shiftKey);
      if (!dir) return;
      const target = k.target as HTMLElement | null;
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      // Keys only scroll the library when focus is in it (or nowhere).
      if (box && target && target !== document.body && !box.contains(target)) return;
      input(dir);
    };
    let touchY: number | null = null;
    const onTouchStart = (e: Event) => { touchY = (e as TouchEvent).touches[0]?.clientY ?? null; };
    const onTouchMove = (e: Event) => {
      const y = (e as TouchEvent).touches[0]?.clientY;
      if (y === undefined || touchY === null) return;
      // A finger moving up scrolls the content down.
      const dir = directionOf(y, touchY, "none");
      touchY = y;
      if (dir !== "none") input(dir);
    };
    // A drag on the scrollbar: a pointer pressed on the scroller itself (not
    // on its content) and the scroll events while it is held.
    const drag = trackScrollbarDrag(box);
    let last = topOf();
    const onScroll = () => {
      const top = topOf();
      const prev = last;
      last = top;
      const written = programmaticTop.current;
      if (written !== null && Math.abs(top - written) < 1) {
        programmaticTop.current = null;
        return;
      }
      if (!drag.isDragging()) return;
      const dir = directionOf(prev, top, "none");
      if (dir !== "none") input(dir);
    };
    const target: HTMLElement | Window = el;
    target.addEventListener("wheel", onWheel, { passive: true });
    target.addEventListener("touchstart", onTouchStart, { passive: true });
    target.addEventListener("touchmove", onTouchMove, { passive: true });
    target.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("keydown", onKey);
    return () => {
      target.removeEventListener("wheel", onWheel);
      target.removeEventListener("touchstart", onTouchStart);
      target.removeEventListener("touchmove", onTouchMove);
      target.removeEventListener("scroll", onScroll);
      drag.dispose();
      window.removeEventListener("keydown", onKey);
    };
  }, [scroller, syncAllow]);
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const root = !scroller || scroller === document.scrollingElement || scroller === document.body ? null : scroller;
    const observers: IntersectionObserver[] = [];
    const watch = (el: HTMLElement | null, end: "next" | "previous", margin: string, load: () => void) => {
      if (!el) return;
      const io = new IntersectionObserver((entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        // Re-checked here: one observer can report twice before the
        // re-render that disconnects it.
        if (!mayAutoLoadNow(end, gate.current)) return;
        gate.current = noteAutoLoad(gate.current);
        syncAllow();
        load();
      }, { root, rootMargin: margin });
      io.observe(el);
      observers.push(io);
    };
    if (wantMore && allow.next) watch(sentinel.current, "next", `0px 0px ${AUTOLOAD_MARGIN_PX}px 0px`, () => loadRef.current.onLoadMore());
    if (wantPrevious && allow.previous) watch(topSentinel.current, "previous", `${AUTOLOAD_MARGIN_PX}px 0px 0px 0px`, () => loadRef.current.onLoadPrevious?.());
    return () => observers.forEach((io) => io.disconnect());
  }, [wantMore, wantPrevious, scroller, rows.length, allow, syncAllow]);

  // Keep the viewport on the same photos when rows leave the HEAD of the model
  // - a refresh that drops the first month, a delete of the photos above the
  // fold, anything that shortens the feed in front of where the user is
  // reading. Absolutely positioned rows do not reflow the scroll position the
  // way flow content does, so without this the content under the viewport
  // would shift up by however much left the head.
  const previous = useRef<{ rows: LibraryRow[]; offsets: number[]; months: MonthGroup[] } | null>(null);
  useLayoutEffect(() => {
    const prev = previous.current;
    previous.current = { rows, offsets, months };
    if (!prev || !scroller || prev.rows.length === 0 || rows.length === 0) return;
    // There is deliberately no `prev.rows[0].key === rows[0].key` early
    // return here. Row 0 is always the FIRST MONTH'S HEADER, so that test
    // only caught the case where a whole month left the head - a delete of
    // photos inside the first month, which is the ordinary case, left row 0's
    // key identical and skipped the compensation, and the content under the
    // viewport jumped up by the removed rows' height.
    //
    // Nothing is needed in its place: the body below already locates the row
    // the user was looking at and only touches scrollTop when its offset
    // actually moved, so a tail append (load more) computes delta 0 and does
    // nothing. The cost of not short-circuiting is one binary search and one
    // findIndex per model change, which is noise next to rendering it.
    const top = scroller.scrollTop;
    const was = rowIndexAtOffset(prev.offsets, top - scrollMargin);
    // Anchor on a FILE, not a row key: the row's first file can leave (a
    // delete, a dropped page) while the photo the user was looking at stays.
    // Header and skeleton rows have no file, so they fall back to the key.
    const prevRow = prev.rows[was];
    const anchorId = prevRow.type === "items" ? prev.months[prevRow.month]?.files[prevRow.from + prevRow.count - 1]?.id : undefined;
    let to = anchorId ? rowIndexOfFile(rows, months, anchorId) : -1;
    if (to < 0) to = rows.findIndex((r) => r.key === prevRow.key);
    if (to < 0) return;
    const delta = offsets[to] - prev.offsets[was];
    if (delta !== 0) {
      scroller.scrollTop = Math.max(0, top + delta);
      // Read back, not the value written: the browser clamps it to the range.
      programmaticTop.current = scroller.scrollTop;
    }
    // `months` is read but not a dep: a new months array always rebuilds `rows`.
  }, [rows, offsets, scroller, scrollMargin]);

  if (error && months.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-20 text-center">
        <AlertCircle size={40} className="mb-4 text-[var(--color-danger)] opacity-50" />
        <p className="mb-1 text-sm font-medium">{t("files.error.couldNotLoadYourPhotos", { kind })}</p>
        <p className="mb-3 max-w-80 text-xs text-[var(--color-text-muted)]">{error}</p>
        <button className={btn} style={{ borderColor: "var(--color-border)" }} onClick={onRetry}><RefreshCw size={12} /> {t("common.action.tryAgain")}</button>
      </div>
    );
  }

  if (isLoading && months.length === 0) {
    return (
      <div className={bodyClass} aria-busy="true">
        {Array.from({ length: 18 }, (_, i) => <div key={i} className={skeletonClass} />)}
      </div>
    );
  }

  if (months.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-20 text-center">
        {search ? <Search size={40} className="mb-4 text-[var(--color-text-muted)] opacity-40" /> : <EmptyIcon size={40} className="mb-4 text-[var(--color-text-muted)] opacity-40" />}
        <p className="mb-1 text-sm font-medium">{search ? t("files.description.noPhotosMatchSearch", { kind, search }) : t(copy.emptyTitle)}</p>
        <p className="mb-4 max-w-80 text-xs text-[var(--color-text-muted)]">
          {search ? t("files.description.tryADifferentNameOrClearTheSearchTo", { kind }) : t(copy.emptyDescription)}
        </p>
        {!search && (
          <button className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--color-primary)] px-3 py-1.5 text-xs text-[var(--color-primary-fg)]" onClick={onUploadClick}>
            <Upload size={12} /> {t("files.action.uploadPhotos", { kind })}
          </button>
        )}
      </div>
    );
  }

  // List layout only: what the header and each month's rows need before they
  // start scrolling instead of shrinking - the checkbox slot (16px), the
  // thumbnail slot (28px), Name's floor, the columns' own px widths, and the
  // gap-3 (12px) gutter between every one of those slots. Mirrors
  // FileBrowserPage's tableMinWidth for the All-mode table, so a row and its
  // hover/selected background never stop short of the cells it holds.
  const listMinWidth = 16 + 28 + NAME_COL_MIN +
    columns.filter((c) => c.key !== "name").reduce((n, c) => n + (c.width ?? 0), 0) +
    12 * (columns.length + 1);

  // The month header to pin: the one for the row at the top of the viewport.
  // Derived from the scroll offset rather than from the rendered range, so the
  // overscan above the viewport cannot pin the previous month's header.
  // aria-rowindex counts from the feed's start: the rows the page cap dropped
  // from the head come first.
  const windowFiles = months.reduce((n, m) => n + m.files.length, 0);
  const rowBase = Math.floor(Math.max(0, loaded - windowFiles) / cols);

  const stickyIndex = stickyHeaderIndex(rows, rowIndexAtOffset(offsets, (virtualizer.scrollOffset ?? 0) - scrollMargin));

  return (
    <div ref={setRoot} data-testid="library-grid">
      {/* One table header for the whole listing, above the first month. It is a
          plain div, not role="row": there is no table/grid/rowgroup around it,
          and an orphan row role is invalid ARIA. The columns are not sort
          buttons either - the library sorts by the toolbar's sort menu
          (taken/uploaded), not by an arbitrary column. */}
      {list && columns.length > 0 && (
        <div
          data-testid="library-table-header"
          title={t("files.tooltip.rowsFollowTheSortMenuSDateOrder")}
          className="mb-0.5 flex items-center gap-3 border-b px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--color-text-muted)]"
          style={{ borderColor: "var(--color-border)", minWidth: listMinWidth }}
        >
          {/* The row's two leading slots, to the pixel: the checkbox (16px) and
              the thumbnail (28px). A 28px checkbox slot would push every label
              12px right of the cell it names. */}
          <div className="w-4 shrink-0" />
          <div className="w-7 shrink-0" />
          {columns.map((col) => col.key === "name" ? (
            <div key="name" className="flex-1 truncate" style={{ minWidth: NAME_COL_MIN }}>{col.label}</div>
          ) : (
            <div key={col.key} className="shrink-0 truncate" style={{ width: col.width }}>{col.label}</div>
          ))}
        </div>
      )}
      <div ref={topSentinel} aria-hidden="true" />
      {hasPrevious && onLoadPrevious && (
        <div className="flex justify-center py-2">
          <button className={btn} style={{ borderColor: "var(--color-border)" }} disabled={isLoadingPrevious} onClick={onLoadPrevious}>
            {isLoadingPrevious ? <><Loader2 size={12} className="animate-spin" /> {t("files.action.loading")}</> : t("common.action.loadMore")}
          </button>
        </div>
      )}
      {/* The virtualized rows. Only what the viewport can see (plus the budget's overscan
          rows either side, plus the pinned month header) is mounted, so the
          DOM stops growing with the feed and a "Load more" commits a constant
          number of elements however many pages are loaded. */}
      <div
        ref={setRowsBox}
        data-testid="library-rows"
        role="table"
        aria-label={t(copy.title)}
        // Only the rows near the viewport are in the DOM: the count and each
        // row's index tell assistive tech where they sit. Unknown (-1) while
        // more of the feed exists on either side of what is loaded.
        aria-rowcount={hasMore || hasPrevious ? -1 : rows.length}
        style={{
          position: "relative",
          width: "100%",
          height: virtualizer.getTotalSize(),
          minWidth: list ? listMinWidth : undefined,
        }}
      >
        {virtualizer.getVirtualItems().map((vi) => {
          const row = rows[vi.index];
          const pinned = vi.index === stickyIndex;
          // The pinned header is the one row that is NOT absolutely
          // positioned: an absolutely positioned, transformed box cannot be
          // `position: sticky`, and the month separators are sticky here.
          const box: CSSProperties = pinned
            ? { position: "sticky", top: 0, zIndex: 10, width: "100%", height: HEADER_H }
            : {
                position: "absolute", top: 0, insetInlineStart: 0, width: "100%",
                height: row.type === "header" ? HEADER_H : itemH,
                transform: `translateY(${vi.start - scrollMargin}px)`,
              };

          if (row.type === "header") {
            const m = months[row.month];
            const selectableIds = m.files.filter((f) => f.lock_mode !== "full_lock" || unlockedFiles.has(f.id)).map((f) => f.id);
            const partial = m.files.length < m.count;
            return (
              <div
                key={vi.key}
                data-month={m.key}
                data-index={vi.index}
                role="row"
                aria-rowindex={rowBase + vi.index + 1}
                className="group/month flex items-baseline gap-2.5 pb-2.5 pt-4"
                style={{ ...box, background: "color-mix(in oklab, var(--color-bg) 96%, transparent)" }}
              >
                <div role="rowheader" className="contents">
                <h3 className="text-[15px] font-semibold leading-5 tracking-tight">{m.label}</h3>
                <span className="text-xs tabular-nums text-[var(--color-text-muted)]">{plural(kind, m.count)}</span>
                {partial && <span className="text-[11px] tabular-nums text-[var(--color-text-muted)]">{t("files.label.filecountLoaded", { fileCount: String(m.files.length) })}</span>}
                {selectable && <button
                  type="button"
                  className="ms-auto rounded px-1.5 py-0.5 text-[11px] text-[var(--color-text-muted)] opacity-0 transition-opacity hover:bg-[var(--color-bg-tertiary)] hover:text-[var(--color-text)] focus-visible:opacity-100 group-hover/month:opacity-100"
                  onClick={() => onSelectMany(selectableIds)}
                >
                  {partial ? t("files.action.selectSelectableCountLoaded", { selectableCount: String(selectableIds.length) }) : t("common.action.selectAll")}
                </button>}
                </div>
              </div>
            );
          }

          // One strip of tiles (or one table row). The columns are pinned to
          // the count `tileColumns` derived, rather than left to `auto-fill`,
          // so a row can never wrap and the model's height is exact.
          const strip: CSSProperties = {
            ...box,
            display: list ? "flex" : "grid",
            flexDirection: list ? "column" : undefined,
            gridTemplateColumns: list ? undefined : `repeat(${cols}, minmax(0, 1fr))`,
            gap,
          };

          if (row.type === "skeletons") {
            return (
              <div key={vi.key} data-index={vi.index} style={strip} aria-hidden="true">
                {Array.from({ length: row.count }, (_, i) => <div key={i} className={skeletonClass} />)}
              </div>
            );
          }

          const m = months[row.month];
          return (
            <div key={vi.key} data-month={m.key} data-index={vi.index} role="row" aria-rowindex={rowBase + vi.index + 1} style={strip}>
              {/* A month that starts before the window: the empty columns in
                  front keep each tile in the column it has in the whole month. */}
              {!list && row.lead > 0 && Array.from({ length: row.lead }, (_, i) => <div key={`lead:${i}`} aria-hidden="true" />)}
              {m.files.slice(row.from, row.from + row.count).map((f) => {
                // Every item, tile or row, gets the same wiring - only the
                // shape differs. Only primitives and stable handlers go in,
                // so a selection change re-renders the tiles it touched and
                // no others. The row has no favourite button (the star in
                // the name cell is an indicator).
                const item = {
                  file: f,
                  selected: selected.has(f.id),
                  anySelected,
                  active: activeId === f.id,
                  isFavourite: favourites.has(f.id),
                  unlockToken: unlockedFiles.get(f.id) ?? null,
                  uploadThumb: uploadThumbs,
                  handlers,
                };
                // A cell around each item, laid out as if it were not there.
                return (
                  <div key={f.id} role="cell" className="contents">
                    {list ? <LibraryListRow kind={kind} columns={columns} {...item} />
                      : kind === "photos" ? <PhotoTile thumbSize={thumbSize} {...item} />
                      : kind === "videos" ? <VideoCard {...item} />
                      : <DocumentTile {...item} />}
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>

      <div ref={sentinel} aria-hidden="true" data-testid="library-autoload" />
      <div className="flex flex-col items-center gap-2.5 pb-2 pt-8">
        {hasMore ? (
          <>
            <span className="text-xs tabular-nums text-[var(--color-text-muted)]">{t("files.label.showingLoadedOfTotalKind", { loaded, total, kind })}</span>
            <div className="h-[3px] w-[200px] overflow-hidden rounded-full bg-[var(--color-bg-tertiary)]" aria-hidden="true">
              <div className="h-full bg-[var(--color-primary)] transition-[width] duration-300" style={{ width: `${pct}%` }} />
            </div>
            <button className={btn} style={{ borderColor: "var(--color-border)" }} disabled={isLoadingMore} onClick={onLoadMore}>
              {isLoadingMore ? <><Loader2 size={12} className="animate-spin" /> {t("files.action.loading")}</> : t("files.action.loadLibraryPageSizeMore", { libraryPageSize: Math.min(LIBRARY_PAGE_SIZE, remaining) })}
            </button>
          </>
        ) : (
          <span className="text-xs text-[var(--color-text-muted)]">{t("files.label.thatSAllPhoto", { count: loaded, kind })}</span>
        )}
      </div>
    </div>
  );
}

/** Stable, id-based handlers shared by every tile (see `handlers` in LibraryGrid). Album bodies build their own. */
export interface ItemHandlers {
  /** False: no checkbox, and toggle does nothing. */
  selectable: boolean;
  open: (file: LibraryItem) => void;
  toggle: (id: string) => void;
  favourite: (id: string) => void;
  contextMenu: (e: ReactMouseEvent, file: LibraryItem) => void;
}

export type TileProps = {
  file: LibraryItem; selected: boolean; anySelected: boolean; active: boolean; isFavourite: boolean; unlockToken: string | null;
  uploadThumb?: boolean;
  handlers: ItemHandlers;
};

/** A table row shows the favourite as a star in the name cell, so it has no favourite button. */
type RowProps = TileProps & { kind: LibraryKind; columns: ColumnDef[] };

/**
 * An item's open control: a transparent button over the whole tile or row,
 * beside (not around) its checkbox and favourite button, so no interactive
 * control nests inside another. It takes focus and the keys (Enter opens,
 * Space selects); a click on it, or an assistive-tech activation, bubbles to
 * the item's own click handler like a click anywhere else on the item.
 */
function OpenControl({ name, onKey }: { name: string; onKey: (e: ReactKeyboardEvent) => void }) {
  return (
    <button
      type="button"
      data-open=""
      aria-label={name}
      className="absolute inset-0 z-[1] cursor-pointer rounded-[inherit] outline-none"
      onKeyDown={onKey}
    />
  );
}

/** The per-tile closures, made inside the (memoised) tile from the shared handlers. */
function useTileActions(file: LibraryItem, h: ItemHandlers) {
  return {
    onOpen: () => h.open(file),
    onToggle: () => h.toggle(file.id),
    onFavourite: () => h.favourite(file.id),
    onContextMenu: (e: ReactMouseEvent) => h.contextMenu(e, file),
  };
}

/** `natural`: the photo at its own shape (an album Board) instead of a square crop. */
export const PhotoTile = memo(function PhotoTile({ file, selected, anySelected, active, isFavourite, unlockToken, uploadThumb = false, handlers, thumbSize, natural = false }: TileProps & { thumbSize: ThumbSize; natural?: boolean }) {
  const { onOpen, onToggle, onFavourite, onContextMenu } = useTileActions(file, handlers);
  const ownDir = useAutoDir();
  const t = useT();
  const locked = file.lock_mode === "full_lock" && !unlockToken;
  const ext = extOf(file.name).toUpperCase() || t("common.label.fileUppercase");
  const onKey = (e: ReactKeyboardEvent) => {
    if (e.key === "Enter") { e.preventDefault(); onOpen(); }
    // Always handled: a Space the button kept would click it, and a click opens.
    if (e.key === " ") { e.preventDefault(); if (!locked) onToggle(); }
  };
  return (
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- pointer shortcut; the OpenControl inside is the keyboard and screen reader path
    <div
      data-testid={`photo-${file.id}`}
      className={`group relative ${natural ? "" : "aspect-square "}cursor-pointer overflow-hidden rounded-lg bg-[var(--color-bg-tertiary)] has-[[data-open]:focus-visible]:ring-2 has-[[data-open]:focus-visible]:ring-[var(--color-primary)] ${
        selected ? "ring-2 ring-inset ring-[var(--color-primary)]" : active ? "ring-2 ring-[var(--color-active-ring)]" : "ring-1 ring-black/10"
      }`}
      onClick={(e) => { e.stopPropagation(); if (e.ctrlKey || e.metaKey || (anySelected && !locked)) onToggle(); else onOpen(); }}
      onContextMenu={onContextMenu}
    >
      <OpenControl name={file.name} onKey={onKey} />
      <div className={`${natural ? "relative min-h-24" : "absolute inset-0"} transition-transform duration-200 ease-out ${selected ? "scale-[.88] overflow-hidden rounded-md" : "group-hover:scale-[1.03]"}`}>
        {locked ? (
          <div className={`flex ${natural ? "h-32" : "h-full"} w-full items-center justify-center bg-neutral-900 text-white/70`}><Lock size={20} /></div>
        ) : (
          <FilePreviewImage
            fileId={file.id}
            fileName={file.name}
            version={file.current_version}
            query={unlockToken ? `ut=${unlockToken}` : undefined}
            size={thumbSize}
            fileSize={file.size_bytes}
            uploadThumb={uploadThumb && (!file.lock_mode || file.lock_mode === "none")}
            className={natural ? "block h-auto w-full" : "h-full w-full object-cover"}
            fallback={
              <div className={`flex ${natural ? "h-32" : "h-full"} w-full items-center justify-center`} style={{ background: `linear-gradient(135deg, ${colorFor(file.name)}22, #0a0a0a)` }}>
                <span className="font-mono text-sm font-bold uppercase tracking-widest" style={{ color: colorFor(file.name) }}>{ext}</span>
              </div>
            }
          />
        )}
      </div>

      {!locked && handlers.selectable && (
        <input
          type="checkbox"
          aria-label={t("files.accessibility.selectName", { name: file.name })}
          checked={selected}
          onChange={onToggle}
          onClick={(e) => e.stopPropagation()}
          className={`absolute inset-s-2 top-2 z-20 h-4 w-4 accent-[var(--color-primary)] transition-opacity ${selected || anySelected ? "opacity-100" : "opacity-0 group-hover:opacity-100"}`}
        />
      )}

      <button
        type="button"
        title={isFavourite ? t("files.accessibility.removeFromFavourites") : t("files.label.addToFavourites")}
        className={`absolute inset-e-2 top-2 z-20 flex h-6 w-6 items-center justify-center rounded-full bg-black/55 transition-opacity hover:bg-black/70 ${isFavourite ? "opacity-100" : "opacity-0 group-hover:opacity-100"}`}
        onClick={(e) => { e.stopPropagation(); onFavourite(); }}
      >
        <Star size={14} className={isFavourite ? "fill-orange-400 text-orange-400" : "text-white"} />
      </button>

      <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-black/75 to-transparent px-2 pb-1.5 pt-5 text-white opacity-0 transition-opacity group-hover:opacity-100">
        <p dir={ownDir} className="truncate text-[11px] font-medium leading-tight" title={file.name}>{file.name}</p>
        <p className="text-[10px] tabular-nums opacity-80">{formatItemDate(file.taken_at)}</p>
      </div>
    </div>
  );
});

// No poster in this pass, so the card is a tinted 16:9 plate: a centred play
// mark (a lock, when the file is locked), the format top-right, and the name
// and size always on - there is nothing to reveal on hover.
export const VideoCard = memo(function VideoCard({ file, selected, anySelected, active, isFavourite, unlockToken, handlers }: TileProps) {
  const { onOpen, onToggle, onFavourite, onContextMenu } = useTileActions(file, handlers);
  const ownDir = useAutoDir();
  const t = useT();
  const locked = file.lock_mode === "full_lock" && !unlockToken;
  const ext = extOf(file.name).toUpperCase() || t("common.label.videoUppercase");
  const onKey = (e: ReactKeyboardEvent) => {
    if (e.key === "Enter") { e.preventDefault(); onOpen(); }
    // Always handled: a Space the button kept would click it, and a click opens.
    if (e.key === " ") { e.preventDefault(); if (!locked) onToggle(); }
  };
  return (
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- pointer shortcut; the OpenControl inside is the keyboard and screen reader path
    <div
      data-testid={`video-${file.id}`}
      data-kind="video"
      className={`group relative aspect-video cursor-pointer overflow-hidden rounded-lg text-white has-[[data-open]:focus-visible]:ring-2 has-[[data-open]:focus-visible]:ring-[var(--color-primary)] ${
        selected ? "ring-2 ring-inset ring-[var(--color-primary)]" : active ? "ring-2 ring-[var(--color-active-ring)]" : "ring-1 ring-black/5 dark:ring-white/10"
      }`}
      style={{ background: `linear-gradient(135deg, ${colorFor(file.name)}55, #0a0a0a)` }}
      onClick={(e) => { e.stopPropagation(); if (e.ctrlKey || e.metaKey || (anySelected && !locked)) onToggle(); else onOpen(); }}
      onContextMenu={onContextMenu}
    >
      <OpenControl name={file.name} onKey={onKey} />
      {!locked && <VideoPoster file={file} unlockToken={unlockToken} />}
      <span
        className="absolute left-1/2 top-1/2 flex h-10 w-10 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-black/60"
        data-testid={locked ? "lock" : "play"}
      >
        {/* rtl-ok: physical geometry, the play triangle points right in every language */}
        {locked ? <Lock size={16} /> : <Play size={16} className="ml-0.5 fill-white" />}
      </span>
      <span className="absolute inset-e-2 top-2 z-10 rounded-full bg-black/60 px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider">{ext}</span>
      {!locked && handlers.selectable && (
        <input
          type="checkbox"
          aria-label={t("files.accessibility.selectName", { name: file.name })}
          checked={selected}
          onChange={onToggle}
          onClick={(e) => e.stopPropagation()}
          className={`absolute inset-s-2 top-2 z-20 h-4 w-4 accent-[var(--color-primary)] transition-opacity ${selected || anySelected ? "opacity-100" : "opacity-0 group-hover:opacity-100"}`}
        />
      )}
      <button
        type="button"
        title={isFavourite ? t("files.accessibility.removeFromFavourites") : t("files.label.addToFavourites")}
        aria-label={isFavourite ? t("files.accessibility.removeFromFavourites") : t("files.label.addToFavourites")}
        className={`absolute inset-e-14 top-2 z-20 flex h-6 w-6 items-center justify-center rounded-full bg-black/55 transition-opacity hover:bg-black/70 ${isFavourite ? "opacity-100" : "opacity-0 group-hover:opacity-100"}`}
        onClick={(e) => { e.stopPropagation(); onFavourite(); }}
      >
        <Star size={14} className={isFavourite ? "fill-orange-400 text-orange-400" : "text-white"} />
      </button>
      <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 to-transparent px-2.5 pb-2 pt-6">
        <p dir={ownDir} className="truncate text-[12px] font-medium leading-tight" title={file.name}>{file.name}</p>
        <p className="text-[10px] tabular-nums opacity-80"><Part>{humanSize(file.size_bytes)}</Part> · <Part>{formatItemDate(file.taken_at)}</Part></p>
      </div>
    </div>
  );
});

/**
 * A document in the grid layout: the same square plate as a photo, with the
 * format's icon instead of a thumbnail. Selection, ring states, keyboard and
 * context menu behave exactly as a VideoCard.
 */
const DocumentTile = memo(function DocumentTile({ file, selected, anySelected, active, isFavourite, unlockToken, handlers }: TileProps) {
  const { onOpen, onToggle, onFavourite, onContextMenu } = useTileActions(file, handlers);
  const ownDir = useAutoDir();
  const t = useT();
  const locked = file.lock_mode === "full_lock" && !unlockToken;
  const ext = extOf(file.name).toUpperCase() || t("common.label.fileUppercase");
  const onKey = (e: ReactKeyboardEvent) => {
    if (e.key === "Enter") { e.preventDefault(); onOpen(); }
    // Always handled: a Space the button kept would click it, and a click opens.
    if (e.key === " ") { e.preventDefault(); if (!locked) onToggle(); }
  };
  return (
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- pointer shortcut; the OpenControl inside is the keyboard and screen reader path
    <div
      data-testid={`document-${file.id}`}
      data-kind="document"
      className={`group relative aspect-square cursor-pointer overflow-hidden rounded-lg bg-[var(--color-bg-tertiary)] text-[var(--color-text)] has-[[data-open]:focus-visible]:ring-2 has-[[data-open]:focus-visible]:ring-[var(--color-primary)] ${
        selected ? "ring-2 ring-inset ring-[var(--color-primary)]" : active ? "ring-2 ring-[var(--color-active-ring)]" : "ring-1 ring-black/5 dark:ring-white/10"
      }`}
      onClick={(e) => { e.stopPropagation(); if (e.ctrlKey || e.metaKey || (anySelected && !locked)) onToggle(); else onOpen(); }}
      onContextMenu={onContextMenu}
    >
      <OpenControl name={file.name} onKey={onKey} />
      <div className="absolute inset-0 flex items-center justify-center">
        <FileIcon name={file.name} size={48} />
      </div>
      {!locked && handlers.selectable && (
        <input
          type="checkbox"
          aria-label={t("files.accessibility.selectName", { name: file.name })}
          checked={selected}
          onChange={onToggle}
          onClick={(e) => e.stopPropagation()}
          className={`absolute inset-s-2 top-2 z-20 h-4 w-4 accent-[var(--color-primary)] transition-opacity ${selected || anySelected ? "opacity-100" : "opacity-0 group-hover:opacity-100"}`}
        />
      )}
      <div className="absolute inset-e-2 top-2 z-10 flex items-center gap-1">
        {locked && (
          <span className="flex h-5 w-5 items-center justify-center rounded bg-[var(--color-bg)]/80 text-[var(--color-text-muted)]" data-testid="lock">
            <Lock size={12} />
          </span>
        )}
        <span className="rounded bg-[var(--color-bg)]/80 px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase text-[var(--color-text-muted)]">{ext}</span>
      </div>
      <button
        type="button"
        title={isFavourite ? t("files.accessibility.removeFromFavourites") : t("files.label.addToFavourites")}
        aria-label={isFavourite ? t("files.accessibility.removeFromFavourites") : t("files.label.addToFavourites")}
        className={`absolute bottom-11 inset-e-2 z-20 flex h-6 w-6 items-center justify-center rounded-full bg-[var(--color-bg)]/90 transition-opacity hover:bg-[var(--color-bg)] ${isFavourite ? "opacity-100" : "opacity-0 group-hover:opacity-100"}`}
        onClick={(e) => { e.stopPropagation(); onFavourite(); }}
      >
        <Star size={14} className={isFavourite ? "fill-orange-400 text-orange-400" : "text-[var(--color-text-muted)]"} />
      </button>
      <div className="absolute inset-x-0 bottom-0 bg-[var(--color-bg)]/95 px-2 py-1.5">
        <p dir={ownDir} className="truncate text-xs font-medium" title={file.name}>{file.name}</p>
        <p className="text-[10px] tabular-nums text-[var(--color-text-muted)]"><Part>{humanSize(file.size_bytes)}</Part> · <Part>{formatItemDate(file.taken_at)}</Part></p>
      </div>
    </div>
  );
});

/**
 * One item in the table layout, for every kind. The cells come from the
 * caller's column defs (`libraryColumnsFor(kind)`), so this row and the folder
 * listing's table always show the same columns at the same widths - only the
 * name cell and the thumbnail are the library's own.
 *
 * A locked item never gets a thumbnail request: the preview endpoint would
 * refuse it, and the format icon is the honest stand-in. The lock rides in the
 * name cell, and the checkbox slot stays an empty spacer so the columns still
 * line up with the header.
 */
const LibraryListRow = memo(function LibraryListRow({ file, kind, columns, selected, anySelected, active, isFavourite, unlockToken, handlers }: RowProps) {
  const { onOpen, onToggle, onContextMenu } = useTileActions(file, handlers);
  const t = useT();
  const locked = file.lock_mode === "full_lock" && !unlockToken;
  const icon = <FileIcon name={file.name} size={28} />;
  const onKey = (e: ReactKeyboardEvent) => {
    if (e.key === "Enter") { e.preventDefault(); onOpen(); }
    // Always handled: a Space the button kept would click it, and a click opens.
    if (e.key === " ") { e.preventDefault(); if (!locked) onToggle(); }
  };
  return (
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- pointer shortcut; the OpenControl inside is the keyboard and screen reader path
    <div
      data-testid={`library-row-${file.id}`}
      data-kind={KIND_COPY[kind].noun}
      className={`group relative flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-[var(--color-text)] has-[[data-open]:focus-visible]:ring-2 has-[[data-open]:focus-visible]:ring-[var(--color-primary)] ${
        selected ? "bg-[var(--color-primary)]/10" : active ? "ring-2 ring-inset ring-[var(--color-active-ring)]" : "hover:bg-[var(--color-bg-secondary)]"
      }`}
      onClick={(e) => { e.stopPropagation(); if (e.ctrlKey || e.metaKey || (anySelected && !locked)) onToggle(); else onOpen(); }}
      onContextMenu={onContextMenu}
    >
      <OpenControl name={file.name} onKey={onKey} />
      {locked || !handlers.selectable ? (
        <span className="h-4 w-4 shrink-0" />
      ) : (
        <input
          type="checkbox"
          aria-label={t("files.accessibility.selectName", { name: file.name })}
          checked={selected}
          onChange={onToggle}
          onClick={(e) => e.stopPropagation()}
          className={`relative z-20 h-4 w-4 shrink-0 accent-[var(--color-primary)] transition-opacity ${selected || anySelected ? "opacity-100" : "opacity-0 group-hover:opacity-100"}`}
        />
      )}
      <div className="h-7 w-7 shrink-0">
        {kind === "documents" || locked ? icon : (
          <FilePreviewImage
            fileId={file.id}
            fileName={file.name}
            version={file.current_version}
            query={unlockToken ? `ut=${unlockToken}` : undefined}
            size={128}
            className="h-7 w-7 rounded bg-[var(--color-bg-tertiary)] object-cover"
            fallback={icon}
          />
        )}
      </div>
      {columns.map((col) => col.key === "name" ? (
        <div key="name" className="flex flex-1 items-center gap-2" style={{ minWidth: NAME_COL_MIN }}>
          <span className="truncate text-sm font-medium" title={file.name}>{file.name}</span>
          {locked && <Lock size={12} className="shrink-0 text-[var(--color-text-muted)]" />}
          {isFavourite && <Star size={12} className="shrink-0 fill-orange-400 text-orange-400" />}
        </div>
      ) : (
        <div key={col.key} className="shrink-0 truncate text-xs tabular-nums text-[var(--color-text-muted)]" style={{ width: col.width }}>{col.render(file)}</div>
      ))}
    </div>
  );
});
