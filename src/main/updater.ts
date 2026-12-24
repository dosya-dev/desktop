import { app, Notification, BrowserWindow, shell, autoUpdater as nativeUpdater } from "electron";
import { join } from "path";
import type { IpcGate } from "./ipc-sender";
import { readFileSync, writeFileSync, mkdirSync } from "fs";
import { execFile } from "child_process";
import { discardStaleShipItState } from "./shipit-cleanup";
import { armQuitWatchdog, installDownloadedUpdate, type QuitWatchdog } from "./update-install";
import { clearQuitting, markQuitting } from "./quit-state";
import { tMain as t } from "./i18n";
import { confirmDangerousAction } from "./confirm-action";
import { currentDistribution, isStoreManaged, storeUpdatesUrl, type Distribution } from "./distribution";
import { UPDATE_PUBLIC_KEY_SPKI_B64 } from "./update-public-key";
import { updateSignatureRequired, verifyDownloadedUpdate } from "./update-signature";

export type UpdateStatus =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "available"; version: string }
  | { state: "downloading"; percent: number }
  | { state: "ready"; version: string; filePath?: string }
  /** The quit for the install has begun; the app reopens on its own. */
  | { state: "installing"; version: string }
  | { state: "error"; message: string }
  | { state: "not-available" }
  | { state: "store-managed" };

let updateStatus: UpdateStatus = { state: "idle" };

/** Main-process subscribers (the application menu re-labels its update item). */
const statusListeners = new Set<(status: UpdateStatus) => void>();
export function onUpdateStatus(cb: (status: UpdateStatus) => void): () => void {
  statusListeners.add(cb);
  return () => { statusListeners.delete(cb); };
}
export function getUpdateStatus(): UpdateStatus {
  return updateStatus;
}

// The menu and the renderer's Settings card trigger the same two operations;
// both go through these so neither can drift from the IPC handlers. Replaced
// once initAutoUpdater decides which build this is.
let checkNow: () => Promise<void> = async () => {};
let installNow: () => void = () => {};
/** Asked before the install quits the app; see installDownloadedUpdate's confirmQuit. */
let installQuitGate: ((proceed: () => void) => boolean) | null = null;
export function setInstallQuitGate(gate: (proceed: () => void) => boolean): void { installQuitGate = gate; }
/** What clicking the "update ready" notification does (index.ts shows the window). */
let onReadyNotificationClick: () => void = () => {};
export function setUpdateNotificationClick(fn: () => void): void { onReadyNotificationClick = fn; }
/**
 * The "update ready" notification, held until clicked or closed (a collected
 * Notification loses its click handler). Only the latest is kept: a newer
 * download closes and replaces the previous one instead of stacking up.
 */
let readyNote: Notification | null = null;
/** Help/app menu "Check for Updates…". No-op on a store build. */
export function checkForUpdatesNow(): Promise<void> { return checkNow(); }
/** "Restart to Update…" once a download is ready. */
export function installUpdateNow(): void { installNow(); }
/** "Open <Store>…" on a store build; nothing on a direct build. */
export async function openStoreUpdates(): Promise<void> {
  const url = storeUpdatesUrl(distribution);
  if (url) await shell.openExternal(url);
}

// ── Store builds ────────────────────────────────────────────────────
// A store install must not update itself. Every store's policy forbids an app
// fetching and installing executable code from outside the store, and the
// store's own update channel would be racing electron-updater for the same
// install anyway. Which store (if any) is read off platform signals at
// runtime - see distribution.ts - so the identical build tree serves the
// direct download, the Microsoft Store and the Snap Store with no build flag
// to keep in sync.
const distribution: Distribution = currentDistribution();
const isStoreBuild = isStoreManaged(distribution);

function broadcastStatus(status: UpdateStatus): void {
  updateStatus = status;
  for (const cb of statusListeners) {
    try { cb(status); } catch (err) { console.error("[updater] status listener failed:", err); }
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send("updater:status-changed", status);
    }
  }
}

// ── Install in progress ─────────────────────────────────────────────
// Electron's quitAndInstall() finishes only once every window has closed, and
// the app is silent until it relaunches. The renderer is told the install has
// begun so it can say so, and a watchdog destroys any window still open after
// QUIT_WATCHDOG_MS - the backstop for a close handler that hides instead of
// closing (3.1.2), which otherwise stalls the install until the memory
// reclaimer tears the window down five minutes later.
const QUIT_WATCHDOG_MS = 15_000;
let quitWatchdog: QuitWatchdog | null = null;

function announceInstalling(): void {
  if (updateStatus.state === "installing") return;
  const version = updateStatus.state === "ready" ? updateStatus.version : app.getVersion();
  broadcastStatus({ state: "installing", version });
}

/** An update is ready or going in: another check could only take that away, or say it again. */
const hasUpdateInHand = (): boolean => updateStatus.state === "ready" || updateStatus.state === "installing";

/** The quit has really begun. From here on the mark in quit-state.ts must stay: without it a window hides instead of closing, and the install waits for it. */
let quitUnderWay = false;

/** The quit for the install is under way - from any door into quitAndInstall. */
function onQuitForUpdate(): void {
  quitUnderWay = true;
  announceInstalling();
  if (quitWatchdog) {
    quitWatchdog.rearm();
    return;
  }
  quitWatchdog = armQuitWatchdog({
    timeoutMs: QUIT_WATCHDOG_MS,
    hasWindows: () => BrowserWindow.getAllWindows().some((w) => !w.isDestroyed()),
    destroyWindows: () => {
      console.warn("[updater] windows still open after quitAndInstall - destroying them so the install can proceed");
      for (const w of BrowserWindow.getAllWindows()) {
        if (!w.isDestroyed()) w.destroy();
      }
    },
  });
}

// ── Crash-loop detection ────────────────────────────────────────────
// If the app crashes within CRASH_WINDOW_MS of launch for MAX_CRASHES
// consecutive times, disable auto-install to prevent infinite crash loops
// after a bad update.

const CRASH_WINDOW_MS = 30_000;
const MAX_CRASHES = 3;

interface LaunchRecord {
  version: string;
  timestamps: number[];
}

function getLaunchRecordPath(): string {
  return join(app.getPath("userData"), "launch-record.json");
}

function checkCrashLoop(): boolean {
  const recordPath = getLaunchRecordPath();
  const now = Date.now();
  const currentVersion = app.getVersion();

  let record: LaunchRecord = { version: currentVersion, timestamps: [] };
  try {
    const raw = readFileSync(recordPath, "utf-8");
    record = JSON.parse(raw);
  } catch {
    // No record yet - first launch
  }

  // Reset if version changed (new update installed successfully)
  if (record.version !== currentVersion) {
    record = { version: currentVersion, timestamps: [] };
  }

  // Remove old timestamps outside the crash window
  record.timestamps = record.timestamps.filter((t) => now - t < CRASH_WINDOW_MS);

  // Check if we're in a crash loop
  const inCrashLoop = record.timestamps.length >= MAX_CRASHES;

  // Record this launch
  record.timestamps.push(now);

  try {
    mkdirSync(app.getPath("userData"), { recursive: true });
    writeFileSync(recordPath, JSON.stringify(record));
  } catch {}

  if (inCrashLoop) {
    console.warn(
      `[updater] Crash loop detected: ${record.timestamps.length} crashes within ${CRASH_WINDOW_MS / 1000}s. ` +
      `Auto-update install disabled to prevent infinite restart loop.`,
    );
  }

  return inCrashLoop;
}

/** Mark the current launch as successful (called after app has been running stably). */
function markStableLaunch(): void {
  const recordPath = getLaunchRecordPath();
  try {
    writeFileSync(recordPath, JSON.stringify({ version: app.getVersion(), timestamps: [] }));
  } catch {}
}

/**
 * Initialize auto-updater and register IPC handlers.
 * Downloads updates in the background and lets the renderer
 * check status, trigger checks, and install updates.
 *
 * `gate` is the sender-validating wrapper around ipcMain (see ipc-sender.ts):
 * every channel below refuses a message that did not come from the app's own
 * top-level renderer (S-1). It is passed in rather than built here on purpose
 * - the allowed-origin expression must exist in exactly one place, and the
 * caller in index.ts's whenReady already has a gate for its own channels.
 *
 * Only one branch below ever runs - store build, dev, electron-updater
 * missing, or the real updater - and each returns after registering its set,
 * so the 17 call sites are 8 channels registered once per process.
 */
export async function initAutoUpdater(gate: IpcGate, opts: { startedHidden?: boolean } = {}): Promise<void> {
  // Always register IPC so the renderer doesn't error in dev mode
  gate.handle("app:get-version", () => app.getVersion());
  gate.handle("updater:get-status", () => updateStatus);
  gate.handle("app:is-store-build", () => isStoreBuild);
  gate.handle("app:get-distribution", () => distribution);
  gate.handle("updater:open-store", () => openStoreUpdates());

  // Store build: register the updater channels as no-ops and return before
  // electron-updater is ever imported, so no feed is contacted and nothing is
  // downloaded. The renderer reads "store-managed" and hides every update
  // control instead of showing dead buttons.
  if (isStoreBuild) {
    updateStatus = { state: "store-managed" };
    gate.handle("updater:check", () => {});
    gate.handle("updater:install", () => {});
    gate.handle("updater:show-file", () => {});
    return;
  }

  if (!app.isPackaged) {
    // In dev, simulate check so the UI gives feedback
    checkNow = async () => {
      broadcastStatus({ state: "checking" });
      setTimeout(() => broadcastStatus({ state: "not-available" }), 1_500);
    };
    gate.handle("updater:check", () => checkNow());
    gate.handle("updater:install", () => {});
    gate.handle("updater:show-file", () => {});
    return;
  }

  // Check for crash loop before enabling auto-install
  const isCrashLoop = checkCrashLoop();

  // After 60s of stable running, clear the crash counter
  setTimeout(() => markStableLaunch(), 60_000);

  // electron-updater is ~230 KB of bundled code that nothing needs until the
  // first check, so it is loaded then (UPDATER_FIRST_CHECK_MS after launch),
  // or earlier when the user asks for a check. The IPC channels exist from
  // the start either way.
  let loading: Promise<UpdaterModule["autoUpdater"] | null> | null = null;
  const loadUpdater = (): Promise<UpdaterModule["autoUpdater"] | null> => {
    loading ??= import("electron-updater")
      .then(({ autoUpdater }) => {
        setUpUpdater(autoUpdater, isCrashLoop);
        return autoUpdater;
      })
      .catch((err) => {
        // electron-updater missing from the bundle: checks become no-ops.
        console.error("[updater] electron-updater could not load:", err?.message ?? err);
        return null;
      });
    return loading;
  };

  checkNow = async () => {
    // What is downloaded stays on offer. A newer version is found after the restart.
    if (hasUpdateInHand()) return;
    broadcastStatus({ state: "checking" });
    const autoUpdater = await loadUpdater();
    if (!autoUpdater) {
      broadcastStatus({ state: "error", message: t("updater.error.checkFailed") });
      return;
    }
    try {
      const found = await autoUpdater.checkForUpdates();
      // Nothing downloads by itself in a crash loop, but a person can still get the version that repairs it.
      if (isCrashLoop && found?.isUpdateAvailable) await autoUpdater.downloadUpdate();
    } catch (err: any) {
      broadcastStatus({ state: "error", message: firstLine(err) });
    }
  };
  gate.handle("updater:check", () => checkNow());

  // Renderer-requested restart into a new build: the main process asks
  // first (confirm-action.ts). Linux only reveals the downloaded AppImage,
  // which needs no question. The tray/menu path (installUpdateNow) is main-
  // originated and unchanged. installNow stays a no-op until the updater
  // has loaded, which it has by the time anything is downloaded.
  gate.handle("updater:install", async (event) => {
    if (process.platform !== "linux") {
      const st = updateStatus;
      const version = st.state === "ready" ? st.version : undefined;
      if (!(await confirmDangerousAction({ kind: "install-update", version }, event.sender))) return;
    }
    installNow();
  });

  // On Linux, also expose a dedicated handler to reveal the file
  gate.handle("updater:show-file", () => {
    const st = updateStatus;
    if (st.state === "ready" && st.filePath) {
      shell.showItemInFolder(st.filePath);
    }
  });

  discardStaleShipItState({
    platform: process.platform,
    isPackaged: app.isPackaged,
    cachesDir: join(app.getPath("home"), "Library", "Caches"),
    uid: process.getuid?.() ?? null,
    // Fire-and-forget: a non-loaded job answers "Bad request", which is fine.
    bootoutJob: (target) => void execFile("launchctl", ["bootout", target], () => {}),
  });

  // Check for updates after a short delay to avoid blocking startup. This is
  // also where electron-updater is first loaded.
  const automaticCheck = (): void => {
    if (hasUpdateInHand()) return;
    void loadUpdater().then((autoUpdater) => autoUpdater?.checkForUpdates().catch(() => {}));
  };
  setTimeout(automaticCheck, opts.startedHidden ? UPDATER_FIRST_CHECK_HIDDEN_MS : UPDATER_FIRST_CHECK_MS);

  // Tray-resident machines stay up for weeks; a single check per process
  // lifetime left them on stale builds indefinitely.
  if (!isCrashLoop) {
    setInterval(automaticCheck, 4 * 60 * 60 * 1000);
  }
}

/** The rest of an error of electron-updater is the server's headers. */
const firstLine = (err: any): string => String(err?.message ?? "").split("\n")[0] || t("updater.error.checkFailed");

type UpdaterModule = typeof import("electron-updater");

/** First update check (and the electron-updater load) this long after launch. */
const UPDATER_FIRST_CHECK_MS = 5_000;
/**
 * The same after a hidden login launch: nobody is waiting on the result, and
 * the first seconds after login are when the machine is busiest starting
 * everything else.
 */
const UPDATER_FIRST_CHECK_HIDDEN_MS = 2 * 60_000;

/** Wire a freshly loaded electron-updater: feed, events, install path. */
function setUpUpdater(autoUpdater: UpdaterModule["autoUpdater"], isCrashLoop: boolean): void {
  // Use dosya.dev's own update feed instead of GitHub Releases.
  // Builds are uploaded to R2 and served via /api/desktop/latest.
  //
  // Must be api.dosya.dev, NOT dosya.dev: the apex domain is the Astro
  // marketing site and serves no /api routes. This was previously pointed at
  // https://dosya.dev/api/desktop, which meant every update check fetched a
  // 404 for latest-*.yml and silently reported "no update available" - so
  // installed clients could never auto-update at all.
  autoUpdater.setFeedURL({
    provider: "generic",
    url: "https://api.dosya.dev/api/desktop",
  });

  // Electron's quitAndInstall() closes every window before before-quit
  // fires, and the window close handler hides to the tray unless a quit is
  // marked. electron-updater reaches the native quitAndInstall() on its own
  // too, so mark the quit on the native event as well as in installNow.
  if (process.platform === "darwin" || process.platform === "win32") {
    nativeUpdater.on("before-quit-for-update", markQuitting);
    // Electron emits this on macOS from its own quitAndInstall();
    // electron-updater's BaseUpdater emits it on the same native emitter on
    // Windows, just before app.quit(). Either way the quit for the install
    // is now under way.
    nativeUpdater.on("before-quit-for-update", onQuitForUpdate);
  }

  // Strix #2: on Windows/Linux, once a public key is compiled in, a
  // downloaded update installs only after its Ed25519 signature checks out
  // against the file actually downloaded (update-signature.ts) - the feed's
  // own SHA-512 proves transport, not authorship. Until then install-on-quit
  // stays OFF, so nothing can slip in between "downloaded" and "verified";
  // it is switched on per verified download below.
  const mustVerify = updateSignatureRequired(process.platform, UPDATE_PUBLIC_KEY_SPKI_B64);
  if (!mustVerify && process.platform !== "darwin") {
    console.warn("[updater] update signature verification is not configured (update-public-key.ts is empty)");
  }
  /** The version whose download passed verification; installNow refuses anything else. */
  let verifiedVersion: string | null = null;

  autoUpdater.autoDownload = !isCrashLoop;
  autoUpdater.autoInstallOnAppQuit = !isCrashLoop && !mustVerify;

  autoUpdater.on("checking-for-update", () => {
    broadcastStatus({ state: "checking" });
  });

  autoUpdater.on("update-available", (info: any) => {
    console.log("[updater] Update available:", info.version);
    // A new download replaces the file a previous verification was about.
    if (mustVerify) {
      verifiedVersion = null;
      autoUpdater.autoInstallOnAppQuit = false;
    }
    broadcastStatus(autoUpdater.autoDownload ? { state: "downloading", percent: 0 } : { state: "available", version: info.version });
  });

  autoUpdater.on("update-not-available", () => {
    broadcastStatus({ state: "not-available" });
  });

  autoUpdater.on("download-progress", (progress: any) => {
    broadcastStatus({ state: "downloading", percent: Math.round(progress.percent) });
  });

  autoUpdater.on("update-downloaded", async (info: any) => {
    const filePath: string | undefined = info.downloadedFile;
    if (mustVerify) {
      // Synchronously, before the first await: a quit hook left armed by an
      // earlier verified download must not install THIS file unverified.
      verifiedVersion = null;
      autoUpdater.autoInstallOnAppQuit = false;
      const verdict = await verifyDownloadedUpdate({
        publicKeySpkiB64: UPDATE_PUBLIC_KEY_SPKI_B64,
        platform: process.platform,
        version: info.version,
        filePath,
        signatureB64: info.dosyaSignature,
      });
      if (!verdict.ok) {
        // Never offered, never installed on quit (autoInstallOnAppQuit is
        // still false). The next check downloads it again and re-verifies.
        console.error(`[updater] refusing update ${info.version}: signature ${verdict.reason}`);
        broadcastStatus({ state: "error", message: t("updater.error.checkFailed") });
        return;
      }
      verifiedVersion = info.version;
      if (!isCrashLoop) {
        autoUpdater.autoInstallOnAppQuit = true;
        // electron-updater registers its quit hook right after this event,
        // and only while autoInstallOnAppQuit is true - which it was not.
        // Register it now that the download is verified.
        (autoUpdater as unknown as { addQuitHandler?: () => void }).addQuitHandler?.();
      }
    }
    // On a Mac the system has to take the update first, and can refuse it (a
    // full disk, an app started from its disk image). Without install on quit
    // it is only asked once the person restarts.
    if (process.platform === "darwin" && autoUpdater.autoInstallOnAppQuit) {
      awaitingSquirrel = () => announceReady(info.version, filePath);
      return;
    }
    announceReady(info.version, filePath);
  });

  /** Announces the update that macOS has not taken yet. */
  let awaitingSquirrel: (() => void) | null = null;
  if (process.platform === "darwin") {
    nativeUpdater.on("update-downloaded", () => {
      const ready = awaitingSquirrel;
      awaitingSquirrel = null;
      ready?.();
    });
  }

  const announceReady = (version: string, filePath: string | undefined): void => {
    broadcastStatus({ state: "ready", version, filePath });

    const isLinux = process.platform === "linux";
    const note = new Notification({
      ...(isLinux ? {} : { actions: [{ type: "button" as const, text: t("about.action.restartToUpdate") }] }),
      title: isLinux ? t("updater.notificationTitle.updateDownloaded") : t("updater.notificationTitle.updateReady"),
      body: isLinux
        ? t("updater.message.dosyaVersionHasBeenDownloadedReplaceTheCurrentAppImage", { version })
        : t("updater.message.dosyaVersionIsReadyToInstallRestartToUpdate", { version }),
    });
    const previous = readyNote;
    readyNote = note;
    previous?.close();
    note.on("click", () => {
      if (readyNote === note) readyNote = null;
      onReadyNotificationClick();
    });
    // The one button: restart now (Windows and macOS show it; Linux replaces
    // the AppImage by hand, so it keeps the click only). Goes through the same
    // gate as every install, so unsaved editor changes still ask first.
    note.on("action", () => {
      if (readyNote === note) readyNote = null;
      installNow();
    });
    note.on("close", () => {
      if (readyNote === note) readyNote = null;
    });
    note.show();
  };

  autoUpdater.on("error", (err: Error) => {
    console.error("[updater] Error:", err.message);
    awaitingSquirrel = null;
    // The install did not start: closing the window hides it again.
    if (updateStatus.state === "installing" && !quitUnderWay) clearQuitting();
    readyNote?.close();
    readyNote = null;
    broadcastStatus({ state: "error", message: firstLine(err) });
  });

  installNow = () => {
    if (updateStatus.state !== "ready") return;
    if (mustVerify && (verifiedVersion === null || updateStatus.state !== "ready" || updateStatus.version !== verifiedVersion)) {
      console.error("[updater] install refused: no verified update is ready");
      return;
    }
    installDownloadedUpdate(process.platform, {
      announceInstalling,
      markQuitting,
      // isForceRunAfter MUST be true on Windows: false leaves the app closed
      // after the installer runs, the user double-clicks it mid-install, and
      // the install breaks (the 2.4.9 story). On macOS electron-updater
      // ignores both arguments and relaunches per autoRunAppAfterInstall
      // (default true) - which only ever happened once the window could
      // actually close, see installDownloadedUpdate.
      quitAndInstall: () => autoUpdater.quitAndInstall(false, true),
      // Unsaved text-editor changes: ask before the restart throws them away.
      confirmQuit: (proceed) => (installQuitGate ? installQuitGate(proceed) : true),
      showDownloadedFile: () => {
        const st = updateStatus;
        if (st.state === "ready" && st.filePath) shell.showItemInFolder(st.filePath);
      },
    });
  };
}
