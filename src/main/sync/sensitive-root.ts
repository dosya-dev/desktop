import { realpathSync } from "fs";
import { homedir, userInfo } from "os";
import { resolve } from "path";
import { movesWithItsFolder, sensitiveDownloadPathReason, sensitiveRootReason, sensitiveStraddleReason } from "./sensitive-path.ts";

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
    ?? firstReason(roots, (r) => sensitiveStraddleReason(r, relPath, opts));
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
