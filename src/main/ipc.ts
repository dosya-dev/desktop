import {
  ipcMain,
  BrowserWindow,
  dialog,
  session,
  shell,
  Notification,
} from "electron";
import { app, powerMonitor } from "electron";
import { release as osRelease, arch as osArch } from "os";
import { HIDDEN_LAUNCH_ARG } from "./window-show";
import { currentDistribution } from "./distribution";
import { getAnalytics } from "./analytics";
import { loginItemMode } from "./login-item";
import { join, resolve, sep, basename } from "path";
import { createWriteStream, readFileSync } from "fs";
import { mkdtemp, readdir, rm } from "fs/promises";
import { pipeline } from "stream/promises";
import { Readable } from "stream";
import QRCode from "qrcode";
import { longPath } from "./sync/paths";
import { holdNote } from "./held-notes";
import { makeIpcGate, rendererOrigin } from "./ipc-sender";
import { setPlayerPlaying, setUploadsRunning } from "./player-state";
import { miniPlayer } from "./mini-player-window";
import { clearMusicCache, initMusicCache } from "./music-cache-host";
import type { KeepItem } from "./music-cache";
import { apiFetch } from "./api-fetch";
import { describePlatform, tailOfFile, LOG_TAIL_LINES } from "./bug-report";
import { detectDistribution } from "./distribution";
import { clearSessionCookie } from "./session";
import { isApiSessionCookie, sessionCookieHeader } from "./session-cookie";
import { buildDownloadUrl, isUnlockToken } from "./download-url";
import { markFromInternet } from "./mark-of-the-web";
import { saveDownload } from "./save-download";
import { tMain as t } from "./i18n";
import { osDirection } from "./os-direction";
import { clampZoom, createZoomSaver } from "./zoom";
import { openSink, writeSink, closeSink, abortSink } from "./lan-receive";
import { choosePhoneReceiveFolder, openPhoneReceiveFolder, startPhoneReceive, stopPhoneReceive, type PhoneReceivePage } from "./phone-receive/host";
import { openVaultSink, writeVaultSink, closeVaultSink, abortVaultSink } from "./vault-save";
import {
  linkFileProvider,
  relinkFileProvider,
  unlinkFileProvider,
  startFileProviderPolling,
  type FileProviderDeps,
  type FileProviderNative,
} from "./file-provider";
import { appleSignInAvailable, runAppleSignIn } from "./apple-sign-in";
import { confirmDangerousAction } from "./confirm-action";
import { openDecision, safeOpenName, type OpenFileResult } from "./open-file-policy";
import {
  addonPath,
  loadAddon,
  mintLinkedSession,
  readPreference,
  writePreference,
} from "./file-provider-host";

/**
 * The app's version. Packaged, app.getVersion() reads the bundle; unpackaged
 * (dev, the test harness) it is Electron's own version, so the About window
 * would announce "43.4.0". package.json is the truth there.
 */
export function appVersion(): string {
  if (app.isPackaged) return app.getVersion();
  // `electron-vite dev` sets the app path to the project; the test harness
  // launches out/main/index.js directly, so the path is the bundle's own
  // directory and package.json sits two levels up. Walk up until found.
  let dir = app.getAppPath();
  for (let i = 0; i < 4; i++) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
      if (pkg.name === "@dosya-dev/desktop" && typeof pkg.version === "string") return pkg.version;
    } catch {}
    const parent = resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  return app.getVersion();
}

export function registerIpcHandlers(apiBase: string): void {
  // ── Sender validation (S-1) ──────────────────────────────────────
  // Every channel below goes through `handle`/`on` from the gate rather than
  // ipcMain directly, so each one refuses a message that did not come from the
  // app's own top-level renderer. Defense in depth: nothing can reach these
  // channels today (one renderer, one origin, a sandboxed preload that does
  // not reach sub-frames), but the handlers assumed that instead of asserting
  // it. See ipc-sender.ts. `rendererOrigin` mirrors createWindow's loadURL
  // branch: only `electron-vite dev` gets the Vite dev server; packaged builds
  // AND the built-but-unpackaged test harness both load app://bundle.
  const { handle, on } = makeIpcGate(
    ipcMain,
    rendererOrigin({ isPackaged: app.isPackaged, devServerUrl: process.env.ELECTRON_RENDERER_URL }),
  );

  // "Open in system app" writes here. A single fixed name (the old approach)
  // lets another local user preclaim it on a shared /tmp before we start -
  // Linux's sticky bit on /tmp then stops us from ever removing or verifying
  // a directory we don't own, so we'd silently write the authenticated
  // download where they can read it. mkdtemp's random suffix means nobody
  // can preclaim a path they can't predict, and POSIX mandates the result is
  // created mode 0700 (owner-only), independent of umask.
  const openDirRoot = app.getPath("temp");
  const openDirPrefix = "dosya-open-";
  let openDirPromise: Promise<string> | null = null;
  const getOpenDir = (): Promise<string> => {
    if (!openDirPromise) {
      openDirPromise = mkdtemp(join(openDirRoot, openDirPrefix)).catch((err) => {
        openDirPromise = null;
        throw err;
      });
    }
    return openDirPromise;
  };

  // Best-effort sweep of dirs left behind by a crashed previous run. Safe to
  // ignore failures: each is uniquely named, so we never fall back to
  // reusing one we couldn't remove or don't own.
  readdir(openDirRoot)
    .then((entries) =>
      Promise.all(
        entries
          .filter((name) => name.startsWith(openDirPrefix))
          .map((name) => rm(join(openDirRoot, name), { recursive: true, force: true }).catch(() => {})),
      ),
    )
    .catch(() => {});

  // ── Window Controls ──────────────────────────────────────────────

  on("app:minimize", (event) => {
    BrowserWindow.fromWebContents(event.sender)?.minimize();
  });

  on("app:maximize", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) {
      win.isMaximized() ? win.unmaximize() : win.maximize();
    }
  });

  on("app:close", (event) => {
    BrowserWindow.fromWebContents(event.sender)?.close();
  });

  // Windows paints the minimize/maximize/close buttons itself (titleBarOverlay),
  // from colours fixed when the window was created. The renderer sends the
  // title bar's current colours whenever the theme or mode changes, so the
  // buttons follow the app instead of staying light on a dark title bar.
  on("app:set-titlebar-colors", (event, colors: unknown) => {
    if (process.platform !== "win32") return;
    const c = colors as { color?: unknown; symbolColor?: unknown } | null;
    const hex = /^#[0-9a-f]{6}$/i;
    if (!c || typeof c.color !== "string" || typeof c.symbolColor !== "string") return;
    if (!hex.test(c.color) || !hex.test(c.symbolColor)) return;
    try {
      BrowserWindow.fromWebContents(event.sender)?.setTitleBarOverlay({ color: c.color, symbolColor: c.symbolColor });
    } catch {
      // A window created without an overlay throws; nothing to recolour.
    }
  });

  // DOSYA_E2E_PLATFORM lets Playwright exercise the win32/linux titlebar
  // layouts from a single OS; honored only under the test runner's env.
  handle(
    "app:get-platform",
    () => (process.env.NODE_ENV === "test" && process.env.DOSYA_E2E_PLATFORM) || process.platform,
  );

  // The direction of the OS UI (not the app's language): the side macOS draws
  // the traffic lights on. See os-direction.ts for why app.getLocale().
  // DOSYA_E2E_OS_DIR forces it under the test runner only.
  handle(
    "app:get-os-dir",
    () => (process.env.NODE_ENV === "test" && process.env.DOSYA_E2E_OS_DIR === "rtl" ? "rtl" : osDirection(app.getLocale())),
  );

  // ── Launch at login ──────────────────────────────────────────────
  // macOS 12 honours openAsHidden and reports it back as wasOpenedAsHidden;
  // macOS 13+ registers an SMAppService, which has no hidden flag, so main
  // reads wasOpenedAtLogin instead. Windows has no hidden-launch flag, so the
  // login item carries --hidden and main/index.ts reads it off argv. All
  // three meet in launchedHidden() (window-show.ts). getLoginItemSettings on
  // Windows only answers openAtLogin=true when the registered args match, so
  // the same args are passed to both calls; executableWillLaunchAtLogin covers
  // an entry registered before the argument existed.
  const loginItemArgs = process.platform === "win32" ? [HIDDEN_LAUNCH_ARG] : [];
  // The Mac App Store build is sandboxed and Electron's login helper cannot
  // register from inside the sandbox; SMAppService can, on macOS 13+. See
  // login-item.ts for the decision and its test.
  const loginMode = loginItemMode({
    distribution: currentDistribution(),
    platform: process.platform,
    osVersion: process.getSystemVersion(),
  });
  const loginType = loginMode === "mainAppService" ? ({ type: "mainAppService" } as const) : {};
  const launchAtLogin = (): boolean => {
    if (loginMode === "unsupported") return false;
    try {
      const s = app.getLoginItemSettings({ args: loginItemArgs, ...loginType });
      return s.openAtLogin || (process.platform === "win32" && s.executableWillLaunchAtLogin === true);
    } catch {
      return false;
    }
  };
  handle("app:get-launch-at-login-supported", () => loginMode !== "unsupported");
  handle("app:get-launch-at-login", () => launchAtLogin());
  handle("app:set-launch-at-login", async (e, enabled: boolean) => {
    if (loginMode === "unsupported") return false;
    // Turning it ON is persistence for whatever runs in the renderer, so the
    // main process asks first (confirm-action.ts). Turning it off never asks.
    if (enabled && !launchAtLogin() && !(await confirmDangerousAction({ kind: "launch-at-login" }, e.sender))) {
      return launchAtLogin();
    }
    app.setLoginItemSettings({ openAtLogin: !!enabled, openAsHidden: true, args: loginItemArgs, ...loginType });
    return launchAtLogin();
  });

  // ── Interface zoom (trackpad pinch, Profile > Appearance) ─────────
  // The window that asks is the one zoomed; the factor is clamped here, the
  // one place that decides the range, and returned so the caller sees what
  // was applied. Saved once the gesture settles (main/zoom.ts).
  const saveZoomSoon = createZoomSaver(app.getPath("userData"));
  handle("app:get-zoom", (e) => e.sender.getZoomFactor());
  handle("app:set-zoom", (e, factor: unknown) => {
    const applied = clampZoom(factor);
    e.sender.setZoomFactor(applied);
    saveZoomSoon(applied);
    return applied;
  });

  // ── Standard OS folders (for known-folder backup presets) ────────
  handle("app:get-standard-paths", () => {
    const get = (name: Parameters<typeof app.getPath>[0]) => {
      try { return app.getPath(name); } catch { return null; }
    };
    return {
      desktop: get("desktop"),
      documents: get("documents"),
      pictures: get("pictures"),
      downloads: get("downloads"),
      home: get("home"),
    };
  });

  // ── Usage analytics (main/analytics.ts) ───────────────────────────
  // Consent, the install's random id and the outgoing queue all live in main.
  // The renderer asks for the answer, changes it, and hands over events it
  // has already named with the shared catalogue; nothing is kept or sent
  // once sharing is switched off.
  const analyticsState = () => ({ consent: getAnalytics()?.consent() ?? "denied" });
  handle("analytics:state", () => analyticsState());
  handle("analytics:set-consent", async (_e, enabled: unknown) => {
    if (typeof enabled !== "boolean") return analyticsState();
    await getAnalytics()?.setConsent(enabled);
    return analyticsState();
  });
  on("analytics:track", (_e, name: unknown, params: unknown) => {
    getAnalytics()?.track(name, params);
  });

  // ── Music player ─────────────────────────────────────────────────
  // The renderer says when music starts and stops, so the window reclaimer
  // can keep a hidden window (the player) alive while it plays. Fire and
  // forget; anything but a boolean is ignored, and so is any sender but the
  // main window's renderer (the gate admits the mini window too, and only the
  // player may hold the reclaim).
  on("player:set-playing", (e, playing: unknown) => {
    if (typeof playing !== "boolean") return;
    if (!miniPlayer()?.fromMain(e.sender)) return;
    setPlayerPlaying(playing);
  });

  // Uploads run in the main window's renderer too: same hold, same checks.
  on("uploads:set-running", (e, running: unknown) => {
    if (typeof running !== "boolean") return;
    if (!miniPlayer()?.fromMain(e.sender)) return;
    setUploadsRunning(running);
  });

  // The mini player window (mini-player-window.ts). The gate admits any
  // top-level frame at the app's origin, which includes the mini window, so
  // the relay itself checks who sent what: state only from the player (the
  // main window), commands only from the mini window, and every payload's
  // shape. Anything else is dropped.
  on("player:open-mini", () => {
    miniPlayer()?.open();
  });
  on("player:state", (e, state: unknown) => {
    miniPlayer()?.relayState(e.sender, state);
  });
  // The mini window asks once on load; after that it hears every post.
  handle("player:get-state", () => miniPlayer()?.lastState() ?? null);
  // The player's bridge asks once on start (it may start with a mini window
  // already open, after the main window left the shell for an editor).
  handle("player:mini-is-open", () => !!miniPlayer()?.current());
  on("player:command", (e, command: unknown) => {
    miniPlayer()?.relayCommand(e.sender, command);
  });
  on("player:show-main", (e) => {
    miniPlayer()?.showMain(e.sender);
  });

  // ── Bug reports (spec: docs/superpowers/specs/2026-10-03-bug-report-design.md) ──
  // What the renderer cannot know about the machine. Nothing here is a path.
  handle("app:get-diagnostics-info", () => ({
    version: app.getVersion(),
    // Same formula updater.ts uses for `app:get-distribution`, read through the
    // same pure helper rather than importing updater.ts's module-level constant.
    distribution: detectDistribution({
      windowsStore: process.windowsStore,
      execPath: process.execPath,
      mas: process.mas,
      env: process.env,
    }),
    arch: osArch(),
    platform: describePlatform({ platform: process.platform, release: osRelease() }),
    locale: app.getLocale(),
  }));

  // The About window's facts. Separate from the bug report's diagnostics so
  // adding a field here never changes what a report sends to the server.
  handle("app:get-about-info", () => ({
    version: appVersion(),
    distribution: detectDistribution({
      windowsStore: process.windowsStore,
      execPath: process.execPath,
      mas: process.mas,
      env: process.env,
    }),
    platform: describePlatform({ platform: process.platform, release: osRelease() }),
    arch: osArch(),
    electron: process.versions.electron ?? "",
    chrome: process.versions.chrome ?? "",
  }));

  // The last lines of main.log (file-logger.ts). Opt-in on the renderer side:
  // the log names files from the user's synced folders.
  handle("app:read-log-tail", () =>
    tailOfFile(join(app.getPath("userData"), "logs", "main.log"), LOG_TAIL_LINES),
  );

  // A picture of the window that asked, as JPEG bytes. Throws when there is no
  // window to capture; the renderer treats that as "no screenshot", not as a
  // failed report.
  handle("app:capture-window", async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) throw new Error(t("native.error.noWindowToCapture"));
    const image = await win.webContents.capturePage();
    if (image.isEmpty()) throw new Error(t("native.error.windowCaptureIsEmpty"));
    return new Uint8Array(image.toJPEG(85));
  });

  // ── Music: Keep on this Mac ─────────────────────────────────────
  // The cache lives here in main (music-cache.ts); the renderer only names
  // songs. Inputs are checked again inside the cache: ids against a strict
  // pattern, versions as positive integers, at most 5000 items.
  const signedIn = async (): Promise<boolean> =>
    sessionCookieHeader(await session.defaultSession.cookies.get({ url: apiBase }), apiBase) !== null;

  const musicCache = initMusicCache(apiBase);
  const ids = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 5000) : [];
  const listIdOf = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
  handle("music:keep", (_event, items: unknown, listId: unknown) =>
    musicCache.keep(Array.isArray(items) ? (items as KeepItem[]) : [], listIdOf(listId)));
  handle("music:unkeep", (_event, fileIds: unknown, listId: unknown) => musicCache.unkeep(ids(fileIds), listIdOf(listId)));
  handle("music:kept", (_event, fileIds: unknown) => musicCache.kept(ids(fileIds)));
  handle("music:kept-lists", () => musicCache.keptLists());
  handle("music:songs", () => musicCache.songs());
  handle("music:usage", () => musicCache.usage());
  handle("music:clear", () => clearMusicCache());

  // ── Auth ─────────────────────────────────────────────────────────

  handle("auth:clear-session", async () => {
    await clearSessionCookie(apiBase);
    // Songs kept on this Mac belong to the account signing out.
    await clearMusicCache();
    // The extension holds a session of its own, and the files macOS downloaded
    // for it sit on disk. The server revokes the session with its parent, but
    // only removing the domain takes the location and those files away. Signing
    // out must never fail on this, so it is awaited and swallowed rather than
    // left to reject the handler.
    await unlinkFileProvider(null, fileProviderDeps()).catch(() => {});
  });

  handle("auth:get-api-base", () => apiBase);

  // Native Sign in with Apple (macOS). The sheet lives in the same addon as the
  // Finder location; the renderer asks whether it exists before taking the
  // Apple button's in-app path, and falls back to the browser flow otherwise.
  // See apple-sign-in.ts for the nonce and the outcome shapes.
  handle("auth:apple-sign-in-available", () => appleSignInAvailable(nativeAddon()));
  handle("auth:apple-sign-in", () => runAppleSignIn(nativeAddon()));

  // Wait for the dosya_session cookie to be ready (SameSite fixed).
  // After login, the server sets SameSite=Lax which doesn't work for
  // cross-origin fetch. session.ts fixes it to SameSite=None async.
  // This handler polls until the fix is applied, and applies it directly
  // if the cookies.on("changed") listener hasn't done so yet.
  handle("auth:wait-for-session", async () => {
    const WAIT_TIMEOUT_MS = 10_000;

    /** Returns true when the cookie is present and usable (fixing it if not). */
    const tryResolve = async (): Promise<boolean> => {
      const all = await session.defaultSession.cookies.get({ url: apiBase });
      // The API host's own cookie only: `get({ url })` also returns a
      // parent-domain cookie a sibling host could have set (Strix #17).
      const cookies = all.filter((c) => isApiSessionCookie(c, apiBase));
      if (cookies.some((c) => c.sameSite === "no_restriction")) return true;

      const unfixed = cookies.find((c) => c.sameSite !== "no_restriction");
      if (!unfixed) return false; // not logged in yet - nothing to fix
      try {
        await session.defaultSession.cookies.set({
          url: apiBase,
          name: unfixed.name,
          value: unfixed.value,
          httpOnly: unfixed.httpOnly,
          secure: true,
          path: "/", // keep a __Host- cookie valid on re-set
          expirationDate: unfixed.expirationDate || Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
          sameSite: "no_restriction",
        });
        return true;
      } catch {
        return false; // a "changed" event will bring us back here
      }
    };

    if (await tryResolve()) return;

    // Wait on the cookie store's own event rather than re-querying 30 times at
    // 100ms. The old loop cost up to 3s of latency purely in polling
    // granularity and gave up while a slow login was still in flight; this
    // reacts the moment the cookie lands and can afford a longer ceiling.
    await new Promise<void>((resolveWait) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        session.defaultSession.cookies.removeListener("changed", onChanged);
        resolveWait();
      };
      const onChanged = (
        _e: Electron.Event,
        cookie: Electron.Cookie,
        _cause: string,
        removed: boolean,
      ): void => {
        if (!isApiSessionCookie(cookie, apiBase) || removed) return;
        void tryResolve().then((ok) => { if (ok) finish(); });
      };
      const timer = setTimeout(finish, WAIT_TIMEOUT_MS);
      session.defaultSession.cookies.on("changed", onChanged);
      // Re-check once after subscribing: the cookie may have landed in the gap
      // between the first check and the listener being attached.
      void tryResolve().then((ok) => { if (ok) finish(); });
    });
  });

  // ── File System ──────────────────────────────────────────────────

  handle("fs:open-file-dialog", async (_event, options) => {
    // Whitelist specific fields instead of spreading untrusted renderer options
    const safeOpts: Electron.OpenDialogOptions = {
      properties: ["openFile", "multiSelections"],
    };
    if (options && typeof options === "object") {
      if (typeof options.title === "string") safeOpts.title = options.title.slice(0, 200);
      if (typeof options.defaultPath === "string") safeOpts.defaultPath = options.defaultPath;
      if (Array.isArray(options.filters)) safeOpts.filters = options.filters;
    }
    return dialog.showOpenDialog(safeOpts);
  });

  handle("fs:save-file-dialog", async (_event, options) => {
    const safeOpts: Electron.SaveDialogOptions = {};
    if (options && typeof options === "object") {
      if (typeof options.title === "string") safeOpts.title = options.title.slice(0, 200);
      if (typeof options.defaultPath === "string") safeOpts.defaultPath = options.defaultPath;
      if (Array.isArray(options.filters)) safeOpts.filters = options.filters;
    }
    return dialog.showSaveDialog(safeOpts);
  });

  // ── LAN Transfer: where an incoming file is written ────────────────
  //
  // The renderer owns the WebRTC channel but never the destination. It opens
  // a sink by NAME, the user picks the path in a dialog here, and the handle
  // never leaves this process - so a peer on the network cannot aim its bytes
  // anywhere. See src/main/lan-receive.ts.

  handle("lan:recv-open", (_event, { name, size }: { name: unknown; size: unknown }) =>
    openSink(name, size));
  handle("lan:recv-chunk", (_event, { id, bytes }: { id: unknown; bytes: unknown }) =>
    writeSink(id, bytes));
  // A peer's file is as foreign as a download, so it gets the same mark.
  handle("lan:recv-close", async (_event, { id }: { id: unknown }) => {
    const out = await closeSink(id);
    await markFromInternet(out.path, "");
    return out;
  });
  handle("lan:recv-abort", (_event, { id }: { id: unknown }) => abortSink(id));

  // ── Receive from phone ────────────────────────────────────────────
  // The receiver listens on the local network, so it runs only between start
  // and stop: while the page is open. See src/main/phone-receive/.
  const phonePage = (event: Electron.IpcMainInvokeEvent): PhoneReceivePage => {
    const tell = (channel: string, what: unknown) => { if (!event.sender.isDestroyed()) event.sender.send(channel, what); };
    return { state: (state) => tell("phone-receive:state", state), tile: (tile) => tell("phone-receive:tile", tile) };
  };
  handle("phone-receive:start", (event) => startPhoneReceive(phonePage(event)));
  handle("phone-receive:stop", () => stopPhoneReceive());
  handle("phone-receive:choose-folder", (event) =>
    choosePhoneReceiveFolder(BrowserWindow.fromWebContents(event.sender), phonePage(event)));
  handle("phone-receive:open-folder", () => openPhoneReceiveFolder());

  // ── File Open ─────────────────────────────────────────────────────

  handle(
    "file:open",
    async (event, { fileId, fileName, unlockToken }: { fileId: string; fileName: string; unlockToken?: string }): Promise<OpenFileResult> => {
      // Validate inputs
      if (typeof fileId !== "string" || fileId.length === 0 || fileId.length > 200) {
        throw new Error(t("native.error.invalidFileId"));
      }
      if (typeof fileName !== "string" || fileName.length === 0 || fileName.length > 500) {
        throw new Error(t("native.error.invalidFileName"));
      }

      // The on-disk name, decided here and not by the caller (Strix #5): one
      // path segment, bidi/invisible characters stripped so the extension the
      // OS acts on is the one a person can read, Windows-special characters
      // and trailing dots defused. See open-file-policy.ts.
      const safeName = safeOpenName(fileName);
      if (!safeName) {
        throw new Error(t("common.error.invalidFileName"));
      }

      // Only a known document type (pdf, images, media, office files, text,
      // archives) is handed to the OS on a bare IPC call. A program, script,
      // installer, shortcut or disk image - and any type the policy does not
      // recognise, so a handler nobody listed fails closed - is confirmed
      // first: the main process asks in a native dialog the renderer cannot
      // script, naming the cleaned file name, BEFORE anything is downloaded.
      // Cancel is the default.
      const decision = openDecision(safeName);
      const asked = decision !== "document";
      if (
        asked &&
        !(await confirmDangerousAction(
          { kind: decision === "program" ? "open-program" : "open-unknown-type", fileName: safeName },
          event.sender,
        ))
      ) {
        return { ok: false, reason: "cancelled" };
      }

      // Download the file to a temp directory and open it with the system default app
      const tempDir = await getOpenDir();

      const filePath = join(tempDir, safeName);

      // Verify the resolved path stays inside the temp directory
      const resolvedPath = resolve(filePath);
      const resolvedTempDir = resolve(tempDir);
      if (!resolvedPath.startsWith(resolvedTempDir + sep) && resolvedPath !== resolvedTempDir) {
        throw new Error(t("native.error.invalidFilePath"));
      }

      if (!(await signedIn())) throw new Error(t("native.error.notAuthenticated"));

      const res = await apiFetch(buildDownloadUrl(apiBase, { fileId, unlockToken: isUnlockToken(unlockToken) ? unlockToken : undefined }));

      if (!res.ok) {
        throw new Error(t("native.error.downloadFailedStatus", { status: String(res.status) }));
      }

      // Explicit mode is defense in depth: the containing dir is already 0700,
      // but this keeps the file itself owner-only if that ever changes.
      const fileStream = createWriteStream(longPath(filePath), { mode: 0o600 });
      await pipeline(Readable.fromWeb(res.body as any), fileStream);
      // Before opening: SmartScreen and Office only warn about a file that
      // says it came from the internet. See mark-of-the-web.ts.
      await markFromInternet(filePath, apiBase);

      // shell.openPath resolves to an error STRING ("" on success), so ignoring
      // it made every failure look like a successful open. Note the `\\?\`
      // long-path prefix is deliberately NOT applied here: it is understood by
      // the Win32 file APIs (hence longPath on the write above) but not by
      // ShellExecute, which backs openPath - prefixing would turn a
      // path-too-long failure into an unconditional one.
      const openErr = await shell.openPath(filePath);
      if (openErr) throw new Error(t("native.error.couldNotOpenTheFileOpenErr", { openErr }));
      return { ok: true, kind: asked ? "program" : "document" };
    },
  );

  // ── File Download (to a user-chosen location) ─────────────────────

  handle(
    "file:download",
    async (
      _event,
      {
        fileId,
        fileName,
        version,
        archiveEntryIndex,
        unlockToken,
      }: { fileId: string; fileName: string; version?: number; archiveEntryIndex?: number; unlockToken?: string },
    ) => {
      if (typeof fileId !== "string" || fileId.length === 0 || fileId.length > 200) {
        throw new Error(t("native.error.invalidFileId"));
      }
      if (typeof fileName !== "string" || fileName.length === 0 || fileName.length > 500) {
        throw new Error(t("native.error.invalidFileName"));
      }
      if (version !== undefined && (!Number.isInteger(version) || version < 1 || version > 100000)) {
        throw new Error(t("native.error.invalidVersion"));
      }
      // Validated (and the URL decided) before the save dialog even opens, the
      // same discipline the checks above already follow - a malformed entry
      // index fails fast instead of prompting for a save location it will
      // never use.
      // download-url.ts stays Electron- and catalog-free for node --test, so
      // its one refusal is put into the chosen language here.
      let url: string;
      try {
        url = buildDownloadUrl(apiBase, {
          fileId, version, archiveEntryIndex,
          // Anything else is left out, and the server says that the file is locked.
          unlockToken: isUnlockToken(unlockToken) ? unlockToken : undefined,
        });
      } catch {
        throw new Error(t("native.error.invalidArchiveEntryIndex"));
      }

      // safeOpenName, not a bare basename: a shared file's name is another
      // member's text, and a bidi override in it makes the save dialog and
      // Explorer read "report\u202Efdp.exe" as reportexe.pdf while the OS
      // runs the .exe (bounty report 2026-12-28). The same strip file:open
      // already applies, so every save dialog shows the name the OS acts on.
      const safeName = safeOpenName(basename(fileName).replace(/[/\\]/g, "_"));
      if (!safeName || safeName === "." || safeName === "..") {
        throw new Error(t("common.error.invalidFileName"));
      }

      const { canceled, filePath } = await dialog.showSaveDialog({
        title: t("native.window.saveFile"),
        defaultPath: join(app.getPath("downloads"), safeName),
      });
      if (canceled || !filePath) return { ok: false, canceled: true };

      if (!(await signedIn())) throw new Error(t("native.error.notAuthenticated"));

      await saveDownload(filePath, async (signal) => {
        const res = await apiFetch(url, { signal });
        if (!res.ok) {
          throw new Error(t("native.error.downloadFailedStatus", { status: String(res.status) }));
        }
        return res;
      }, (path) => markFromInternet(path, apiBase));
      getAnalytics()?.track("file_download", { kind: "file" });
      return { ok: true, path: filePath };
    },
  );

  handle(
    "archive:download",
    async (_event, { fileIds, folderIds }: { fileIds: string[]; folderIds: string[] }) => {
      if (!Array.isArray(fileIds) || !Array.isArray(folderIds) || (fileIds.length === 0 && folderIds.length === 0)) {
        throw new Error(t("native.error.nothingToDownload"));
      }
      const { canceled, filePath } = await dialog.showSaveDialog({
        title: t("native.window.saveArchive"),
        defaultPath: join(app.getPath("downloads"), "dosya-download.zip"),
      });
      if (canceled || !filePath) return { ok: false, canceled: true };

      if (!(await signedIn())) throw new Error(t("native.error.notAuthenticated"));

      await saveDownload(filePath, async (signal) => {
        const res = await apiFetch(`${apiBase}/api/files/download-archive`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ file_ids: fileIds, folder_ids: folderIds }),
          signal,
        });
        if (!res.ok) throw new Error(t("native.error.downloadFailedStatus", { status: String(res.status) }));
        return res;
      }, (path) => markFromInternet(path, apiBase));
      getAnalytics()?.track("file_download", { kind: "archive" });
      return { ok: true, path: filePath };
    },
  );

  // S-3: the path is one the renderer itself produced (a download it just
  // wrote, a sync folder it already knows) and showItemInFolder only reveals
  // it in the file manager - it does not read or hand back contents. The shape
  // check below is all the handler needs; who may supply a path at all is now
  // bounded by the gate above, which is the part that was missing.
  handle("file:show-in-folder", async (_event, path: string) => {
    if (typeof path !== "string" || path.length === 0 || path.length > 2000) {
      throw new Error(t("native.error.invalidPath"));
    }
    shell.showItemInFolder(path);
  });

  // ── Vault: where a decrypted file is written ──────────────────────
  //
  // The renderer decrypts and asks by NAME; the dialog, the path and the file
  // handle stay here. It streams: one decrypted chunk per `vault:save-chunk`,
  // so neither process ever holds the whole plaintext and nothing is held
  // while the dialog is on screen (DSK-010). There is deliberately no
  // whole-buffer channel any more - it would put the 2x-the-file-across-two
  // -processes cost straight back. See src/main/vault-save.ts.
  handle("vault:save-open", (_event, { name }: { name: unknown }) => openVaultSink(name));
  handle("vault:save-chunk", (_event, { id, bytes, index }: { id: unknown; bytes: unknown; index: unknown }) =>
    writeVaultSink(id, bytes, index));
  handle("vault:save-close", async (_event, { id }: { id: unknown }) => {
    const out = await closeVaultSink(id);
    await markFromInternet(out.path, apiBase);
    return out;
  });
  handle("vault:save-abort", (_event, { id }: { id: unknown }) => abortVaultSink(id));

  // ── 2FA QR generation ────────────────────────────────────────────
  // Render the authenticator QR entirely on-device. The otpauth:// URI embeds
  // the raw TOTP shared secret, so it must NEVER be sent to a third-party image
  // service (it previously went to api.qrserver.com). Generated locally here.
  handle("totp:generate-qr", async (_event, uri: string) => {
    if (typeof uri !== "string" || !uri.startsWith("otpauth://") || uri.length > 1000) {
      throw new Error(t("native.error.invalidTOTPURI"));
    }
    return QRCode.toDataURL(uri, { width: 220, margin: 1, errorCorrectionLevel: "M" });
  });

  // ── Notifications ────────────────────────────────────────────────
  // A live chat reply while the window is not focused. Clicking it brings the
  // window forward and tells that renderer to open the chat. Held until clicked
  // or closed: a collected Notification loses its click handler. Only the
  // newest ten are held (held-notes.ts).
  const chatNotes = new Set<Notification>();
  on(
    "support-chat:notify",
    (event, opts: { title: string; body: string }) => {
      if (!Notification.isSupported()) return;
      const title = typeof opts?.title === "string" ? opts.title.slice(0, 200) : "dosya";
      const body = typeof opts?.body === "string" ? opts.body.slice(0, 500) : "";
      const note = new Notification({ title, body });
      const sender = event.sender;
      holdNote(chatNotes, note);
      note.on("click", () => {
        chatNotes.delete(note);
        const win = BrowserWindow.fromWebContents(sender);
        if (!win || win.isDestroyed()) return;
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
        sender.send("support-chat:open");
      });
      note.on("close", () => chatNotes.delete(note));
      note.show();
    },
  );

  // ── Finder location (macOS) ──────────────────────────────────────
  // The addon is loaded once, lazily: on any other platform, and on a dev build
  // that has never run scripts/build-file-provider-addon.mjs, there is nothing
  // to load and the app simply offers no Finder location.
  let addon: FileProviderNative | null | undefined;
  const nativeAddon = (): FileProviderNative | null => {
    if (addon === undefined) {
      addon =
        process.platform === "darwin"
          ? loadAddon(
              addonPath({
                packaged: app.isPackaged,
                resourcesPath: process.resourcesPath,
                appRoot: app.getAppPath(),
              }),
            )
          : null;
    }
    return addon;
  };

  const fileProviderDeps = (): FileProviderDeps => ({
    native: nativeAddon(),
    mint: () =>
      mintLinkedSession(apiBase, {
        cookieHeader: async () =>
          sessionCookieHeader(await session.defaultSession.cookies.get({ url: apiBase }), apiBase),
        fetch: apiFetch,
      }),
  });

  const preferenceDir = (): string => app.getPath("userData");

  // Finder hears about server-side changes only when told; see
  // startFileProviderPolling. A Mac waking from sleep has the most catching up
  // to do, so it is told straight away.
  if (process.platform === "darwin") {
    const poller = startFileProviderPolling(fileProviderDeps);
    powerMonitor.on("resume", () => poller.poke());
    app.on("will-quit", () => poller.stop());
  }

  /**
   * True when a domain is registered but macOS has not been told it may run it.
   * A newly added domain starts disabled and stays that way until the user
   * approves the extension in System Settings; until then the location appears
   * in Finder and every request against it fails with "Sync is not enabled".
   */
  const needsApproval = async (native: FileProviderNative | null): Promise<boolean> => {
    if (!native) return false;
    try {
      return (await native.domainEnabled()) === false;
    } catch {
      return false;
    }
  };

  handle("fileProvider:status", async () => {
    const native = nativeAddon();
    return {
      available: Boolean(native?.isSupported()),
      enabled: await readPreference(preferenceDir()),
      needsApproval: await needsApproval(nativeAddon()),
    };
  });

  handle("fileProvider:open-settings", async () => {
    // The Extensions pane. macOS has no deep link to the File Providers section
    // itself, so the user lands one click away from it.
    await shell.openExternal("x-apple.systempreferences:com.apple.ExtensionsPreferences");
  });

  handle("fileProvider:link", async (_event, opts: { userId: unknown; fresh?: unknown }) => {
    const userId = opts?.userId;
    if (typeof userId !== "string" || userId.length === 0 || userId.length > 200) {
      throw new Error(t("native.error.invalidUserId"));
    }
    if (!(await readPreference(preferenceDir()))) return { ok: false };
    const link = opts?.fresh === true ? relinkFileProvider : linkFileProvider;
    return { ok: await link(userId, fileProviderDeps()) };
  });

  handle(
    "fileProvider:set-enabled",
    async (_event, opts: { enabled: unknown; userId?: unknown }) => {
      const enabled = opts?.enabled;
      if (typeof enabled !== "boolean") throw new Error(t("native.error.invalidEnabled"));
      const userId = typeof opts?.userId === "string" && opts.userId.length <= 200 ? opts.userId : null;
      await writePreference(preferenceDir(), enabled);
      // Take effect now rather than on the next sign-in: a switch that does
      // nothing until you restart reads as a switch that does not work.
      // `linked` is null when there is nobody to link: the preference is stored
      // and the next sign-in acts on it. False means it was tried and did not
      // work, which the switch has to show rather than report a bare success.
      let linked: boolean | null = null;
      if (enabled) {
        if (userId) linked = await linkFileProvider(userId, fileProviderDeps());
      } else {
        await unlinkFileProvider(null, fileProviderDeps());
      }
      return { enabled, linked, needsApproval: await needsApproval(nativeAddon()) };
    },
  );
}
