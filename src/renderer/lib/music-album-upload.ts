/**
 * Uploads into a music album's own folder, and the bookkeeping after: each
 * song is added to the album in the order the member picked it, even when a
 * later file finishes first, and a chosen cover image is saved as the
 * album's cover.
 *
 * Plain functions with no React, so the New album dialog can close (and the
 * page can move on to the album) while the files are still on their way.
 * The desktop app uploads through upload-in-parts directly (the web version
 * watches the web upload queue instead). Lessons from the phone version
 * (apps/mobile/src/music/albumUploads.ts): every pick owns a slot, and only
 * the resolved prefix of slots is ever added.
 */
import { ApiError } from "@/lib/api-client";
import { addItems, updateMusicList } from "@/lib/music-api";
import { uploadFileInParts } from "@/lib/upload-in-parts";
import { uploadTransport } from "@/lib/upload-transport";

/** Songs uploading at once; each upload already sends its parts in parallel. */
export const ALBUM_UPLOAD_CONCURRENCY = 2;

/**
 * Songs are added in pick order, but uploads finish in any order. Each pick
 * owns a slot that resolves to a file id or to null (failed). Only the
 * resolved PREFIX is flushed, so a song that finishes early waits for the
 * ones picked before it. Flushes run one after another.
 */
export function createOrderedAdder(count: number, add: (fileIds: string[]) => Promise<unknown>) {
  const slots: Array<string | null | undefined> = new Array(count).fill(undefined);
  let flushed = 0;
  let chain: Promise<void> = Promise.resolve();
  let addFailed = false;
  const flush = () => {
    const ids: string[] = [];
    while (flushed < count && slots[flushed] !== undefined) {
      const v = slots[flushed++];
      if (v) ids.push(v);
    }
    if (ids.length > 0) chain = chain.then(() => add(ids)).then(() => undefined, () => { addFailed = true; });
  };
  const set = (index: number, fileId: string | null) => {
    if (index < 0 || index >= count || slots[index] !== undefined) return;
    slots[index] = fileId;
  };
  return {
    resolve(index: number, fileId: string | null) {
      set(index, fileId);
      flush();
    },
    /** Resolves several slots, then flushes once: what is known up front goes in one batch, not one call per song. */
    resolveMany(entries: Array<[number, string | null]>) {
      for (const [i, id] of entries) set(i, id);
      flush();
    },
    /** Resolves once every flush started so far has finished. */
    idle: () => chain.then(() => ({ addFailed })),
  };
}

/** One song of a new album: already in Files (`fileId`) or a picked file that uploads (`file`). */
export interface AlbumPick {
  fileId?: string;
  file?: File;
}

export interface AlbumUploadResult {
  failedUploads: number;
  addFailed: boolean;
}

async function uploadOne(file: File, workspaceId: string, folderId: string): Promise<string | null> {
  try {
    const out = await uploadFileInParts(
      { file, fileName: file.name, mimeType: file.type || "application/octet-stream", workspaceId, folderId, lastModifiedMs: file.lastModified },
      uploadTransport,
    );
    return out.fileId ?? null;
  } catch {
    return null;
  }
}

/**
 * Uploads every picked file into `folderId` and adds every song (uploaded or
 * from Files) to the album in `picks` order. A failed upload leaves its slot
 * empty and the rest still go in. `onAdded` runs once after each batch lands
 * (a batch is every song that became addable at the same moment).
 */
export async function addAlbumSongs(o: {
  workspaceId: string;
  listId: string;
  folderId: string | null;
  picks: AlbumPick[];
  onAdded?: () => void;
}): Promise<AlbumUploadResult> {
  const { workspaceId, listId, folderId, picks } = o;
  const adder = createOrderedAdder(picks.length, async (ids) => {
    try { await addItems(workspaceId, listId, ids); } finally { o.onAdded?.(); }
  });
  const uploads: Array<{ index: number; file: File }> = [];
  const known: Array<[number, string | null]> = [];
  picks.forEach((p, i) => {
    if (p.fileId) known.push([i, p.fileId]);
    else if (p.file && folderId) uploads.push({ index: i, file: p.file });
    else known.push([i, null]);
  });
  // Songs from Files (and picks that cannot upload) are settled at once, so a leading run of them is one
  // addItems (chunked at 500 ids) and one refresh, not one request and one refetch per song.
  adder.resolveMany(known);
  let failedUploads = picks.filter((p) => !p.fileId && (!p.file || !folderId)).length;

  let next = 0;
  const worker = async () => {
    while (next < uploads.length) {
      const job = uploads[next++];
      const id = await uploadOne(job.file, workspaceId, folderId!);
      if (!id) failedUploads += 1;
      adder.resolve(job.index, id);
    }
  };
  await Promise.all(Array.from({ length: Math.min(ALBUM_UPLOAD_CONCURRENCY, uploads.length) }, worker));
  const { addFailed } = await adder.idle();
  return { failedUploads, addFailed };
}

export type CoverOutcome = "ok" | "upload_failed" | "not_image" | "save_failed";

/** Uploads one image into the album's folder and saves it as the album's cover. */
export async function uploadAlbumCover(o: { workspaceId: string; listId: string; folderId: string; file: File }): Promise<CoverOutcome> {
  const id = await uploadOne(o.file, o.workspaceId, o.folderId);
  if (!id) return "upload_failed";
  try {
    await updateMusicList(o.workspaceId, o.listId, { cover_file_id: id });
    return "ok";
  } catch (err) {
    if (err instanceof ApiError && err.data?.error === "cover_not_image") return "not_image";
    return "save_failed";
  }
}
