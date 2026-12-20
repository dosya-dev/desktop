import { realpathSync } from "fs";
import { resolve } from "path";
import { sensitiveRootReason } from "./sensitive-path.ts";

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
  const abs = resolve(root);
  const given = sensitiveRootReason(abs);
  if (given) return given;
  let real: string;
  try { real = realpathSync.native(abs); } catch { return null; }
  return real === abs ? null : sensitiveRootReason(real);
}
