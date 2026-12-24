/**
 * Names near the longest a disk can hold. The server takes file names of up to
 * 255 characters. macOS and Windows hold 255 characters as well, Linux and many
 * network drives 255 bytes. So a name that gets longer on the way (a download in
 * progress, a conflict copy) may not fit any more, and only the disk can tell.
 */
import { createHash } from "crypto";
import { lstatSync } from "fs";
import { lstat } from "fs/promises";
import { basename, join } from "path";
import { NameTooLongError } from "./filesystem-safety";
import { longPath } from "./paths";

/** Nothing takes a longer name. Checked here because Windows answers "not found" for one. */
const MAX_NAME_LENGTH = 255;

const isTooLong = (err: unknown): boolean => (err as NodeJS.ErrnoException | null)?.code === "ENAMETOOLONG";

/** Whether the disk can hold a file called `name` in `dir`. */
export function diskTakesName(dir: string, name: string): boolean {
  if (name.length > MAX_NAME_LENGTH) return false;
  try {
    lstatSync(longPath(join(dir, name)));
  } catch (err) {
    return !isTooLong(err);
  }
  return true;
}

/**
 * Where a download is written until it is complete. The same file gets the same
 * name every time, which is how an interrupted download finds its first part
 * again, and the ending is what the clean-up and the ignore rules go by. A name
 * without room for the ending gets a short one made from it.
 */
export async function downloadTempPath(localPath: string): Promise<string> {
  /** With its companion, the resume data, whose name is the longest. */
  const fits = async (tempPath: string): Promise<boolean> => {
    const longest = `${tempPath}.meta`;
    return basename(longest).length <= MAX_NAME_LENGTH && !(await lstat(longest).then(() => false, isTooLong));
  };
  const usual = `${localPath}.dosya-sync-tmp`;
  if (await fits(usual)) return usual;
  const name = basename(localPath);
  const short = createHash("sha256").update(name).digest("hex").slice(0, 16);
  const other = `${localPath.slice(0, localPath.length - name.length)}.${short}.dosya-sync-tmp`;
  if (await fits(other)) return other;
  throw new NameTooLongError(localPath, name);
}
