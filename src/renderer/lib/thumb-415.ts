/**
 * Tiles whose server thumbnail is known to answer 415 (the server will not
 * resize them: a passthrough format, or a photo too large for the Worker).
 *
 * Without this, every remount of such a tile (a scroll back up, a view
 * switch) spent two requests learning it again - the failed `<img>` and the
 * status probe - before reaching the locally made thumbnail. Remembering the
 * answer sends a remount straight to the local copy.
 *
 * A bounded LRU of small strings, per account: cleared at logout.
 * No imports, so the node:test suite can load it.
 */

const MAX_KEYS = 2_000;
const known = new Set<string>();

function keyOf(fileId: string, version: number | undefined, size: number): string {
  return `${fileId}:${version ?? 0}:${size}`;
}

export function rememberThumb415(fileId: string, version: number | undefined, size: number): void {
  const key = keyOf(fileId, version, size);
  known.delete(key);
  known.add(key);
  while (known.size > MAX_KEYS) known.delete(known.values().next().value as string);
}

export function isKnownThumb415(fileId: string, version: number | undefined, size: number): boolean {
  return known.has(keyOf(fileId, version, size));
}

/** Forget every remembered tile (logout). */
export function clearThumb415(): void {
  known.clear();
}

/** For tests. */
export function thumb415Size(): number {
  return known.size;
}
