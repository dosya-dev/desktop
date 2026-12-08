/**
 * The shapes the "Keep on this Mac" IPC channels carry (music-cache.ts in
 * main, the musicKeep* bridge in preload). No imports, so the renderer's
 * project can type the bridge without pulling in node:fs.
 */
export interface KeepItem {
  fileId: string;
  /** The file's version, or null when the caller does not know it (Music item rows carry none). */
  version: number | null;
  /** The file's extension, used for the name on disk and the Content-Type it is served with. */
  ext: string | null;
  /** What "On this Mac" shows and plays from. */
  name?: string;
  title?: string;
  artist?: string | null;
  durationMs?: number | null;
  /** The workspace the song belongs to, so "On this Mac" lists only the open workspace's songs. */
  workspaceId?: string | null;
}

export interface KeepResult {
  kept: number;
  failed: number;
  /** One code per kind of failure: not_signed_in, invalid, network, disk_full, not_found, http_<status>, cancelled. */
  errors: string[];
}

export interface KeptSong {
  fileId: string;
  version: number;
  bytes: number;
  ext: string;
  name: string;
  title: string;
  artist: string | null;
  durationMs: number | null;
  keptAt: number;
  workspaceId: string | null;
}
