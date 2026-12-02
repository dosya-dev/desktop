/**
 * The engine's unresolved conflicts, indexed by id and by (pair, local path).
 *
 * This was a plain array: raiseConflict scanned it for a duplicate on every
 * report (the reconciler re-reports the same conflict every poll) and
 * resolveConflict found and spliced by id, so a bulk resolve of N conflicts
 * did O(N^2) work. Map keeps insertion order, which is the order the Issues
 * page lists them in, so the listing is unchanged.
 *
 * Pure and dependency-free (type-only import) so `node --test` can load it.
 */
import type { SyncConflict } from "./types";

const keyOf = (pairId: string, localPath: string): string => `${pairId}\0${localPath}`;

export class ConflictStore {
  private byId = new Map<string, SyncConflict>();
  private byPath = new Map<string, string>();
  private snapshot: SyncConflict[] | null = null;

  get size(): number {
    return this.byId.size;
  }

  /** Whether a conflict for this pair and local path is already listed. */
  hasPath(pairId: string, localPath: string): boolean {
    return this.byPath.has(keyOf(pairId, localPath));
  }

  get(id: string): SyncConflict | undefined {
    return this.byId.get(id);
  }

  /** Add at the end. A second conflict for a listed path replaces nothing and is ignored. */
  add(conflict: SyncConflict): boolean {
    const key = keyOf(conflict.pairId, conflict.localPath);
    if (this.byPath.has(key) || this.byId.has(conflict.id)) return false;
    this.byId.set(conflict.id, conflict);
    this.byPath.set(key, conflict.id);
    this.snapshot = null;
    return true;
  }

  remove(id: string): SyncConflict | undefined {
    const c = this.byId.get(id);
    if (!c) return undefined;
    this.byId.delete(id);
    const key = keyOf(c.pairId, c.localPath);
    if (this.byPath.get(key) === id) this.byPath.delete(key);
    this.snapshot = null;
    return c;
  }

  removePair(pairId: string): void {
    for (const c of [...this.byId.values()]) if (c.pairId === pairId) this.remove(c.id);
  }

  clear(): void {
    this.byId.clear();
    this.byPath.clear();
    this.snapshot = null;
  }

  /** Every conflict in insertion order. Cached until the next change; do not mutate. */
  list(): readonly SyncConflict[] {
    return (this.snapshot ??= [...this.byId.values()]);
  }
}
