import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { longPath } from "./sync/paths.ts";

/**
 * Saving something that arrives over a network under a name the user chose.
 *
 * The bytes go into a hidden file next to the chosen one, which only gets the
 * chosen name when it is complete. A download that breaks off therefore never
 * leaves a cut file that looks like the real one, and never costs the user the
 * older copy they were about to replace.
 *
 * Electron-free, so it is tested against real files and a real server.
 */

export interface SaveDeps {
  open?: (path: string, flags: string, mode?: number) => Promise<fsp.FileHandle>;
  rename?: (from: string, to: string) => Promise<void>;
  platform?: string;
  retryMs?: number;
}

export interface PendingSave {
  /** Append bytes. All of them, or a rejection. */
  write(bytes: Uint8Array): Promise<void>;
  /**
   * The file is complete: give it its name. `mark` gets the path to put the
   * "came from the internet" mark on, before the file can be found under its
   * name. Rejects, with everything as it was before, when that is not possible.
   */
  commit(mark?: (path: string) => Promise<unknown>): Promise<void>;
  /** Forget it: what was written goes, what was there stays. Safe to repeat. */
  discard(): Promise<void>;
}

/**
 * A build in a sandbox (Mac App Store, snap) may write the path the user chose
 * in the dialog and nothing next to it. These are the ways it is told so.
 */
const ONLY_THE_PATH_ITSELF = new Set(["EPERM", "EACCES", "EROFS"]);
/** Windows: somebody else (a virus scanner, a viewer) has the file open. */
const BUSY = new Set(["EPERM", "EACCES", "EBUSY"]);
/** Volumes that have no such thing as "flush to disk". */
const NO_SYNC = new Set(["EINVAL", "ENOTSUP", "ENOSYS", "EPERM"]);

const codeOf = (err: unknown): string => String((err as { code?: unknown } | null)?.code ?? "");

export async function beginSave(chosenPath: string, deps: SaveDeps = {}): Promise<PendingSave> {
  const open = deps.open ?? ((path, flags, mode) => fsp.open(path, flags, mode));
  const rename = deps.rename ?? fsp.rename;
  const platform = deps.platform ?? process.platform;

  // A rename would replace a link itself; the user means the file behind it.
  const isLink = await fsp.lstat(longPath(chosenPath)).then((s) => s.isSymbolicLink(), () => false);
  const target = isLink ? await fsp.realpath(chosenPath).catch(() => chosenPath) : chosenPath;
  const older = await fsp.stat(longPath(target)).catch(() => null);
  // A rename asks nobody whether the file it replaces is write-protected.
  if (older) await fsp.access(longPath(target), constants.W_OK);

  let handle: fsp.FileHandle;
  let settled = false;
  let undo: () => Promise<void>;
  let finish: (mark?: (path: string) => Promise<unknown>) => Promise<void>;

  // The name says to sync (`.dosya-sync-`) and to the Windows drive
  // (`.partial`) that this is not a file of the user's.
  const temp = join(dirname(target), `.dosya-sync-${randomBytes(8).toString("hex")}.partial`);
  try {
    // Only a plain file can be swapped for another one.
    if (older && !older.isFile()) throw Object.assign(new Error("not a file"), { code: "EPERM" });
    handle = await open(longPath(temp), "wx", older ? older.mode & 0o777 : undefined);
    undo = () => fsp.rm(longPath(temp), { force: true });
    finish = async (mark) => {
      // The mode given to open() goes through the umask.
      if (older) await fsp.chmod(longPath(temp), older.mode & 0o777).catch(() => {});
      await mark?.(temp);
      for (let tries = 1; ; tries++) {
        try {
          await rename(longPath(temp), longPath(target));
          return;
        } catch (err) {
          if (platform !== "win32" || !BUSY.has(codeOf(err)) || tries >= 6) throw err;
          await new Promise((r) => setTimeout(r, (deps.retryMs ?? 100) * tries));
        }
      }
    };
  } catch (err) {
    if (!ONLY_THE_PATH_ITSELF.has(codeOf(err))) throw err;
    // Written in place, so the older copy is set aside first. When there is no
    // room for that, nothing has been touched yet and the save is refused.
    let keep: string | null = null;
    if (older?.isFile() && older.size > 0) {
      keep = join(await fsp.mkdtemp(join(tmpdir(), "dosya-save-")), basename(target));
      try {
        await fsp.copyFile(longPath(target), longPath(keep), constants.COPYFILE_FICLONE);
      } catch (copyErr) {
        await fsp.rm(dirname(keep), { recursive: true, force: true }).catch(() => {});
        throw copyErr;
      }
    }
    const forget = async () => { if (keep) await fsp.rm(dirname(keep), { recursive: true, force: true }).catch(() => {}); };
    try {
      handle = await open(longPath(target), "w");
    } catch (openErr) {
      await forget();
      throw openErr;
    }
    undo = async () => {
      // If the older copy cannot be put back, it stays where it was set aside.
      if (keep) await fsp.copyFile(longPath(keep), longPath(target));
      else if (older?.isFile()) await fsp.truncate(longPath(target));
      else if (!older) await fsp.rm(longPath(target), { force: true });
      await forget();
    };
    finish = async (mark) => {
      await mark?.(target);
      await forget();
    };
  }

  const discard = async () => {
    if (settled) return;
    settled = true;
    await handle.close().catch(() => {});
    await undo().catch(() => {});
  };

  return {
    discard,
    // writeFile on a handle goes on from where the last one stopped, and
    // repeats short writes until everything is on disk.
    write: (bytes) => handle.writeFile(bytes),
    async commit(mark) {
      try {
        // Some volumes only say that they are full when they are asked to flush.
        await handle.sync().catch((err: unknown) => { if (!NO_SYNC.has(codeOf(err))) throw err; });
        await handle.close();
        await finish(mark);
        settled = true;
      } catch (err) {
        await discard();
        throw err;
      }
    },
  };
}

const running = new Map<AbortController, Promise<void>>();

/** How many downloads are being written right now. */
export const runningDownloads = (): number => running.size;

/**
 * Fetch with `get` and save under `path`. Nothing is created before `get` has
 * answered, so a refused request leaves no trace.
 */
export function saveDownload(
  path: string,
  get: (signal: AbortSignal) => Promise<Response>,
  mark: (path: string) => Promise<unknown>,
  deps: SaveDeps = {},
): Promise<void> {
  const stop = new AbortController();
  const work = (async () => {
    const res = await get(stop.signal);
    const save = await beginSave(path, deps).catch(async (err: unknown) => {
      await res.body?.cancel().catch(() => {});
      throw err;
    });
    try {
      // The body rejects when the connection breaks, and when `stop` fires.
      for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) await save.write(chunk);
      stop.signal.throwIfAborted();
      await save.commit(mark);
    } catch (err) {
      await save.discard();
      throw err;
    }
  })();
  running.set(stop, work);
  const done = () => { running.delete(stop); };
  work.then(done, done);
  return work;
}

/** Stop every running download and remove what it had written - used at shutdown. */
export async function abortAllDownloads(): Promise<void> {
  const all = [...running];
  for (const [stop] of all) stop.abort();
  await Promise.allSettled(all.map(([, work]) => work));
}
