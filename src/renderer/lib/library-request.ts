import { intlLocale, tl } from "./locale-state.ts";
import type { MessageKey } from "../../i18n/keys.ts";
// Ported from apps/web/src/lib/library-request.ts - keep in sync with the web copy.
// No `@/` imports here on purpose: `npm run test:unit` runs this file under
// plain `node --test`, which cannot resolve path aliases.

export const LIBRARY_PAGE_SIZE = 60;
export const LIBRARY_QUERY_ROOT = "library";

export type LibraryKind = "photos" | "videos" | "documents";
export type LibrarySort = "taken_desc" | "taken_asc" | "uploaded_desc";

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
}

export interface LibraryPage {
  ok: boolean;
  kind?: LibraryKind;
  months: { key: string; label: string; files: LibraryItem[] }[];
  next_cursor: string | null;
  counts?: Record<string, number>;
  total?: number;
  can_lock?: boolean;
  can_hide?: boolean;
}

export interface LibraryView {
  workspaceId: string;
  kind: LibraryKind;
  sort: LibrarySort;
  q: string;
}

export function libraryQueryKey(view: LibraryView) {
  return [LIBRARY_QUERY_ROOT, view.workspaceId, view.kind, view.sort, view.q] as const;
}

export function libraryRequestPath(view: LibraryView, cursor: string | null): string {
  const params = new URLSearchParams({
    workspace_id: view.workspaceId,
    kind: view.kind,
    limit: String(LIBRARY_PAGE_SIZE),
    sort: view.sort,
  });
  if (view.q) params.set("q", view.q);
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
