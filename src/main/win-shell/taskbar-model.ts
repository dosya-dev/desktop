/**
 * What the Windows taskbar button shows, worked out from plain data so it can
 * be tested without Electron. taskbar.ts applies it to the window.
 *
 * - Progress: bytes moving through sync plus the Upload screen's queue, as one
 *   bar. Indeterminate while something moves but no total is known yet.
 * - Overlay badge: the one state that needs the user's eye, in order of
 *   urgency: error (or needs attention), offline, paused, files that could
 *   not be synced. Nothing when fine. The order is that of the tray's summary.
 * - Jump list: fixed tasks plus one entry per synced folder.
 */

export type PairStatus =
  | "idle"
  | "syncing"
  | "paused"
  | "error"
  | "rate-limited"
  | "offline"
  | "needs-confirmation"
  | "needs-permission"
  | string;

export interface TaskbarSyncInput {
  globalPaused: boolean;
  pairs: { pairId: string; status: PairStatus; localPath: string; workspaceName: string; remoteFolderName: string }[];
  activeTransfers: { bytesTotal: number; bytesTransferred: number }[];
  fileErrorCount: number;
}

/** The Upload screen's queue, as it last reported it; null when idle. */
export interface UploadProgressInput {
  bytesTotal: number;
  bytesDone: number;
}

export type ProgressMode = "none" | "normal" | "indeterminate" | "paused" | "error";

export interface TaskbarProgress {
  mode: ProgressMode;
  /** 0..1, meaningful for "normal" and "paused". */
  value: number;
}

export type OverlayKind = "error" | "offline" | "paused" | null;

const ATTENTION: ReadonlySet<string> = new Set(["error", "needs-confirmation", "needs-permission"]);

export function taskbarOverlay(sync: TaskbarSyncInput | null): OverlayKind {
  if (!sync || sync.pairs.length === 0) return null;
  if (sync.pairs.some((p) => ATTENTION.has(p.status))) return "error";
  if (sync.pairs.some((p) => p.status === "offline")) return "offline";
  if (sync.globalPaused || sync.pairs.every((p) => p.status === "paused")) return "paused";
  if (sync.fileErrorCount > 0) return "error";
  return null;
}

export function taskbarProgress(sync: TaskbarSyncInput | null, upload: UploadProgressInput | null): TaskbarProgress {
  let total = 0;
  let done = 0;
  let moving = false;
  for (const t of sync?.activeTransfers ?? []) {
    moving = true;
    if (t.bytesTotal > 0) {
      total += t.bytesTotal;
      done += Math.min(t.bytesTransferred, t.bytesTotal);
    }
  }
  if (upload && upload.bytesTotal > 0 && upload.bytesDone < upload.bytesTotal) {
    moving = true;
    total += upload.bytesTotal;
    done += Math.max(0, Math.min(upload.bytesDone, upload.bytesTotal));
  }
  const syncing = !!sync?.pairs.some((p) => p.status === "syncing");
  if (!moving) {
    // Scanning or planning with nothing on the wire yet: show that it is busy.
    return syncing ? { mode: "indeterminate", value: 0 } : { mode: "none", value: 0 };
  }
  if (total <= 0) return { mode: "indeterminate", value: 0 };
  const value = Math.max(0, Math.min(1, done / total));
  return { mode: sync?.globalPaused ? "paused" : "normal", value };
}

/** Command-line flags the jump list, the Explorer menu and Send To launch with. */
export const ARG_UPLOAD = "--dosya-upload";
export const ARG_SYNC = "--dosya-sync";
export const ARG_TASK = "--dosya-task";
/** A UTF-8 file of paths, one per line: the Windows 11 menu uses it for selections too long for a command line. */
export const ARG_UPLOAD_LIST = "--dosya-upload-list";
/** One item inside a dosya folder (the drive or a synced folder): open its Share dialog. */
export const ARG_SHARE = "--dosya-share";
/** One item inside a dosya folder: make a link with the workspace defaults and copy it. */
export const ARG_COPY_LINK = "--dosya-copy-link";

export type ShellTask = "upload" | "pause-sync" | "resume-sync" | "open-sync";
const TASKS: ReadonlySet<string> = new Set<ShellTask>(["upload", "pause-sync", "resume-sync", "open-sync"]);

export interface ShellRequest {
  /** Files and folders to offer on the Upload screen. */
  upload: string[];
  /** A list file of more paths to offer (ARG_UPLOAD_LIST). */
  uploadList: string | null;
  /** A folder to set up as a sync pair. */
  sync: string | null;
  /** An item already in dosya to share (ARG_SHARE) or copy a link to (ARG_COPY_LINK). */
  share: string | null;
  copyLink: string | null;
  task: ShellTask | null;
}

/**
 * Read a launch's argv for our flags. Everything after --dosya-upload is a
 * path (Send To appends the selection there, and the Explorer verb passes
 * "%1"). Flags only ever come from a local launch: a dosya:// link, which any
 * web page can open, never reaches here, so nothing in a link can name a file
 * to upload. Paths are only offered on the Upload screen, never sent unasked.
 */
export function parseShellArgs(argv: readonly string[]): ShellRequest {
  const req: ShellRequest = { upload: [], uploadList: null, sync: null, share: null, copyLink: null, task: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === ARG_UPLOAD) {
      for (let j = i + 1; j < argv.length; j++) {
        if (argv[j].startsWith("--")) break;
        req.upload.push(argv[j]);
        i = j;
      }
    } else if (a === ARG_UPLOAD_LIST && i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
      req.uploadList = argv[++i];
    } else if (a === ARG_SYNC && i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
      req.sync = argv[++i];
    } else if (a === ARG_SHARE && i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
      req.share = argv[++i];
    } else if (a === ARG_COPY_LINK && i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
      req.copyLink = argv[++i];
    } else if (a.startsWith(`${ARG_TASK}=`)) {
      const v = a.slice(ARG_TASK.length + 1);
      if (TASKS.has(v)) req.task = v as ShellTask;
    }
  }
  return req;
}

export function isEmptyRequest(r: ShellRequest): boolean {
  return r.upload.length === 0 && r.uploadList === null && r.sync === null && r.share === null && r.copyLink === null && r.task === null;
}

export interface JumpListText {
  tasksTitle: string;
  upload: string;
  pause: string;
  resume: string;
  foldersTitle: string;
  folderLabel: (pair: { workspaceName: string; remoteFolderName: string; localPath: string }) => string;
}

export interface JumpTask {
  title: string;
  description: string;
  program: string;
  args: string;
  iconPath: string;
  iconIndex: number;
}

export interface JumpCategory {
  type: "tasks" | "custom";
  name?: string;
  items: JumpTask[];
}

/** Windows caps a jump list; past a handful of folders it stops being a shortcut. */
export const MAX_JUMP_FOLDERS = 8;

export function buildJumpList(
  sync: TaskbarSyncInput | null,
  exePath: string,
  explorerPath: string,
  text: JumpListText,
): JumpCategory[] {
  const task = (title: string, args: string): JumpTask => ({
    title, description: title, program: exePath, args, iconPath: exePath, iconIndex: 0,
  });
  const tasks: JumpTask[] = [task(text.upload, `${ARG_TASK}=upload`)];
  if (sync && sync.pairs.length > 0) {
    tasks.push(sync.globalPaused ? task(text.resume, `${ARG_TASK}=resume-sync`) : task(text.pause, `${ARG_TASK}=pause-sync`));
  }
  const out: JumpCategory[] = [];
  const folders = (sync?.pairs ?? [])
    .filter((p) => p.localPath)
    .slice(0, MAX_JUMP_FOLDERS)
    .map<JumpTask>((p) => ({
      title: text.folderLabel(p),
      description: p.localPath,
      program: explorerPath,
      args: quoteArg(p.localPath),
      iconPath: explorerPath,
      iconIndex: 0,
    }));
  if (folders.length > 0) out.push({ type: "custom", name: text.foldersTitle, items: folders });
  out.push({ type: "tasks", items: tasks });
  return out;
}

/** One Windows command-line argument, quoted the way CommandLineToArgvW reads it. */
export function quoteArg(s: string): string {
  if (s !== "" && !/[\s"]/.test(s)) return s;
  // Backslashes before a quote (or the closing quote) double; quotes escape.
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}
