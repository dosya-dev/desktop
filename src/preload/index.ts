// Sentry's renderer-to-main IPC bridge (window.__SENTRY_IPC__). Imported here
// because the main-process SDK is bundled (the package ships no node_modules)
// and so cannot inject its own preload script; sandbox-safe by design.
import "@sentry/electron/preload";
import { contextBridge, ipcRenderer } from "electron";
import type { Locale } from "../i18n/locales";
import type { MenuAction, MenuState } from "../main/menu-template";
import type { AppleSignInOutcome } from "../main/apple-sign-in-types";
import type { PhoneReceiveState, WallTile } from "../main/phone-receive/types";
import type { PlayerCommand, PlayerStateMsg } from "../main/player-messages";
import type { ShellBatch, ShellShareItem, UploadFinishedInfo } from "../main/win-shell/shell-upload-types";
import type { DriveStatus, DriveToggleResult } from "../main/win-drive/types";
import type { KeepItem as MusicKeepItem, KeptSong as MusicKeptSong } from "../main/music-cache-types";

/** Typed API exposed to the renderer via window.electronAPI */
const electronAPI = {
  // Platform
  getPlatform: (): Promise<NodeJS.Platform> =>
    ipcRenderer.invoke("app:get-platform"),
  // "rtl" when the OS UI is right to left (the window buttons on the right on macOS).
  getOsDir: (): Promise<"ltr" | "rtl"> => ipcRenderer.invoke("app:get-os-dir"),

  // Resource budget (src/main/resource-budget.ts): the ceilings the renderer
  // must stay under. Main pushes a new one when memory pressure changes.
  getResourceBudget: (): Promise<unknown> => ipcRenderer.invoke("resource:get-budget"),
  onResourceBudgetChanged: (callback: (budget: unknown) => void): (() => void) => {
    const handler = (_e: unknown, budget: unknown) => callback(budget);
    ipcRenderer.on("resource:budget-changed", handler);
    return () => ipcRenderer.removeListener("resource:budget-changed", handler);
  },

  // Desktop preferences
  getLaunchAtLogin: (): Promise<boolean> => ipcRenderer.invoke("app:get-launch-at-login"),
  getLaunchAtLoginSupported: (): Promise<boolean> => ipcRenderer.invoke("app:get-launch-at-login-supported"),
  setLaunchAtLogin: (enabled: boolean): Promise<boolean> =>
    ipcRenderer.invoke("app:set-launch-at-login", enabled),
  getStandardPaths: (): Promise<{ desktop: string | null; documents: string | null; pictures: string | null; downloads: string | null; home: string | null }> =>
    ipcRenderer.invoke("app:get-standard-paths"),

  // Music player: tells main whether music is playing, so a window hidden to
  // the tray is not reclaimed (destroyed) mid-song. Fire and forget.
  setPlayerPlaying: (playing: boolean): void => ipcRenderer.send("player:set-playing", playing),

  // The same for uploads: they run in this window and would end with it.
  setUploadsRunning: (running: boolean): void => ipcRenderer.send("uploads:set-running", running),

  // The mini player window (src/main/mini-player-window.ts). The main window
  // (the player) posts its state, null once the queue clears, and applies the
  // commands; the mini window shows the state and sends the commands. Main
  // relays both ways and drops anything malformed.
  openMiniPlayer: (): void => ipcRenderer.send("player:open-mini"),

  // Music: Keep on this Mac (src/main/music-cache.ts). Main downloads and
  // holds the files; the player loads a kept one from dosya-media://file/<id>.
  // With a listId, keep makes that list's kept songs exactly `items`, and
  // unkeep turns the list off (a song another list keeps stays).
  musicKeep: (items: MusicKeepItem[], listId?: string): Promise<{ kept: number; failed: number; errors: string[] }> =>
    ipcRenderer.invoke("music:keep", items, listId),
  musicUnkeep: (fileIds: string[], listId?: string): Promise<void> => ipcRenderer.invoke("music:unkeep", fileIds, listId),
  musicKept: (fileIds: string[]): Promise<Record<string, { version: number; bytes: number }>> =>
    ipcRenderer.invoke("music:kept", fileIds),
  musicKeptLists: (): Promise<string[]> => ipcRenderer.invoke("music:kept-lists"),
  musicKeptSongs: (): Promise<MusicKeptSong[]> => ipcRenderer.invoke("music:songs"),
  musicUsage: (): Promise<{ bytes: number; files: number }> => ipcRenderer.invoke("music:usage"),
  musicClear: (): Promise<void> => ipcRenderer.invoke("music:clear"),
  sendPlayerState: (state: PlayerStateMsg | null): void => ipcRenderer.send("player:state", state),
  // Hears every relayed state, starting with the last one main holds, so a
  // freshly opened mini window is not blank while the player is paused.
  onPlayerState: (cb: (state: PlayerStateMsg) => void): (() => void) => {
    let live = true;
    const handler = (_e: unknown, state: PlayerStateMsg) => cb(state);
    ipcRenderer.on("player:state", handler);
    void ipcRenderer.invoke("player:get-state").then(
      (state: PlayerStateMsg | null) => {
        if (live && state) cb(state);
      },
      () => {},
    );
    return () => {
      live = false;
      ipcRenderer.removeListener("player:state", handler);
    };
  },
  sendPlayerCommand: (command: PlayerCommand): void => ipcRenderer.send("player:command", command),
  onPlayerCommand: (cb: (command: PlayerCommand) => void): (() => void) => {
    const handler = (_e: unknown, command: PlayerCommand) => cb(command);
    ipcRenderer.on("player:command", handler);
    return () => ipcRenderer.removeListener("player:command", handler);
  },
  // To the player: whether a mini window exists. It posts its state only while one does.
  onMiniPlayerOpen: (cb: (open: boolean) => void): (() => void) => {
    const handler = (_e: unknown, open: unknown) => cb(open === true);
    ipcRenderer.on("player:mini-open", handler);
    return () => ipcRenderer.removeListener("player:mini-open", handler);
  },
  // Asked once when the player's bridge starts: a mini window may already be open.
  isMiniPlayerOpen: (): Promise<boolean> => ipcRenderer.invoke("player:mini-is-open"),
  // The mini window's "back to the full window" button.
  showMainWindow: (): void => ipcRenderer.send("player:show-main"),

  // ── Windows shell ──────────────────────────────────────────────
  // The taskbar button's progress (the Upload screen's queue) and music
  // buttons. Main ignores both off Windows.
  setTaskbarUploadProgress: (p: { bytesTotal: number; bytesDone: number } | null): void =>
    ipcRenderer.send("taskbar:upload-progress", p),
  setTaskbarMedia: (m: { hasTrack: boolean; playing: boolean }): void => ipcRenderer.send("taskbar:media", m),
  // Files handed over from File Explorer / Send To, waiting on the Upload
  // screen. Bytes are read by token only (main/win-shell/shell-upload.ts).
  takeShellUploads: (): Promise<ShellBatch[]> => ipcRenderer.invoke("shell-upload:take"),
  readShellUploadRange: (token: string, start: number, end: number): Promise<Uint8Array> =>
    ipcRenderer.invoke("shell-upload:read", token, start, end),
  releaseShellUpload: (batchId: string): void => ipcRenderer.send("shell-upload:release", batchId),
  onShellUploadIncoming: (cb: () => void): (() => void) => {
    const handler = () => cb();
    ipcRenderer.on("shell-upload:incoming", handler);
    return () => ipcRenderer.removeListener("shell-upload:incoming", handler);
  },
  // "Share with dosya…" from File Explorer: the item whose Share dialog to open.
  takeShellShare: (): Promise<ShellShareItem | null> => ipcRenderer.invoke("shell-share:take"),
  onShellShareIncoming: (cb: () => void): (() => void) => {
    const handler = () => cb();
    ipcRenderer.on("shell-share:incoming", handler);
    return () => ipcRenderer.removeListener("shell-share:incoming", handler);
  },
  // A finished Upload screen batch; main notifies while no dosya window is in front.
  reportUploadFinished: (info: UploadFinishedInfo): void => ipcRenderer.send("upload:finished", info),

  // The dosya drive (Windows): files on demand in File Explorer.
  getDriveStatus: (): Promise<DriveStatus> => ipcRenderer.invoke("drive:status"),
  enableDrive: (): Promise<DriveToggleResult> => ipcRenderer.invoke("drive:enable"),
  disableDrive: (): Promise<DriveToggleResult> => ipcRenderer.invoke("drive:disable"),
  openDrive: (): Promise<void> => ipcRenderer.invoke("drive:open"),

  // Window controls
  minimize: (): void => ipcRenderer.send("app:minimize"),
  maximize: (): void => ipcRenderer.send("app:maximize"),
  close: (): void => ipcRenderer.send("app:close"),
  // Windows only: recolour the OS-drawn caption buttons to match the theme.
  setTitleBarColors: (colors: { color: string; symbolColor: string }): void =>
    ipcRenderer.send("app:set-titlebar-colors", colors),
  // Main emits this from win.on("show") and win.on("restore") (DSK-003): the
  // main process stops broadcasting sync:status-changed to a window that is
  // hidden or minimized, so a window reopened from the tray would otherwise
  // paint status frozen at the moment it was hidden without this.
  onWindowShown: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on("window:shown", handler);
    return () => ipcRenderer.removeListener("window:shown", handler);
  },

  // Main emits this when the window's close button hides it to the tray
  // (never for minimize). The auth screens clear the password field and any
  // stale error on it, so reopening the app does not show them again.
  onWindowClosedToTray: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on("window:closed-to-tray", handler);
    return () => ipcRenderer.removeListener("window:closed-to-tray", handler);
  },

  // Text editor vs. quitting. The editor reports whether it has unsaved
  // changes; a quit while it does is held by main (src/main/quit-guard.ts),
  // which shows the window and asks the editor to confirm. The answer is
  // "shown" as soon as the dialog is up, then "quit" or "cancel".
  setEditorDirty: (dirty: boolean): void => ipcRenderer.send("editor:dirty", dirty === true),
  onQuitConfirmRequested: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on("editor:confirm-quit", handler);
    return () => ipcRenderer.removeListener("editor:confirm-quit", handler);
  },
  answerQuitConfirm: (answer: "shown" | "quit" | "cancel"): void => ipcRenderer.send("editor:quit-answer", answer),

  // Troubleshooting (Settings)
  clearAppCache: (): Promise<{ ok: boolean }> => ipcRenderer.invoke("app:clear-cache"),
  factoryReset: (): Promise<{ canceled?: boolean } | void> => ipcRenderer.invoke("app:factory-reset"),

  // Auth
  getApiBase: (): Promise<string> => ipcRenderer.invoke("auth:get-api-base"),
  clearSession: (): Promise<void> => ipcRenderer.invoke("auth:clear-session"),
  waitForSession: (): Promise<void> => ipcRenderer.invoke("auth:wait-for-session"),
  // Begin system-browser OAuth: returns the provider URL carrying a single-use
  // login nonce that the dosya:// callback must echo back to be accepted.
  beginOAuth: (provider: string): Promise<string> =>
    ipcRenderer.invoke("auth:begin-oauth", provider),
  // Native Sign in with Apple (macOS, entitled builds). The sheet runs in the
  // app; the renderer posts the outcome's proof to /api/auth/desktop/apple.
  appleSignInAvailable: (): Promise<boolean> => ipcRenderer.invoke("auth:apple-sign-in-available"),
  appleSignIn: (): Promise<AppleSignInOutcome> => ipcRenderer.invoke("auth:apple-sign-in"),

  // Finder location (macOS). `available` is false everywhere else, and the
  // renderer renders nothing rather than a switch that cannot do anything.
  fileProvider: {
    status: (): Promise<{ available: boolean; enabled: boolean; needsApproval: boolean }> =>
      ipcRenderer.invoke("fileProvider:status"),
    link: (userId: string, fresh = false): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke("fileProvider:link", { userId, fresh }),
    setEnabled: (
      enabled: boolean,
      userId?: string,
    ): Promise<{ enabled: boolean; linked: boolean | null; needsApproval: boolean }> =>
      ipcRenderer.invoke("fileProvider:set-enabled", { enabled, userId }),
    // Opens General > Login Items & Extensions, where macOS holds the approval
    // a newly registered File Provider waits on.
    openSettings: (): Promise<void> => ipcRenderer.invoke("fileProvider:open-settings"),
  },

  // Usage analytics. Main holds the answer and does the sending; `track` is
  // one-way and is dropped there once sharing is switched off.
  analytics: {
    state: (): Promise<{ consent: "granted" | "denied" }> =>
      ipcRenderer.invoke("analytics:state"),
    setConsent: (enabled: boolean): Promise<{ consent: "granted" | "denied" }> =>
      ipcRenderer.invoke("analytics:set-consent", enabled),
    track: (name: string, params?: Record<string, string | number | boolean>): void =>
      ipcRenderer.send("analytics:track", name, params),
  },

  // File system
  openFileDialog: (
    options?: Electron.OpenDialogOptions,
  ): Promise<Electron.OpenDialogReturnValue> =>
    ipcRenderer.invoke("fs:open-file-dialog", options),

  saveFileDialog: (
    options?: Electron.SaveDialogOptions,
  ): Promise<Electron.SaveDialogReturnValue> =>
    ipcRenderer.invoke("fs:save-file-dialog", options),

  // LAN Transfer: an incoming file is written by the main process, which
  // also owns the save dialog. The renderer passes a NAME and bytes, never
  // a path - see src/main/lan-receive.ts for why.
  lanRecvOpen: (name: string, size: number): Promise<{ ok: boolean; id?: string }> =>
    ipcRenderer.invoke("lan:recv-open", { name, size }),
  lanRecvChunk: (id: string, bytes: Uint8Array): Promise<void> =>
    ipcRenderer.invoke("lan:recv-chunk", { id, bytes }),
  lanRecvClose: (id: string): Promise<{ path: string }> =>
    ipcRenderer.invoke("lan:recv-close", { id }),
  lanRecvAbort: (id: string): Promise<void> =>
    ipcRenderer.invoke("lan:recv-abort", { id }),

  // Receive from phone (src/main/phone-receive/): main listens for the phone
  // between start and stop and says how far it is.
  phoneReceiveStart: (): Promise<PhoneReceiveState> => ipcRenderer.invoke("phone-receive:start"),
  phoneReceiveStop: (): Promise<void> => ipcRenderer.invoke("phone-receive:stop"),
  phoneReceiveChooseFolder: (): Promise<PhoneReceiveState> => ipcRenderer.invoke("phone-receive:choose-folder"),
  phoneReceiveOpenFolder: (): Promise<void> => ipcRenderer.invoke("phone-receive:open-folder"),
  onPhoneReceiveTile: (cb: (tile: WallTile) => void): (() => void) => {
    const handler = (_e: unknown, tile: WallTile) => cb(tile);
    ipcRenderer.on("phone-receive:tile", handler);
    return () => ipcRenderer.removeListener("phone-receive:tile", handler);
  },
  onPhoneReceiveState: (cb: (state: PhoneReceiveState) => void): (() => void) => {
    const handler = (_e: unknown, state: PhoneReceiveState) => cb(state);
    ipcRenderer.on("phone-receive:state", handler);
    return () => ipcRenderer.removeListener("phone-receive:state", handler);
  },

  // `{ ok: false, reason: "cancelled" }` when the file is a program and the
  // user declined main's native warning; `kind` says what was opened.
  openFile: (
    fileId: string,
    fileName: string,
    unlockToken?: string,
  ): Promise<{ ok: true; kind: "document" | "program" } | { ok: false; reason: "cancelled" }> =>
    ipcRenderer.invoke("file:open", { fileId, fileName, unlockToken }),

  // `archiveEntryIndex` addresses one entry inside a stored zip by its
  // central-directory index (never by name - that is what keeps traversal
  // unreachable). Omitted, this downloads the file itself. `unlockToken` is what
  // the password of a locked file was exchanged for.
  downloadFile: (
    fileId: string,
    fileName: string,
    version?: number,
    archiveEntryIndex?: number,
    unlockToken?: string,
  ): Promise<{ ok: boolean; canceled?: boolean; path?: string }> =>
    ipcRenderer.invoke("file:download", { fileId, fileName, version, archiveEntryIndex, unlockToken }),

  downloadArchive: (
    fileIds: string[],
    folderIds: string[],
  ): Promise<{ ok: boolean; canceled?: boolean; path?: string }> =>
    ipcRenderer.invoke("archive:download", { fileIds, folderIds }),

  showInFolder: (path: string): Promise<void> =>
    ipcRenderer.invoke("file:show-in-folder", path),

  // Vault: a decrypted file is STREAMED to main, which owns the save dialog
  // and the path. The renderer passes a NAME, never a path, and one decrypted
  // chunk at a time rather than the whole plaintext - so neither process ever
  // holds the file (DSK-010). Same shape as lanRecv* above; see
  // src/main/vault-save.ts.
  vaultSaveOpen: (name: string): Promise<{ ok: boolean; id?: string }> =>
    ipcRenderer.invoke("vault:save-open", { name }),
  /** `index` is the chunk's manifest index; main refuses one that is out of order. */
  vaultSaveChunk: (id: string, bytes: Uint8Array, index: number): Promise<void> =>
    ipcRenderer.invoke("vault:save-chunk", { id, bytes, index }),
  vaultSaveClose: (id: string): Promise<{ path: string }> =>
    ipcRenderer.invoke("vault:save-close", { id }),
  vaultSaveAbort: (id: string): Promise<void> =>
    ipcRenderer.invoke("vault:save-abort", { id }),

  // 2FA - generate the authenticator QR locally so the secret never leaves the device
  generateTotpQr: (uri: string): Promise<string> =>
    ipcRenderer.invoke("totp:generate-qr", uri),

  // Notifications
  // Live chat: a reply notification whose click opens the chat (support-chat:open).
  showSupportChatNotification: (opts: { title: string; body: string }): void =>
    ipcRenderer.send("support-chat:notify", opts),
  onSupportChatOpen: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on("support-chat:open", handler);
    return () => ipcRenderer.removeListener("support-chat:open", handler);
  },

  // Updater
  getAppVersion: (): Promise<string> => ipcRenderer.invoke("app:get-version"),
  getUpdateStatus: (): Promise<any> => ipcRenderer.invoke("updater:get-status"),
  checkForUpdates: (): Promise<void> => ipcRenderer.invoke("updater:check"),
  installUpdate: (): Promise<void> => ipcRenderer.invoke("updater:install"),
  showUpdateFile: (): Promise<void> => ipcRenderer.invoke("updater:show-file"),
  // True in any store build (Microsoft Store appx, Snap Store, Mac App
  // Store), where the app must not update itself and the update UI is
  // replaced by a pointer to the store.
  isStoreBuild: (): Promise<boolean> => ipcRenderer.invoke("app:is-store-build"),
  // Which channel this install came from: "direct" | "ms-store" | "snap" | "mas".
  getDistribution: (): Promise<string> => ipcRenderer.invoke("app:get-distribution"),
  openStoreUpdates: (): Promise<void> => ipcRenderer.invoke("updater:open-store"),
  onUpdateStatusChanged: (cb: (status: any) => void): (() => void) => {
    const handler = (_e: Electron.IpcRendererEvent, status: any) => cb(status);
    ipcRenderer.on("updater:status-changed", handler);
    return () => ipcRenderer.removeListener("updater:status-changed", handler);
  },

  // Bug reports: device facts, the log tail (opt-in), a picture of this window,
  // and the Help menu's "Report a problem…" event.
  getDiagnosticsInfo: (): Promise<{ version: string; distribution: string; arch: string; platform: string; locale: string }> =>
    ipcRenderer.invoke("app:get-diagnostics-info"),
  readLogTail: (): Promise<string> => ipcRenderer.invoke("app:read-log-tail"),
  captureWindow: (): Promise<Uint8Array> => ipcRenderer.invoke("app:capture-window"),
  onOpenReportProblem: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on("report-problem:open", handler);
    return () => ipcRenderer.removeListener("report-problem:open", handler);
  },
  // Help > Send feedback…
  onOpenFeedback: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on("feedback:open", handler);
    return () => ipcRenderer.removeListener("feedback:open", handler);
  },

  // ── Application menu ─────────────────────────────────────────
  // Menu items that act inside the renderer (new folder, list/grid, find,
  // sign out…) arrive as one typed event; see src/main/menu-template.ts.
  onMenuAction: (callback: (action: MenuAction) => void): (() => void) => {
    const handler = (_e: Electron.IpcRendererEvent, action: MenuAction) => callback(action);
    ipcRenderer.on("menu:action", handler);
    return () => ipcRenderer.removeListener("menu:action", handler);
  },
  getLocale: (): Promise<Locale> => ipcRenderer.invoke("i18n:get-locale"),
  setLocale: (locale: Locale): Promise<void> => ipcRenderer.invoke("i18n:set-locale", locale),
  /** The interface zoom factor of this window (1 = 100%). */
  getZoom: (): Promise<number> => ipcRenderer.invoke("app:get-zoom"),
  /** Sets this window's zoom; resolves with the factor applied after clamping. */
  setZoom: (factor: number): Promise<number> => ipcRenderer.invoke("app:set-zoom", factor),
  // What the menu needs to know to enable and check its items.
  reportMenuState: (state: MenuState): void => ipcRenderer.send("menu:state", state),
  // Windows and Linux: the ☰ title-bar button pops the application menu, since
  // the hidden title bar hides the native menu bar there.
  popupAppMenu: (x: number, y: number): Promise<void> => ipcRenderer.invoke("menu:popup", { x, y }),
  // About window facts (version, channel, platform, engine).
  getAboutInfo: (): Promise<{ version: string; distribution: string; platform: string; arch: string; electron: string; chrome: string }> =>
    ipcRenderer.invoke("app:get-about-info"),

  // Navigation events from main process (e.g., tray menu -> navigate)
  onNavigate: (callback: (path: string) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, path: string) =>
      callback(path);
    ipcRenderer.on("navigate", handler);
    return () => ipcRenderer.removeListener("navigate", handler);
  },

  // OAuth complete event - fired when dosya://auth/callback is handled
  onOAuthComplete: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on("auth:oauth-complete", handler);
    return () => ipcRenderer.removeListener("auth:oauth-complete", handler);
  },

  // The sync engine hit a 401: the renderer re-checks /api/me and signs out.
  onSessionExpired: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on("auth:session-expired", handler);
    return () => ipcRenderer.removeListener("auth:session-expired", handler);
  },

  // ── Sync ──────────────────────────────────────────────────────
  getSyncConfig: () => ipcRenderer.invoke("sync:get-config"),
  saveSyncConfig: (updates: any) => ipcRenderer.invoke("sync:save-config", updates),
  getSyncStatus: () => ipcRenderer.invoke("sync:get-status"),
  addSyncPair: (opts: any) => ipcRenderer.invoke("sync:add-pair", opts),
  removeSyncPair: (pairId: string) => ipcRenderer.invoke("sync:remove-pair", { pairId }),
  updateSyncPair: (pairId: string, updates: { localPath?: string; bookmark?: string | null }) => ipcRenderer.invoke("sync:update-pair", { pairId, updates }),
  pickLocalFolder: (opts?: { defaultPath?: string }): Promise<{ path: string; bookmark?: string } | null> =>
    ipcRenderer.invoke("sync:pick-local-folder", opts ?? {}),
  estimateLocalFolder: (path: string): Promise<{ files: number; folders: number; truncated: boolean }> =>
    ipcRenderer.invoke("sync:estimate-local-folder", { path }),
  getSyncFolderTree: (workspaceId: string) => ipcRenderer.invoke("sync:get-folder-tree", { workspaceId }),
  pauseSyncPair: (pairId: string) => ipcRenderer.invoke("sync:pause-pair", { pairId }),
  resumeSyncPair: (pairId: string) => ipcRenderer.invoke("sync:resume-pair", { pairId }),
  pauseAllSync: () => ipcRenderer.invoke("sync:pause-all"),
  pauseAllSyncFor: (ms: number) => ipcRenderer.invoke("sync:pause-all-for", { ms }),
  resumeAllSync: () => ipcRenderer.invoke("sync:resume-all"),
  syncNow: (pairId: string) => ipcRenderer.invoke("sync:sync-now", { pairId }),
  /** Un-park a sync engine that stopped after repeated crashes or running out of memory. */
  restartSyncEngine: (): Promise<void> => ipcRenderer.invoke("sync:restart-engine"),
  resolveConflict: (conflictId: string, resolution: string) => ipcRenderer.invoke("sync:resolve-conflict", { conflictId, resolution }),
  openSyncFolder: (pairId: string) => ipcRenderer.invoke("sync:open-sync-folder", { pairId }),
  listSyncConflicts: (query: { pairIds?: string[]; offset: number; limit: number }) =>
    ipcRenderer.invoke("sync:list-conflicts", query),
  /** Resolves in the background; returns how many were taken on. */
  resolveSyncConflicts: (pairIds: string[], resolution: string): Promise<{ queued: number }> =>
    ipcRenderer.invoke("sync:resolve-conflicts", { pairIds, resolution }),
  retryFileErrors: (pairId: string): Promise<void> => ipcRenderer.invoke("sync:retry-file-errors", { pairId }),
  clearFileErrors: (pairId: string): Promise<void> => ipcRenderer.invoke("sync:clear-file-errors", { pairId }),
  // Main asks the user in a native dialog first. Resolves true when the held
  // files were deleted from the cloud, false when the user cancelled there
  // (or the hold was already gone): the hold then stays as it was.
  confirmPendingDeletion: (pairId: string): Promise<boolean> => ipcRenderer.invoke("sync:confirm-pending-deletion", { pairId }),
  dismissPendingDeletion: (pairId: string): Promise<void> => ipcRenderer.invoke("sync:dismiss-pending-deletion", { pairId }),
  // Turning it on is asked in a native dialog by main; resolves to the pair's
  // setting afterwards (false when the user cancelled there).
  setSyncAllowSensitive: (pairId: string, allow: boolean): Promise<boolean> =>
    ipcRenderer.invoke("sync:set-allow-sensitive", { pairId, allow }),
  onSyncStatusChanged: (cb: (status: any) => void): (() => void) => {
    const handler = (_e: Electron.IpcRendererEvent, status: any) => cb(status);
    ipcRenderer.on("sync:status-changed", handler);
    return () => ipcRenderer.removeListener("sync:status-changed", handler);
  },
  onSyncConflictDetected: (cb: (conflict: any) => void): (() => void) => {
    const handler = (_e: Electron.IpcRendererEvent, conflict: any) => cb(conflict);
    ipcRenderer.on("sync:conflict-detected", handler);
    return () => ipcRenderer.removeListener("sync:conflict-detected", handler);
  },
  onSyncError: (cb: (err: { pairId: string; message: string }) => void): (() => void) => {
    const handler = (_e: Electron.IpcRendererEvent, err: { pairId: string; message: string }) => cb(err);
    ipcRenderer.on("sync:error", handler);
    return () => ipcRenderer.removeListener("sync:error", handler);
  },
};

contextBridge.exposeInMainWorld("electronAPI", electronAPI);

// Connectivity bridge. Electron's main process has no online/offline event, so
// the renderer's is forwarded: it is what lets the sync engine retry pairs
// parked on a network error the moment the connection returns, instead of
// leaving them stuck until the app restarts.
//
// tsconfig.node.json deliberately omits the DOM lib so main-process code cannot
// reach for browser globals. Preload does run in a renderer context, so the one
// global it needs is declared narrowly rather than by widening that lib.
declare const window: { addEventListener(type: "online", listener: () => void): void };
window.addEventListener("online", () => ipcRenderer.send("net:online"));

export type ElectronAPI = typeof electronAPI;
