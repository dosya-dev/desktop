import { readdirSync, realpathSync } from "fs";
import { homedir, userInfo } from "os";
import { join, resolve } from "path";
import { bareRepoMarkers, bareRepoReason, foldName, movesWithItsFolder, sensitiveDownloadPathReason, sensitiveRootReason, sensitiveStraddleReason, type BareRepoMarker } from "./sensitive-path.ts";

/**
 * Why a pair root counts as a sensitive location, judged on the path as
 * configured AND on where it really points. A root that was a plain folder
 * when the pair was added can later be replaced by a symlink or junction to
 * ~/.ssh (a shared volume, another local account, an edited config); the
 * sync walk follows the root, so the realpath is what the writes reach.
 * Checked on every write, never cached, so a swap after pairing is caught.
 * Mirrors the CLI's sensitiveRootLocation().
 */
export function sensitiveRootLocation(root: string): string | null {
  return firstReason(rootSpellings(root), sensitiveRootReason);
}

/**
 * Why writing the server's `relPath` under a pair root is sensitive, or null.
 * Judges the root, the path, and the place the two make together: a root of
 * `<repo>/.github` makes a plain `workflows/ci.yml` a live workflow.
 * `directory: true` judges a folder about to be created. Mirrors the CLI's
 * sensitiveSyncPathReason().
 */
export function sensitiveWriteReason(root: string, relPath: string, opts: { directory?: boolean } = {}): string | null {
  const roots = rootSpellings(root);
  return firstReason(roots, sensitiveRootReason)
    ?? sensitiveDownloadPathReason(relPath, opts)
    ?? firstReason(roots, (r) => sensitiveStraddleReason(r, relPath, opts))
    ?? bareRepoWriteReason(root, relPath, opts);
}

/**
 * Why writing `relPath` under `root` would complete, extend or change a bare
 * Git repository layout, or null. Judged against the disk: the markers a
 * folder holds already count, so the parts can arrive in different passes or
 * in any order and the completing write is still the one refused (see
 * bareRepoMarkers in ./sensitive-path.ts). A folder that holds all three on
 * disk takes no server write at all, so a config with a core.fsmonitor
 * command cannot be planted beside markers that are already there. Mirrors
 * the CLI's bareRepoWriteReason (sensitive-sync.ts).
 */
export function bareRepoWriteReason(root: string, relPath: string, opts: { directory?: boolean } = {}): string | null {
  const adds = bareRepoMarkers(relPath, opts);
  const names = relPath.split(/[\\/]+/).filter((s) => s.length > 0);
  for (let i = 0; i < names.length; i++) {
    const folder = names.slice(0, i).join("/");
    const markers = diskBareMarkers(join(root, ...names.slice(0, i)));
    for (const a of adds) if (a.folder === folder) markers.add(a.marker);
    if (markers.size === 3) return bareRepoReason(folder);
  }
  return null;
}

/** The bare-layout markers `dir` holds on disk. An empty refs/ still counts: Git only asks that it exists. */
function diskBareMarkers(dir: string): Set<BareRepoMarker> {
  const found = new Set<BareRepoMarker>();
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const e of entries) {
    const name = foldName(e.name);
    if (name === "head" && !e.isDirectory()) found.add("HEAD");
    else if (name === "objects" && e.isDirectory()) found.add("objects");
    else if (name === "refs" && e.isDirectory()) found.add("refs");
  }
  return found;
}

/**
 * Why following the server's rename of `fromPath` to `toPath` is refused, or
 * null. A sensitive file that only moves along with the folder around it may
 * go: it is here already. Mirrors the CLI's sensitiveMoveReason().
 */
export function sensitiveMoveReason(root: string, fromPath: string, toPath: string): string | null {
  const why = sensitiveWriteReason(root, toPath);
  if (why === null) return null;
  const homes = accountHomes().flatMap(rootSpellings);
  return rootSpellings(root).every((r) => movesWithItsFolder(r, fromPath, toPath, homes)) ? null : why;
}

/** The home folder from the environment, and the one the account has on record. */
function accountHomes(): string[] {
  try {
    return [homedir(), userInfo().homedir];
  } catch {
    return [homedir()]; // an account without an entry in the user database
  }
}

/** `root` as configured and, when that is a link or another spelling, as it is on disk. */
function rootSpellings(root: string): string[] {
  const abs = resolve(root);
  try {
    const real = realpathSync.native(abs);
    return real === abs ? [abs] : [abs, real];
  } catch {
    return [abs];
  }
}

function firstReason(roots: string[], judge: (root: string) => string | null): string | null {
  for (const root of roots) {
    const why = judge(root);
    if (why) return why;
  }
  return null;
}
