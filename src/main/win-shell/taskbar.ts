import { app, nativeImage, type BrowserWindow, type NativeImage } from "electron";
import { basename, join } from "path";
import { tMain as t } from "../i18n";
import {
  buildJumpList,
  taskbarOverlay,
  taskbarProgress,
  type OverlayKind,
  type TaskbarSyncInput,
  type UploadProgressInput,
} from "./taskbar-model";

/**
 * The Windows taskbar button: progress, a status badge, the jump list and the
 * music buttons in the hover preview. Everything is Windows-only and
 * best-effort; a failure here must never reach sync or the window.
 *
 * The window can be destroyed and recreated (memory reclaim), so state lives
 * here and is re-applied to whatever window exists via apply().
 */

export interface TaskbarDeps {
  getWindow: () => BrowserWindow | null;
  /** The renderer's music player; commands go to it as "player:command". */
  sendPlayerCommand: (command: "toggle" | "next" | "prev") => void;
}

interface MediaState {
  hasTrack: boolean;
  playing: boolean;
}

let deps: TaskbarDeps | null = null;
let sync: TaskbarSyncInput | null = null;
let upload: UploadProgressInput | null = null;
let media: MediaState = { hasTrack: false, playing: false };
let lastOverlay: OverlayKind | "unset" = "unset";
let lastThumbKey = "";
let lastJumpKey = "";
const icons = new Map<string, NativeImage>();

function icon(name: string): NativeImage {
  let img = icons.get(name);
  if (!img) {
    img = nativeImage.createFromPath(join(__dirname, `../../build/${name}.png`));
    const hi = nativeImage.createFromPath(join(__dirname, `../../build/${name}@2x.png`));
    if (!hi.isEmpty()) img.addRepresentation({ scaleFactor: 2, buffer: hi.toPNG() });
    icons.set(name, img);
  }
  return img;
}

const enabled = (): boolean => process.platform === "win32" && deps !== null;

export function initTaskbar(d: TaskbarDeps): void {
  if (process.platform !== "win32") return;
  deps = d;
  updateJumpList();
}

/** Re-apply everything to a (re)created window. */
export function attachTaskbar(win: BrowserWindow): void {
  if (!enabled()) return;
  lastOverlay = "unset";
  lastThumbKey = "";
  // Thumbar buttons only take once the window has a taskbar button.
  win.once("show", () => apply());
  apply();
}

export function setTaskbarSync(status: TaskbarSyncInput): void {
  if (!enabled()) return;
  sync = status;
  apply();
  updateJumpList();
}

export function setTaskbarUpload(next: UploadProgressInput | null): void {
  if (!enabled()) return;
  upload = next;
  apply();
}

export function setTaskbarMedia(next: MediaState): void {
  if (!enabled()) return;
  media = next;
  apply();
}

function apply(): void {
  const win = deps?.getWindow();
  if (!win || win.isDestroyed()) return;
  try {
    const p = taskbarProgress(sync, upload);
    if (p.mode === "none") win.setProgressBar(-1);
    else win.setProgressBar(p.mode === "indeterminate" ? 2 : p.value, { mode: p.mode });

    const overlay = taskbarOverlay(sync);
    if (overlay !== lastOverlay) {
      lastOverlay = overlay;
      if (overlay === null) win.setOverlayIcon(null, "");
      else
        win.setOverlayIcon(
          icon(`overlay-${overlay}`),
          t(overlay === "error" ? "common.status.needsAttention" : overlay === "offline" ? "common.status.offline" : "common.status.paused"),
        );
    }

    const thumbKey = media.hasTrack ? (media.playing ? "playing" : "paused") : "none";
    if (thumbKey !== lastThumbKey && win.isVisible()) {
      lastThumbKey = thumbKey;
      win.setThumbarButtons(
        media.hasTrack
          ? [
              { tooltip: t("common.accessibility.previousTrack"), icon: icon("thumb-prev"), click: () => deps?.sendPlayerCommand("prev") },
              {
                tooltip: t(media.playing ? "common.accessibility.pause" : "common.accessibility.play"),
                icon: icon(media.playing ? "thumb-pause" : "thumb-play"),
                click: () => deps?.sendPlayerCommand("toggle"),
              },
              { tooltip: t("common.accessibility.nextTrack"), icon: icon("thumb-next"), click: () => deps?.sendPlayerCommand("next") },
            ]
          : [],
      );
    }
  } catch (err) {
    console.warn("[taskbar] apply failed:", err);
  }
}

/** Rebuilt only when what it shows changes: folders, pause state, language. */
export function updateJumpList(force = false): void {
  if (!enabled()) return;
  const pairs = sync?.pairs ?? [];
  const key = JSON.stringify([sync?.globalPaused ?? false, pairs.map((p) => [p.localPath, p.workspaceName])]);
  if (!force && key === lastJumpKey) return;
  lastJumpKey = key;
  try {
    const explorer = join(process.env.SystemRoot ?? "C:\\Windows", "explorer.exe");
    const list = buildJumpList(sync, process.execPath, explorer, {
      tasksTitle: "",
      upload: t("common.action.uploadFiles"),
      pause: t("navigation.action.pauseSync"),
      resume: t("navigation.action.resumeSync"),
      foldersTitle: t("native.heading.syncFolders"),
      folderLabel: (p) => `${basename(p.localPath) || p.remoteFolderName} · ${p.workspaceName}`,
    });
    const result = app.setJumpList(
      list.map((c) =>
        c.type === "tasks"
          ? { type: "tasks" as const, items: c.items.map((i) => ({ type: "task" as const, ...i })) }
          : { type: "custom" as const, name: c.name, items: c.items.map((i) => ({ type: "task" as const, ...i })) },
      ),
    );
    if (result !== "ok") console.warn("[taskbar] setJumpList:", result);
  } catch (err) {
    console.warn("[taskbar] jump list failed:", err);
  }
}
