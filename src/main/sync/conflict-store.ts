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
  /** Ids of conflicts to ask about again once the local file was saved again. */
  private untilSaved = new Set<string>();
  private snapshot: SyncConflict[] | null = null;

  get size(): number {
    return this.byId.size;
  }

  /** Whether a conflict for this pair and local path is already listed. */
  hasPath(pairId: string, localPath: string): boolean {
    return this.byPath.has(keyOf(pairId, localPath));
  }

  /** The conflict listed for this pair and local path. */
  atPath(pairId: string, localPath: string): SyncConflict | undefined {
    return this.byId.get(this.byPath.get(keyOf(pairId, localPath)) ?? "");
  }

  get(id: string): SyncConflict | undefined {
    return this.byId.get(id);
  }

  /** Let a later conflict for the same path replace this one if the local file was saved in between. */
  askAgainOnceSaved(id: string): void {
    if (this.byId.has(id)) this.untilSaved.add(id);
  }

  /** Add at the end. A second conflict for a listed path replaces nothing and is ignored (see askAgainOnceSaved). */
  add(conflict: SyncConflict): boolean {
    const key = keyOf(conflict.pairId, conflict.localPath);
    const listed = this.byId.get(this.byPath.get(key) ?? "");
    if (listed && this.untilSaved.has(listed.id)
        && (listed.localMtimeMs !== conflict.localMtimeMs || listed.localSizeBytes !== conflict.localSizeBytes)) {
      this.remove(listed.id);
    }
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
    this.untilSaved.delete(id);
    const key = keyOf(c.pairId, c.localPath);
    if (this.byPath.get(key) === id) this.byPath.delete(key);
    this.snapshot = null;
    return c;
  }

  /** The file is not at this path any more, so there is nothing left to ask about it there. */
  removePath(pairId: string, localPath: string): void {
    const id = this.byPath.get(keyOf(pairId, localPath));
    if (id !== undefined) this.remove(id);
  }

  removePair(pairId: string): void {
    for (const c of [...this.byId.values()]) if (c.pairId === pairId) this.remove(c.id);
  }

  clear(): void {
    this.byId.clear();
    this.byPath.clear();
    this.untilSaved.clear();
    this.snapshot = null;
  }

  /** Every conflict in insertion order. Cached until the next change; do not mutate. */
  list(): readonly SyncConflict[] {
    return (this.snapshot ??= [...this.byId.values()]);
  }
}
