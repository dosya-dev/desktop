import { closeSync, constants as fsConstants, createReadStream, fstatSync, openSync, type BigIntStats, type Stats } from "node:fs";
import { lstat, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { PassThrough, type Readable } from "node:stream";
import { prepareSafeSyncPath } from "./filesystem-safety";
import { longPath } from "./paths";

/**
 * Upload sources bound to the file the engine checked, not to a path
 * (bounty report 2026-12-18, ct_nlNn, desktop twin of the CLI fix).
 *
 * The engine checked a path for symlinks, then waited on the network
 * (delta probe, upload/init, the presigned manifest) and opened the path
 * again for every read. Anyone who could rename a folder inside the sync
 * root swapped it for a symlink during that wait, and the bytes of a file
 * outside the root were uploaded as the signed-in user. The small-file
 * door checked only the last path component.
 *
 * pinUploadSource runs before the first network call: it opens the file
 * (never following a link at the last component), walks the path inside
 * the root refusing any symlink or junction (prepareSafeSyncPath), and
 * requires the walked path to be the opened file. Every later read of a
 * pinned path (sourceReadStream, sourceStat) opens it again and must find
 * that same device and inode, reading only through the descriptor it
 * checked; a swapped folder makes the open land on another file, which is
 * refused.
 *
 * A path that was never pinned (scans, downloads, tests) reads as before.
 */

export interface SourceIdentity { dev: bigint; ino: bigint }

/** The file at a pinned path is no longer the one the engine checked. */
export class SourceMovedError extends Error {
  readonly code = "SOURCE_MOVED";
  constructor(path: string, why: string) {
    super(`Refused to read "${path}": ${why}. The file was replaced, or a folder in its path was moved; nothing was uploaded from it. It is checked again on the next sync.`);
    this.name = "SourceMovedError";
  }
}

interface Pin { identity: SourceIdentity | null; why: string }
const pins = new Map<string, Pin>();

function keyOf(p: string): string {
  return resolve(p.startsWith("\\\\?\\") ? p.slice(4) : p);
}

/** A handle for unpinSource: only the pin that was set is removed. */
export interface PinToken { key: string; pin: Pin }

export function unpinSource(token: PinToken | null | undefined): void {
  if (token && pins.get(token.key) === token.pin) pins.delete(token.key);
}

function setPin(absPath: string, pin: Pin): PinToken {
  const key = keyOf(absPath);
  pins.set(key, pin);
  return { key, pin };
}

function identityOfFd(fd: number): BigIntStats {
  return fstatSync(fd, { bigint: true });
}

/**
 * Pin `relPath` (at `absPath`) inside `syncRoot` for upload. Never throws:
 * a path that fails is pinned as refused, so every read of it fails with
 * the reason (and the engine's ordinary upload error handling records it).
 */
export async function pinUploadSource(syncRoot: string, relPath: string, absPath: string): Promise<PinToken> {
  let opened: BigIntStats;
  try {
    const fd = openSync(longPath(absPath), fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try { opened = identityOfFd(fd); } finally { closeSync(fd); }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return setPin(absPath, { identity: null, why: code === "ELOOP" ? "it is a symbolic link" : (err as Error).message });
  }
  if (!opened.isFile()) return setPin(absPath, { identity: null, why: "it is not a regular file" });
  try {
    const walked = await prepareSafeSyncPath(syncRoot, relPath, { kind: "file", createParents: false });
    const st = await lstat(longPath(walked), { bigint: true });
    if (!st.isFile() || st.dev !== opened.dev || st.ino !== opened.ino) {
      return setPin(absPath, { identity: null, why: "it changed while it was being checked" });
    }
  } catch (err) {
    return setPin(absPath, { identity: null, why: (err as Error).message });
  }
  return setPin(absPath, { identity: { dev: opened.dev, ino: opened.ino }, why: "" });
}

export function isPinnedSource(path: string): boolean {
  return pins.has(keyOf(path));
}

/** Open a pinned path and prove it is the pinned file; null when not pinned. */
function openPinned(path: string): { fd: number; st: BigIntStats } | null {
  const pin = pins.get(keyOf(path));
  if (!pin) return null;
  if (!pin.identity) throw new SourceMovedError(path, pin.why);
  let fd: number;
  try {
    fd = openSync(longPath(path), fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ELOOP") throw new SourceMovedError(path, "it is now a symbolic link");
    throw err;
  }
  let st: BigIntStats;
  try {
    st = identityOfFd(fd);
  } catch (err) {
    closeSync(fd);
    throw err;
  }
  if (!st.isFile() || st.dev !== pin.identity.dev || st.ino !== pin.identity.ino) {
    closeSync(fd);
    throw new SourceMovedError(path, "it is no longer the file that was found inside the sync folder");
  }
  return { fd, st };
}

/**
 * createReadStream for an upload source: through the checked descriptor
 * when the path is pinned. A refusal arrives as the stream's "error" event
 * (on the next tick), like any other read error.
 */
export function sourceReadStream(path: string, opts: { start?: number; end?: number } = {}): Readable {
  let opened: { fd: number; st: BigIntStats } | null;
  try {
    opened = openPinned(path);
  } catch (err) {
    const failed = new PassThrough();
    process.nextTick(() => failed.destroy(err as Error));
    return failed;
  }
  if (!opened) return createReadStream(longPath(path), opts);
  return createReadStream(longPath(path), { ...opts, fd: opened.fd, autoClose: true });
}

/** stat for an upload source: through the checked descriptor when pinned. */
export async function sourceStat(path: string): Promise<Stats> {
  const opened = openPinned(path);
  if (!opened) return stat(longPath(path));
  try {
    return fstatSync(opened.fd);
  } finally {
    closeSync(opened.fd);
  }
}
