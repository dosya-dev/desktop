// Ported from apps/web/src/lib/id-chunks.ts - keep in sync with the web copy.
/**
 * The API takes at most 500 ids in one request (album items, archive,
 * create-with-photos). Bigger selections go out as consecutive requests of
 * at most this many.
 */
export const MAX_IDS_PER_REQUEST = 500;

/** `ids` cut into consecutive slices of at most `size`, order kept. Empty in, empty out. */
export function idChunks<T>(ids: readonly T[], size: number = MAX_IDS_PER_REQUEST): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}
