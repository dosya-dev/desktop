/** Shapes shared by main, the preload and the Upload screen. Types only: no imports. */

export interface ShellFile {
  token: string;
  name: string;
  size: number;
  lastModified: number;
  type: string;
  /** Folder path relative to what was dropped; "" for a loose file. */
  path: string;
}

export interface ShellBatch {
  id: string;
  files: ShellFile[];
  /** Every directory walked, including empty ones (relative, "/" separated). */
  dirs: string[];
  hadDirectory: boolean;
  skipped: number;
  /** What could not be read, by its path in what was handed over. */
  unreadable: string[];
}

/** An item in the dosya drive or a synced folder that File Explorer asked to share. */
export interface ShellShareItem {
  workspaceId: string;
  kind: "file" | "folder";
  id: string;
  name: string;
}

/** A finished batch on the Upload screen (the upload-finished notification). */
export interface UploadFinishedInfo {
  workspaceId: string;
  fileIds: string[];
  names: string[];
}
