// Ported from apps/web/src/lib/album-layout.ts - keep in sync with the web copy.
/** Album layouts: how an album looks. Mirrors apps/api/src/lib/album/layout.ts. */
export const ALBUM_LAYOUTS = ['gallery', 'trip', 'story', 'board'] as const;
export type AlbumLayout = (typeof ALBUM_LAYOUTS)[number];

/** Unknown or missing (an older API response) renders as a Gallery. */
export function layoutOf(row: { layout?: string | null }): AlbumLayout {
  const v = row.layout;
  return (ALBUM_LAYOUTS as readonly string[]).includes(v ?? '') ? (v as AlbumLayout) : 'gallery';
}

/** The Story day a photo belongs to: the UTC date (YYYY-MM-DD) of `takenAt`, unix seconds. Same as the API. */
export function storyDayKey(takenAt: number): string {
  return new Date(takenAt * 1000).toISOString().slice(0, 10);
}
