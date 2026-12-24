import { lstat, open, readdir } from "fs/promises";
import { basename, join } from "path";
import { randomUUID } from "crypto";
import { mimeForName } from "./mime.ts";
import type { ShellBatch } from "./shell-upload-types.ts";

export type { ShellBatch, ShellFile } from "./shell-upload-types.ts";

/**
 * Files handed to dosya from File Explorer ("Upload to dosya", Send To, the
 * jump list), waiting for the Upload screen.
 *
 * Main walks what arrived and gives each file an opaque token. The renderer
 * takes the batch, shows it, and only when the user presses Upload reads the
 * bytes - in ranges, by token, through shell-upload:read. A token is the only
 * way to read anything here: the renderer cannot name a path, so this is not
 * a general file-reading channel.
 */

/** Same cap as a drop onto the Upload screen (renderer/lib/dropped-entries.ts). */
export const MAX_SHELL_FILES = 2000;
/** The largest single read: one 50 MB single PUT is the biggest body the uploader sends. */
export const MAX_READ_BYTES = 64 * 1024 * 1024;

const JUNK = new Set(["desktop.ini", "thumbs.db", ".ds_store"]);

interface Grant {
  abs: string;
  size: number;
  batchId: string;
}

const grants = new Map<string, Grant>();
const pending: ShellBatch[] = [];

/** Walk the paths into one batch. Links are left out; what cannot be read is named. */
export async function buildShellBatch(paths: readonly string[]): Promise<ShellBatch> {
  const batch: ShellBatch = { id: randomUUID(), files: [], dirs: [], hadDirectory: false, skipped: 0, unreadable: [] };
  const addFile = (abs: string, size: number, mtime: number, rel: string) => {
    if (batch.files.length >= MAX_SHELL_FILES) {
      batch.skipped++;
      return;
    }
    const token = randomUUID();
    const name = basename(abs);
    grants.set(token, { abs, size, batchId: batch.id });
    batch.files.push({ token, name, size, lastModified: mtime, type: mimeForName(name), path: rel });
  };
  const walk = async (absDir: string, rel: string): Promise<void> => {
    batch.dirs.push(rel);
    let names: string[];
    try {
      names = await readdir(absDir);
    } catch {
      batch.unreadable.push(rel);
      return;
    }
    names.sort((a, b) => a.localeCompare(b));
    for (const n of names) {
      if (JUNK.has(n.toLowerCase())) continue;
      const abs = join(absDir, n);
      const st = await lstat(abs).catch(() => null);
      if (!st) batch.unreadable.push(`${rel}/${n}`);
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) await walk(abs, `${rel}/${n}`);
      else if (st.isFile()) addFile(abs, st.size, st.mtimeMs, rel);
    }
  };
  const seen = new Set<string>();
  for (const p of paths) {
    const key = p.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const st = await lstat(p).catch(() => null);
    if (!st) batch.unreadable.push(basename(p));
    if (!st || st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      batch.hadDirectory = true;
      await walk(p, basename(p));
    } else if (st.isFile() && !JUNK.has(basename(p).toLowerCase())) {
      addFile(p, st.size, st.mtimeMs, "");
    }
  }
  return batch;
}

export async function queueShellUpload(paths: readonly string[]): Promise<ShellBatch | null> {
  const batch = await buildShellBatch(paths);
  if (batch.files.length === 0 && batch.dirs.length === 0) return null;
  pending.push(batch);
  return batch;
}

/** The renderer takes every waiting batch at once, merged, oldest first. */
export function takeShellBatches(): ShellBatch[] {
  return pending.splice(0, pending.length);
}

/** The user dismissed or finished a batch: its tokens stop working. */
export function releaseShellBatch(batchId: string): void {
  for (const [token, g] of grants) if (g.batchId === batchId) grants.delete(token);
}

/**
 * Bytes [start, end) of a granted file. Refuses unknown tokens, ranges
 * outside the size the file had when granted, and anything over the cap.
 * A file that shrank since is read short and the upload fails cleanly.
 */
export async function readShellRange(token: unknown, start: unknown, end: unknown): Promise<Uint8Array> {
  if (typeof token !== "string") throw new Error("bad token");
  const g = grants.get(token);
  if (!g) throw new Error("This file is no longer available. Start the upload again from File Explorer.");
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) throw new Error("bad range");
  const s = start as number;
  const e = end as number;
  if (s < 0 || e < s || e > g.size || e - s > MAX_READ_BYTES) throw new Error("bad range");
  const fh = await open(g.abs, "r");
  try {
    const buf = new Uint8Array(e - s);
    let off = 0;
    while (off < buf.length) {
      const { bytesRead } = await fh.read(buf, off, buf.length - off, s + off);
      if (bytesRead === 0) break;
      off += bytesRead;
    }
    if (off !== buf.length) throw new Error("The file changed on disk while it was uploading.");
    return buf;
  } finally {
    await fh.close();
  }
}
