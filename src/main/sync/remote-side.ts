import type { RemotePathRef } from "./case-collisions";
import { isRemotePathIgnored, REMOTE_FOLDS_CASE, shouldIgnoreEntry } from "./ignore-rules";
import { pathKey } from "./paths";
import type { BaseView, RemoteFile, RemoteFolder, RemoteLookup } from "./planner";
import type { ListedFile, RemoteListing } from "./remote-store";
import type { RemoteFileInfo, SyncPair } from "./types";

/**
 * The remote side of a plan, derived from a listing: the decisions that used
 * to be made by building maps over every remote file (resolveRemotePaths,
 * dropIgnoredRemotePaths, findCaseCollisions, the planner's three maps) made
 * instead by lookups, so a listing held on disk is never copied into memory.
 *
 * The rules are the same ones, in the same order:
 *  1. A file's path comes from its folder chain. A file whose chain does not
 *     resolve keeps the base path of a file we have synced before ("placed",
 *     remote-paths.ts placeUnknownParents); one we have never seen is
 *     unresolved and waits for its folder.
 *  2. Paths the pair ignores are left out, files and folders alike.
 *  3. Files whose paths fold to one key are left out as a group and reported.
 *
 * What is still held in memory is proportional to folders (their paths), to
 * unresolved files and to colliding names - never to the file count.
 */
/** The listing reads the planner's view is built from. */
export type RemoteRowSource = Pick<RemoteListing, "getListed" | "pathFor" | "filesAtKey" | "iterFiles">;

export interface RemoteSide {
  /** The planner's view: resolved or placed, not ignored, not colliding. */
  lookup: RemoteLookup;
  /**
   * The same view over another source of the same rows (a window's cache of
   * what it already read), so the rules live in one place.
   */
  lookupOver(src: RemoteRowSource): RemoteLookup;
  /** Files whose folder is not listed and that we have never synced. */
  unresolved: RemoteFileInfo[];
  /** Groups of files whose paths fold to one key on this filesystem. */
  collisions: RemotePathRef[][];
  /** The keys of those groups. */
  collidedKeys: Set<string>;
  /** folderId -> path, ignored folders removed. */
  folderPathMap: Map<string, string>;
  /** path -> folderId, ignored folders removed (last listed wins, as the map did). */
  pathToRemoteFolder: Map<string, string>;
  /**
   * A file's path after rules 1 and 2 (undefined when unresolved or ignored).
   * Pass the listing's resolved path when already at hand to skip a lookup.
   */
  pathOf(remoteId: string, resolved?: string | null): string | undefined;
  /** True when rule 2 dropped this file. */
  isIgnoredFile(remoteId: string, resolved?: string | null): boolean;
  /** True when some file in the view (rules 1-2, collisions NOT removed) has exactly this path. */
  hasLivePath(relPath: string): boolean;
}

export function buildRemoteSide(pair: SyncPair, listing: RemoteListing, base: BaseView): RemoteSide {
  const ignored = remoteIgnoreTest(pair);

  // ── 1. unresolved files: placed at their base path, or waiting ──
  const placed = new Map<string, string>();
  const unresolved: RemoteFileInfo[] = [];
  for (const info of listing.unresolvedFiles()) {
    const stored = base.fileById(info.id);
    if (stored?.localPath) placed.set(info.id, stored.localPath);
    else unresolved.push(info);
  }

  // ── 2. folders, ignored ones removed ──
  const folderPathMap = new Map<string, string>();
  for (const [id, relPath] of listing.folderPaths()) {
    if (!ignored(relPath, true)) folderPathMap.set(id, relPath);
  }
  const pathToRemoteFolder = new Map<string, string>();
  for (const [id, relPath] of folderPathMap) pathToRemoteFolder.set(relPath, id);
  const foldersByKey = new Map<string, RemoteFolder>();
  for (const [relPath, id] of pathToRemoteFolder) {
    foldersByKey.set(pathKey(relPath), { remoteId: id, relPath, name: relPath.split("/").pop() ?? relPath, parentId: null });
  }

  // ── 3. collisions over resolved + placed, ignored removed ──
  const placedByKey = new Map<string, { remoteId: string; relPath: string }[]>();
  for (const [remoteId, relPath] of placed) {
    if (ignored(relPath, false)) continue;
    const key = pathKey(relPath);
    const list = placedByKey.get(key);
    if (list) list.push({ remoteId, relPath });
    else placedByKey.set(key, [{ remoteId, relPath }]);
  }
  const membersAt = (key: string): RemotePathRef[] => {
    const out: RemotePathRef[] = [];
    for (const f of listing.filesAtKey(key)) {
      if (f.relPath !== null && !ignored(f.relPath, false)) out.push({ remoteId: f.id, relPath: f.relPath });
    }
    for (const p of placedByKey.get(key) ?? []) out.push(p);
    return out;
  };
  const candidateKeys = new Set<string>(listing.collidingKeys());
  for (const key of placedByKey.keys()) candidateKeys.add(key);
  const collisions: RemotePathRef[][] = [];
  const collidedKeys = new Set<string>();
  for (const key of candidateKeys) {
    const members = membersAt(key);
    if (members.length < 2) continue;
    collisions.push(members);
    collidedKeys.add(key);
  }

  const pathOf = (remoteId: string, resolved?: string | null): string | undefined => {
    const relPath = resolved ?? placed.get(remoteId);
    if (relPath === undefined || relPath === null) return undefined;
    return ignored(relPath, false) ? undefined : relPath;
  };

  const toPlanner = (f: ListedFile, relPath: string): RemoteFile => ({
    remoteId: f.id,
    relPath,
    name: f.name,
    folderId: f.folderId,
    sizeBytes: f.sizeBytes,
    updatedAt: f.updatedAt,
    version: f.version,
  });
  /** Whether a path's key is one of the collision groups (no key work when there are none). */
  const collided = (relPath: string): boolean => collidedKeys.size > 0 && collidedKeys.has(pathKey(relPath));

  const lookupOver = (src: RemoteRowSource): RemoteLookup => ({
    fileById(remoteId) {
      const listed = src.getListed(remoteId);
      if (!listed) return undefined;
      const relPath = pathOf(remoteId, listed.relPath);
      if (relPath === undefined || collided(relPath)) return undefined;
      return toPlanner(listed, relPath);
    },
    hasFile(remoteId) {
      const listed = src.pathFor(remoteId);
      if (!listed) return false;
      const relPath = pathOf(remoteId, listed.relPath);
      return relPath !== undefined && !collided(relPath);
    },
    fileByPath(key) {
      if (collidedKeys.has(key)) return undefined;
      let hit: RemoteFile | undefined;
      for (const f of src.filesAtKey(key)) {
        const relPath = pathOf(f.id, f.relPath);
        if (relPath !== undefined) hit = toPlanner(f, relPath);
      }
      for (const p of placedByKey.get(key) ?? []) {
        const listed = src.getListed(p.remoteId);
        if (listed) hit = toPlanner(listed, p.relPath);
      }
      return hit;
    },
    folderByPath: (key) => foldersByKey.get(key),
    *files() {
      for (const f of src.iterFiles()) {
        const relPath = pathOf(f.id, f.relPath);
        if (relPath === undefined || collided(relPath)) continue;
        yield toPlanner(f, relPath);
      }
    },
    folders: () => foldersByKey.entries(),
  });
  const lookup = lookupOver(listing);

  return {
    lookup,
    lookupOver,
    unresolved,
    collisions,
    collidedKeys,
    folderPathMap,
    pathToRemoteFolder,
    pathOf: (remoteId, resolved) => {
      if (resolved !== undefined) return pathOf(remoteId, resolved);
      const listed = listing.getListed(remoteId);
      return listed ? pathOf(remoteId, listed.relPath) : undefined;
    },
    isIgnoredFile: (remoteId, resolved) => {
      let r = resolved;
      if (r === undefined) {
        const listed = listing.getListed(remoteId);
        if (!listed) return false;
        r = listed.relPath;
      }
      const relPath = r ?? placed.get(remoteId);
      return relPath !== undefined && relPath !== null && ignored(relPath, false);
    },
    hasLivePath: (relPath) => {
      const key = pathKey(relPath);
      for (const f of listing.filesAtKey(key)) {
        if (f.relPath === relPath && !ignored(relPath, false)) return true;
      }
      for (const p of placedByKey.get(key) ?? []) if (p.relPath === relPath) return true;
      return false;
    },
  };
}

/**
 * isRemotePathIgnored, memoized per folder. A path is ignored when any folder
 * on it is, or when its last segment is; the folder answers repeat for every
 * file in the folder, so they are kept (one entry per folder, not per file).
 * Odd paths (empty segments) go straight to isRemotePathIgnored, which drops
 * empty segments its own way.
 */
export function remoteIgnoreTest(pair: SyncPair): (relPath: string, isDir: boolean) => boolean {
  const patterns = pair.excludedPatterns;
  const root = pair.localPath.replace(/[\\/]+$/, "");
  const dirMemo = new Map<string, boolean>();
  const slow = (relPath: string, isDir: boolean) => isRemotePathIgnored(relPath, isDir, patterns, pair.localPath, REMOTE_FOLDS_CASE);
  const odd = (relPath: string) => relPath === "" || relPath.startsWith("/") || relPath.endsWith("/") || relPath.includes("//");
  const dirIgnored = (dirPath: string): boolean => {
    const memo = dirMemo.get(dirPath);
    if (memo !== undefined) return memo;
    const cut = dirPath.lastIndexOf("/");
    const result =
      (cut !== -1 && dirIgnored(dirPath.slice(0, cut))) ||
      shouldIgnoreEntry(dirPath.slice(cut + 1), true, patterns, `${root}/${dirPath}`, REMOTE_FOLDS_CASE);
    dirMemo.set(dirPath, result);
    return result;
  };
  return (relPath, isDir) => {
    if (odd(relPath)) return slow(relPath, isDir);
    if (isDir) return dirIgnored(relPath);
    const cut = relPath.lastIndexOf("/");
    if (cut !== -1 && dirIgnored(relPath.slice(0, cut))) return true;
    return shouldIgnoreEntry(relPath.slice(cut + 1), false, patterns, `${root}/${relPath}`, REMOTE_FOLDS_CASE);
  };
}
