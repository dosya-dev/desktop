/**
 * Is the sync root there and readable right now?
 *
 * An unplugged drive, a folder moved to the Trash or a permission flip all
 * make every tracked file look deleted. A plan made in that state, or a
 * server delete issued in it, removes the cloud copies of files that still
 * exist. Every planning cycle and every server delete asks this first.
 *
 * A leaf module (fs only) so node --test can load it.
 */
import { opendir, stat } from "fs/promises";
import { longPath } from "./paths.ts";

/** Thrown to stop a cycle (or a delete batch) when the root is unavailable. */
export class SyncRootUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncRootUnavailableError";
  }
}

/** null when the root is a readable directory, otherwise the user-facing reason. */
export async function syncRootProblem(root: string): Promise<string | null> {
  try {
    const s = await stat(longPath(root));
    if (!s.isDirectory()) return `Sync folder not found: ${root}`;
    const dir = await opendir(longPath(root));
    await dir.close();
    return null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "ENOENT" || code === "ENOTDIR"
      ? `Sync folder not found: ${root}`
      : `Sync folder could not be read: ${root}`;
  }
}
