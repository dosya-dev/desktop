/**
 * What a pull / pull-safe pass works on, from either listing holder.
 *
 * The pass (SyncEngine.handleRemoteChanges) visits every listed file whose
 * base row is missing or out of step (updated_at, size or path differ) and
 * downloads or renames it, refuses case-colliding names, and in pull mode
 * removes local copies of base rows the listing no longer has. Every other
 * listed file is a no-op for it. With the in-memory snapshot that meant
 * walking every listed file and reading its base row (twice), building every
 * path and every case group in memory, on every change. Over the SQLite store
 * (remote-store.ts) the same three sets come from indexed queries, so the JS
 * heap holds only what is acted on.
 *
 * Both holders give the same answers (pull-plan.test.ts); the in-memory one
 * stays for callers that hand the pass a plain snapshot.
 */

import { findCaseCollisions, type RemotePathRef } from "./case-collisions";
import { pathKey } from "./paths";
import type { ListedFile, RemoteListing, SqliteRemoteStore } from "./remote-store";
import type { SyncFileRecord } from "./types";

export interface PullBase {
  getFileById(remoteId: string): SyncFileRecord | undefined;
  iterFiles(): Iterable<SyncFileRecord>;
}

function isStore(listing: RemoteListing): listing is SqliteRemoteStore {
  return listing.listingKind === "sqlite";
}

/**
 * Case-colliding groups among the listed files with a resolved, not ignored
 * path (each group has two or more members).
 */
export function pullCollisions(
  listing: RemoteListing,
  isIgnored: (relPath: string) => boolean,
  foldsCase: boolean,
): RemotePathRef[][] {
  if (!isStore(listing)) {
    const refs: RemotePathRef[] = [];
    for (const f of listing.iterFiles()) {
      if (f.relPath !== null && !isIgnored(f.relPath)) refs.push({ remoteId: f.id, relPath: f.relPath });
    }
    return [...findCaseCollisions(refs, foldsCase).values()];
  }
  // The store's path_key folds exactly as findCaseCollisions does on this
  // disk (NFC, lower case where the disk folds), so its colliding keys are
  // the candidate groups; ignored members drop out as above.
  const groups: RemotePathRef[][] = [];
  for (const key of listing.collidingKeys()) {
    const members = listing.filesAtKey(key)
      .filter((f) => f.relPath !== null && !isIgnored(f.relPath))
      .map((f) => ({ remoteId: f.id, relPath: f.relPath! }));
    if (members.length > 1) groups.push(members);
  }
  return groups;
}

/**
 * Whether the server names a later change than the one this row knows. A rename is one too.
 *
 * Deliberately on updated_at, unlike the two-way planner's remoteContentChanged:
 * the pull passes read this as "look at the file again" (a rename, a restore),
 * and a pull pair never uploads, so the sync-flag echo that made two-way
 * fetch its own uploads back (audit S1) does not arise here.
 */
export function changedSince(f: ListedFile, row: SyncFileRecord): boolean {
  return f.updatedAt !== row.remoteUpdatedAt || f.sizeBytes !== row.remoteSizeBytes;
}

/**
 * The path is looked at as well: a renamed folder changes no file in it, and
 * a file renamed right after another change keeps the date it had.
 */
function isOutOfStep(f: ListedFile, row: SyncFileRecord | undefined): boolean {
  return !row || changedSince(f, row) || (f.relPath !== null && pathKey(f.relPath) !== pathKey(row.localPath));
}

/** Listed files the pass may have to download or rename, in listing order. */
export function* pullOutOfStep(listing: RemoteListing, base: PullBase): Iterable<ListedFile> {
  if (isStore(listing)) {
    yield* listing.filesOutOfStep();
    return;
  }
  for (const f of listing.iterFiles()) if (isOutOfStep(f, base.getFileById(f.id))) yield f;
}

/** Base rows whose remote id the listing no longer has. */
export function pullNotListed(listing: RemoteListing, base: PullBase): SyncFileRecord[] {
  if (isStore(listing)) return listing.baseNotListed();
  const missing: SyncFileRecord[] = [];
  for (const r of base.iterFiles()) if (!listing.hasFile(r.remoteId)) missing.push(r);
  return missing;
}

/**
 * A pull pass planned from the store's change set instead of the whole
 * listing: what changed since the last pass is the only thing that can have
 * fallen out of step, IF the last pass left everything else in step (it
 * finished, and no full listing landed since). The caller checks that and
 * runs the full selection otherwise (see SyncEngine.handleRemoteChanges).
 *
 *  - outOfStep: changed ids still listed whose base row is missing or out
 *    of step, in change order (pullOutOfStep's rule).
 *  - notListed: changed ids no longer listed that still have a base row.
 *  - collisions: case groups at the out-of-step files' keys only (a group
 *    elsewhere has nothing to download in this pass).
 */
export function pullDelta(
  store: SqliteRemoteStore,
  baseByIds: (ids: readonly string[]) => SyncFileRecord[],
  changedIds: readonly string[],
  isIgnored: (relPath: string) => boolean,
  pathKeyOf: (relPath: string) => string,
): { outOfStep: ListedFile[]; notListed: SyncFileRecord[]; collisions: RemotePathRef[][] } {
  const ids = [...new Set(changedIds)];
  const listed = new Map(store.listedByIds(ids).map((f) => [f.id, f] as const));
  const base = new Map(baseByIds(ids).map((r) => [r.remoteId, r] as const));
  const outOfStep: ListedFile[] = [];
  const notListed: SyncFileRecord[] = [];
  for (const id of ids) {
    const f = listed.get(id);
    const existing = base.get(id);
    if (!f) {
      if (existing) notListed.push(existing);
      continue;
    }
    if (isOutOfStep(f, existing)) outOfStep.push(f);
  }
  const keys = [...new Set(outOfStep.filter((f) => f.relPath !== null).map((f) => pathKeyOf(f.relPath!)))];
  const byKey = new Map<string, RemotePathRef[]>();
  for (const f of keys.length > 0 ? store.filesAtKeys(keys) : []) {
    if (f.relPath === null || isIgnored(f.relPath)) continue;
    const k = pathKeyOf(f.relPath);
    const list = byKey.get(k);
    const ref = { remoteId: f.id, relPath: f.relPath };
    if (list) list.push(ref); else byKey.set(k, [ref]);
  }
  const collisions = [...byKey.values()].filter((g) => g.length > 1);
  return { outOfStep, notListed, collisions };
}

/**
 * Base rows the listing no longer has, counted first: the pass checks the
 * mass-deletion valve on the count and reads the rows a page at a time only
 * once it passes, instead of materialising every lost row up front.
 */
export function pullNotListedCount(listing: RemoteListing, base: PullBase): number {
  if (isStore(listing)) return listing.baseNotListedCount();
  let n = 0;
  for (const r of base.iterFiles()) if (!listing.hasFile(r.remoteId)) n++;
  return n;
}

/** pullNotListed a page at a time (the store pages by base rowid). */
export function* pullNotListedPages(listing: RemoteListing, base: PullBase, pageSize = 1000): Iterable<SyncFileRecord[]> {
  if (!isStore(listing)) {
    const all = pullNotListed(listing, base);
    for (let i = 0; i < all.length; i += pageSize) yield all.slice(i, i + pageSize);
    return;
  }
  yield* listing.baseNotListedPages(pageSize);
}
