import { intlLocale, tl } from "./locale-state.ts";
import type { MessageKey } from "../../i18n/keys.ts";
// Ported from apps/web/src/lib/library-request.ts - keep in sync with the web copy.
// No `@/` imports here on purpose: `npm run test:unit` runs this file under
// plain `node --test`, which cannot resolve path aliases.

export const LIBRARY_PAGE_SIZE = 60;
export const LIBRARY_QUERY_ROOT = "library";

export type LibraryKind = "photos" | "videos" | "documents";
export type LibrarySort = "taken_desc" | "taken_asc" | "uploaded_desc";

/**
 * What a feed may ask GET /api/library for: the Files kinds, plus Album's
 * `media` (photos and videos mixed, Live Photo twins left out). `media` has no
 * words of its own: it borrows the photos copy (copyKind).
 */
export type LibraryFeedKind = LibraryKind | "media";

/** The kind whose words a feed uses: a mixed feed counts as photos. */
export function copyKind(kind: LibraryFeedKind): LibraryKind {
  return kind === "media" ? "photos" : kind;
}

// Kept local (file-type.ts pulls in modules node:test cannot load). Same list as web's VIDEO_EXTS.
const VIDEO_EXTS: ReadonlySet<string> = new Set(["mp4", "m4v", "mov", "webm", "mkv", "avi", "wmv", "flv", "mpg", "mpeg"]);

/** A video row in a mixed feed (by type, else by extension). */
export function isVideoItem(item: { name: string; mime_type?: string | null }): boolean {
  if (item.mime_type) return item.mime_type.startsWith("video/");
  const dot = item.name.lastIndexOf(".");
  return dot >= 0 && VIDEO_EXTS.has(item.name.slice(dot + 1).toLowerCase());
}

/** The sidebar's type filters that open the library; every other filter is the folder listing. */
export function kindForFilter(filter: string): LibraryKind | null {
  if (filter === "images") return "photos";
  if (filter === "videos") return "videos";
  if (filter === "documents") return "documents";
  return null;
}

/**
 * Each kind's words. The text fields hold catalog keys, translated where they
 * are shown (`tl(KIND_COPY[kind].title)`), so a language switch reaches them.
 * `noun`/`nounPlural` stay English: they are `data-kind` values, not text.
 */
export const KIND_COPY: Record<LibraryKind, {
  title: MessageKey; noun: string; nounPlural: string; searchPlaceholder: MessageKey; emptyTitle: MessageKey; emptyDescription: MessageKey; primaryDateLabel: MessageKey;
}> = {
  photos: { title: "files.heading.photos", noun: "photo", nounPlural: "photos", searchPlaceholder: "files.status.searchPhotos", emptyTitle: "files.empty.noPhotosYet", emptyDescription: "files.label.photosYouUploadOrSyncToAnyFolderWill", primaryDateLabel: "files.label.dateTaken" },
  videos: { title: "files.heading.videos", noun: "video", nounPlural: "videos", searchPlaceholder: "files.status.searchVideos", emptyTitle: "files.empty.noVideosYet", emptyDescription: "files.label.videosYouUploadOrSyncToAnyFolderWill", primaryDateLabel: "files.label.dateCreated" },
  documents: { title: "common.label.documents", noun: "document", nounPlural: "documents", searchPlaceholder: "files.status.searchDocuments", emptyTitle: "files.empty.noDocumentsYet", emptyDescription: "files.label.documentsYouUploadOrSyncToAnyFolderWill", primaryDateLabel: "files.label.dateCreated" },
};

/** The wire sort values are the same for every kind; only the label of the primary date differs. */
export function sortOptionsFor(kind: LibraryKind): { value: LibrarySort; label: string }[] {
  return [
    { value: "taken_desc", label: tl("files.option.dateTakenNewest", { kind }) },
    { value: "taken_asc", label: tl("files.option.dateTakenOldest", { kind }) },
    { value: "uploaded_desc", label: tl("files.label.dateUploadedNewest") },
  ];
}

/** "1 photo", "23 videos": the count with the kind's noun, in the current language. */
export function plural(kind: LibraryKind, n: number): string {
  return tl("files.label.kindCount", { kind, count: n });
}

/** A /api/files row plus what the library feed adds. Structurally assignable to FileBrowserPage's FileRow. */
export interface LibraryItem {
  id: string;
  name: string;
  size_bytes: number;
  mime_type: string;
  extension: string | null;
  region: string;
  created_at: number;
  updated_at: number;
  current_version: number;
  lock_mode: string;
  is_hidden: number;
  hidden_mode?: string;
  uploaded_by: string;
  uploader_name: string | null;
  share_count: number;
  comment_count: number;
  is_synced: number;
  origin?: string | null;
  folder_id: string | null;
  /** Effective date, unix seconds: photos EXIF → source date → upload; videos and documents source date → upload. */
  taken_at: number;
  /**
   * Whether `taken_at` came from EXIF `captured_at` (a wall clock with no zone)
   * rather than a real epoch. The server decides per row. Older APIs omit it.
   */
  taken_is_wall_clock?: boolean;
}

/**
 * Should this row's date be read in UTC (the camera's own digits) or in the
 * viewer's zone? The server's per-row flag; the per-kind guess is only the
 * fallback for a server that does not send it.
 */
export function takenIsWallClockOf(item: LibraryItem, kind: LibraryFeedKind): boolean {
  const flag = item.taken_is_wall_clock;
  if (flag !== undefined && flag !== null) return !!flag;
  return kind === "photos" || (kind === "media" && !isVideoItem(item));
}

export interface LibraryPage {
  ok: boolean;
  kind?: LibraryFeedKind;
  months: { key: string; label: string; files: LibraryItem[] }[];
  next_cursor: string | null;
  counts?: Record<string, number>;
  total?: number;
  can_lock?: boolean;
  can_hide?: boolean;
}

/** Album's Archive: `exclude` is the timeline, `only` the Archive tab, `include` both. */
export type LibraryArchived = "include" | "exclude" | "only";
/** Album's timeline chips. */
export type LibraryFilter = "favourites" | "live" | "screenshots";

export interface LibraryView {
  workspaceId: string;
  kind: LibraryFeedKind;
  sort: LibrarySort;
  q: string;
  /** Unset leaves the server default (archived photos stay in Files' own feeds). */
  archived?: LibraryArchived;
  filter?: LibraryFilter;
  /** Set: the feed is this album's items (GET /api/albums/:id/items), same page shape. */
  albumId?: string;
}

/** True when the view uses anything Album added; Files feeds never do. */
function isAlbumView(view: LibraryView): boolean {
  return view.kind === "media" || !!view.archived || !!view.filter || !!view.albumId;
}

/**
 * [root, workspaceId, kind, sort, q], plus one trailing object only when an
 * Album option is set - so the Files feeds keep the key they always had, and
 * index 2 stays the kind (useLibrary's placeholder rule reads it).
 */
export function libraryQueryKey(view: LibraryView) {
  const base = [LIBRARY_QUERY_ROOT, view.workspaceId, view.kind, view.sort, view.q] as const;
  if (!view.archived && !view.filter && !view.albumId) return base;
  return [...base, { archived: view.archived ?? null, filter: view.filter ?? null, albumId: view.albumId ?? null }] as const;
}

/** Minutes EAST of UTC for the viewer's clock (`getTimezoneOffset` reports minutes WEST). */
export function viewerTzOffset(): number {
  return -new Date().getTimezoneOffset();
}

/**
 * The Files feeds send no zone (their request is unchanged); an Album view
 * sends `tz_offset` so the server groups months in the viewer's zone.
 */
export function libraryRequestPath(view: LibraryView, cursor: string | null, tzOffset: number = viewerTzOffset()): string {
  if (view.albumId) {
    // The album route's own listing: kind, search and filters are the album's,
    // so only paging, sort, the archive switch and the zone go along.
    const params = new URLSearchParams({
      workspace_id: view.workspaceId,
      limit: String(LIBRARY_PAGE_SIZE),
      sort: view.sort,
      tz_offset: String(tzOffset),
    });
    if (view.archived) params.set("archived", view.archived);
    if (cursor) params.set("cursor", cursor);
    return `/api/albums/${encodeURIComponent(view.albumId)}/items?${params}`;
  }
  const params = new URLSearchParams({
    workspace_id: view.workspaceId,
    kind: view.kind,
    limit: String(LIBRARY_PAGE_SIZE),
    sort: view.sort,
  });
  if (isAlbumView(view)) params.set("tz_offset", String(tzOffset));
  if (view.q) params.set("q", view.q);
  if (view.archived) params.set("archived", view.archived);
  if (view.filter) params.set("filter", view.filter);
  if (cursor) params.set("cursor", cursor);
  return `/api/library?${params}`;
}

export interface MonthGroup {
  key: string;
  label: string;
  count: number;
  files: LibraryItem[];
  /** Index of `files[0]` within the whole month; above 0 only when the page cap dropped the month's start. */
  offset?: number;
}

export interface Library {
  months: MonthGroup[];
  files: LibraryItem[];
  total: number;
  loaded: number;
  hasMore: boolean;
  canLock: boolean;
  canHide: boolean;
}

/** What only the head page (no cursor) carries: totals and permissions. */
export type LibraryHeadMeta = Pick<LibraryPage, "counts" | "total" | "can_lock" | "can_hide">;

/** The head page's meta when it is among `pages`, else null. */
export function libraryHeadMeta(pages: LibraryPage[]): LibraryHeadMeta | null {
  const head = pages.find((p) => p.total !== undefined || p.counts !== undefined);
  return head ? { counts: head.counts, total: head.total, can_lock: head.can_lock, can_hide: head.can_hide } : null;
}

/**
 * Merge loaded pages into months. `headMeta` stands in for the head page once
 * the page cap (maxPages) has dropped it from the front of the window: the
 * totals and month counts only come with the head. `skippedBefore` is how
 * many items the dropped pages held, so `loaded` stays the reader's position
 * in the feed (and reaches `total` at the end) instead of the window's size.
 *
 * `order` is the feed's month order (taken_asc is the only ascending sort);
 * with `skippedBefore` and the month counts it places the first month's
 * window inside the whole month (`MonthGroup.offset`), so the grid can chunk
 * rows from the month's real start.
 */
export function mergeLibraryPages(
  pages: LibraryPage[], headMeta: LibraryHeadMeta | null = null, skippedBefore = 0, order: "desc" | "asc" = "desc",
): Library {
  const first = libraryHeadMeta(pages) ?? headMeta ?? pages[0];
  const counts = first?.counts ?? {};
  const months: MonthGroup[] = [];
  const files: LibraryItem[] = [];
  const seen = new Set<string>();
  for (const page of pages) {
    for (const m of page.months) {
      const fresh = m.files.filter((f) => !seen.has(f.id));
      for (const f of fresh) seen.add(f.id);
      const last = months[months.length - 1];
      if (last && last.key === m.key) last.files.push(...fresh);
      else months.push({ key: m.key, label: m.label, count: counts[m.key] ?? m.files.length, files: [...fresh] });
      files.push(...fresh);
    }
  }
  const lastPage = pages[pages.length - 1];
  const hasMore = !!lastPage && lastPage.next_cursor != null;
  if (months.length > 0 && skippedBefore > 0) {
    months[0].offset = firstMonthOffset(months, counts, Math.floor(skippedBefore), hasMore, order);
  }
  return {
    months, files,
    total: first?.total ?? 0,
    loaded: Math.max(0, skippedBefore) + files.length,
    hasMore,
    canLock: first?.can_lock ?? false,
    canHide: first?.can_hide ?? false,
  };
}

/**
 * Where the window's first file sits inside its month, when the window starts
 * `skipped` files into the feed. Two exact routes, tried in order:
 *  - the month ENDS inside the window (another month follows it, or the feed
 *    ends): its start is its count minus the files the window holds;
 *  - otherwise the month runs past both ends of the window: the months before
 *    it in feed order hold `sum` files, so it starts `skipped - sum` in.
 * Without counts the feed position itself is the fallback: still a fixed
 * origin, so row boundaries stay put while pages come and go.
 */
function firstMonthOffset(
  months: MonthGroup[], counts: Record<string, number>, skipped: number, hasMore: boolean, order: "desc" | "asc",
): number {
  const m = months[0];
  const known = counts[m.key] !== undefined;
  let offset: number;
  if (known && (months.length > 1 || !hasMore)) {
    offset = m.count - m.files.length;
  } else if (known) {
    let before = 0;
    for (const [key, n] of Object.entries(counts)) {
      if (order === "desc" ? key > m.key : key < m.key) before += n;
    }
    offset = skipped - before;
  } else {
    offset = skipped;
  }
  return Math.min(skipped, Math.max(0, offset));
}

/** Pages before a library cursor: each page param links to the one before it. */
export function cursorDepth(cursor: { prev: unknown } | null | undefined): number {
  let n = 0;
  let c = cursor as { prev: unknown } | null | undefined;
  while (c && c.prev) {
    n++;
    c = c.prev as { prev: unknown };
  }
  return n;
}

/** "Jun 15, 2024" - the hover caption under a tile. */
export function formatItemDate(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toLocaleDateString(intlLocale("en-US"), { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

// ── Per-kind layout preference (grid vs. table) ─────────────

export type LibraryLayout = "grid" | "list";

export const LIBRARY_LAYOUT_KEY = "dosya_library_layout";

const LIBRARY_KINDS: LibraryKind[] = ["photos", "videos", "documents"];

/** Documents read better as a table from the first visit; photos and videos as a grid. */
export function defaultLayoutFor(kind: LibraryKind): LibraryLayout {
  return kind === "documents" ? "list" : "grid";
}

function defaultLayouts(): Record<LibraryKind, LibraryLayout> {
  return {
    photos: defaultLayoutFor("photos"),
    videos: defaultLayoutFor("videos"),
    documents: defaultLayoutFor("documents"),
  };
}

export function loadLibraryLayouts(): Record<LibraryKind, LibraryLayout> {
  const defaults = defaultLayouts();
  try {
    const saved = localStorage.getItem(LIBRARY_LAYOUT_KEY);
    if (!saved) return defaults;
    const parsed: unknown = JSON.parse(saved);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return defaults;
    const merged = { ...defaults };
    const record = parsed as Record<string, unknown>;
    for (const kind of LIBRARY_KINDS) {
      const value = record[kind];
      if (value === "grid" || value === "list") merged[kind] = value;
    }
    return merged;
  } catch {
    return defaults;
  }
}

export function saveLibraryLayout(kind: LibraryKind, layout: LibraryLayout): void {
  const current = loadLibraryLayouts();
  current[kind] = layout;
  try {
    localStorage.setItem(LIBRARY_LAYOUT_KEY, JSON.stringify(current));
  } catch {
    // Private windows, a full storage quota, or a locked-down environment
    // can all make this throw. The caller's in-memory UI state has already
    // moved on, so losing the persisted preference is fine - crashing the
    // page over it is not.
  }
}
