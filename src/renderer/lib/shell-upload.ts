/**
 * Files handed over from File Explorer ("Upload to dosya", Send To), as the
 * Upload screen sees them. Main keeps the paths; this side only holds tokens
 * and asks for byte ranges while an upload runs (main/win-shell/shell-upload.ts).
 */
import type { ShellBatch, ShellFile } from "../../main/win-shell/shell-upload-types";
import type { DroppedTree } from "./dropped-entries.ts";
// Relative `.ts` path: node --test loads this module without a bundler.
import { tl } from "./locale-state.ts";

type Reader = (token: string, start: number, end: number) => Promise<Uint8Array>;

/**
 * Stands in for a File on the Upload screen: the fields it reads (name, size,
 * type, lastModified) and slice(), which fetches the range from main. The
 * queue and the uploader touch nothing else (upload-in-parts.ts takes any
 * UploadSource), so it is passed where a File is expected.
 */
export class ShellFileSource {
  readonly name: string;
  readonly size: number;
  readonly type: string;
  readonly lastModified: number;
  readonly webkitRelativePath = "";
  private readonly f: ShellFile;
  private readonly read: Reader;
  constructor(f: ShellFile, read: Reader) {
    this.f = f;
    this.read = read;
    this.name = f.name;
    this.size = f.size;
    this.type = f.type;
    this.lastModified = Math.round(f.lastModified);
  }
  async slice(start = 0, end = this.size): Promise<Blob> {
    try {
      const bytes = await this.read(this.f.token, start, end);
      return new Blob([bytes as BlobPart], { type: this.type });
    } catch {
      throw new Error(tl("common.error.uploadFailed"));
    }
  }
}

/** Every waiting batch as one tree for enqueueTree, plus the ids to release later. */
export function batchesToTree(batches: readonly ShellBatch[], read: Reader): { tree: DroppedTree; ids: string[] } {
  const dirs = new Set<string>();
  const tree: DroppedTree = { entries: [], dirs: [], hadDirectory: false, skipped: 0, unreadable: [] };
  for (const b of batches) {
    for (const f of b.files) tree.entries.push({ path: f.path, file: new ShellFileSource(f, read) as unknown as File });
    for (const d of b.dirs) dirs.add(d);
    tree.hadDirectory ||= b.hadDirectory;
    tree.skipped += b.skipped;
    tree.unreadable.push(...b.unreadable);
  }
  tree.dirs = [...dirs];
  return { tree, ids: batches.map((b) => b.id) };
}

/** Files waiting, counted the way the banner says it. */
export function batchFileCount(batches: readonly ShellBatch[]): number {
  return batches.reduce((n, b) => n + b.files.length, 0);
}
