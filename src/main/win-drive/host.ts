/**
 * The dosya drive in the running app (Windows only): loads the addon, keeps
 * its settings, starts and stops it with the session, watches the folder and
 * refreshes what Explorer has opened. All rules live in provider.ts.
 *
 * Settings: <userData>/win-drive.json { enabled, root, syncRootId, populated }.
 * The drive is opt-in (Settings > dosya drive), separate from sync folders,
 * and off by default.
 */
import { app, net } from "electron";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { RemoteClient } from "../sync/remote-client";
import { createElectronEnv } from "../sync/electron-env";
import { driveApi } from "./api";
import { DriveProvider, type CloudFiles, type DriveFs, type RangeReader } from "./provider";
import { decodeIdentity } from "./model";
import { MAX_THUMB_BYTES, startThumbServer, thumbSizeFor } from "./thumb-pipe";
import type { DosyaItemRef } from "../sync/types";

/** Must match CLOUD_FILES_ADDON in scripts/build-cloud-files-addon.mjs. */
export const CLOUD_FILES_ADDON = "dosya-cloud-files.node";

/** Opened folders are compared with dosya this often while the app runs. */
const REFRESH_MS = 3 * 60_000;

interface DriveConfig {
  enabled: boolean;
  root: string;
  syncRootId: string | null;
  populated: string[];
}

export type { DriveStatus, DriveToggleResult } from "./types";
import type { DriveStatus, DriveToggleResult } from "./types";

let addon: CloudFiles | null | undefined;
let config: DriveConfig | null = null;
let provider: DriveProvider | null = null;
let watcher: FSWatcher | null = null;
let refreshTimer: ReturnType<typeof setInterval> | null = null;
let apiBase = "";
let thumbServer: { close(): void } | null = null;
/** The drive is a direct-build feature: the Store build carries the addon only for the Share panel. */
let driveAllowed = true;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
/** Why the last start failed, shown in Settings until the next good start. */
let startError: string | null = null;

const configPath = (): string => join(app.getPath("userData"), "win-drive.json");
const defaultRoot = (): string => join(homedir(), "dosya");

/** The dosya-cloud-files addon (also carries the Share panel hook), or null where there is none. */
export function loadAddon(): CloudFiles | null {
  if (addon !== undefined) return addon;
  addon = null;
  if (process.platform !== "win32") return null;
  const path = app.isPackaged ? join(process.resourcesPath, CLOUD_FILES_ADDON) : join(app.getAppPath(), "out", CLOUD_FILES_ADDON);
  if (!existsSync(path)) {
    console.log("[drive] no addon at", path);
    return null;
  }
  try {
    const loaded = createRequire(path)(path) as CloudFiles;
    addon = typeof loaded?.connect === "function" ? loaded : null;
  } catch (err) {
    console.warn("[drive] addon failed to load:", err);
  }
  return addon;
}

async function readConfig(): Promise<DriveConfig> {
  if (config) return config;
  try {
    const raw = JSON.parse(await readFile(configPath(), "utf8")) as Partial<DriveConfig>;
    config = {
      enabled: raw.enabled === true,
      root: typeof raw.root === "string" && raw.root ? raw.root : defaultRoot(),
      syncRootId: typeof raw.syncRootId === "string" ? raw.syncRootId : null,
      populated: Array.isArray(raw.populated) ? raw.populated.filter((p) => typeof p === "string") : [],
    };
  } catch {
    config = { enabled: false, root: defaultRoot(), syncRootId: null, populated: [] };
  }
  return config;
}

async function saveConfig(): Promise<void> {
  if (!config) return;
  await mkdir(app.getPath("userData"), { recursive: true });
  await writeFile(configPath(), JSON.stringify(config, null, 2));
}

function saveSoon(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void saveConfig().catch(() => {}), 2000);
}

/** Bytes [start, end) of a presigned URL, streamed. No cookies: the URL is the grant. */
const readRange: RangeReader = async function* (url, start, end, signal) {
  const res = await net.fetch(url, { headers: { Range: `bytes=${start}-${end - 1}` }, signal, credentials: "omit" });
  if (res.status !== 206 && !(res.status === 200 && start === 0)) throw new Error(`download answered ${res.status}`);
  if (!res.body) throw new Error("download had no body");
  const reader = res.body.getReader();
  let left = end - start;
  try {
    while (left > 0) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value.length > left ? value.subarray(0, left) : value;
      left -= chunk.length;
      yield chunk;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
};

const driveFs: DriveFs = {
  readdir: (dir) => readdir(dir),
  rm: (p) => rm(p, { recursive: true, force: true }),
  async stat(p) {
    try {
      const s = await stat(p);
      return { size: s.size, mtimeMs: s.mtimeMs, isDirectory: s.isDirectory() };
    } catch {
      return null;
    }
  },
  async tempCopy(from, name) {
    const dir = await mkdtemp(join(tmpdir(), "dosya-drive-"));
    const to = join(dir, name);
    await copyFile(from, to);
    return to;
  },
};

const log = {
  info: (m: string) => console.log(m),
  warn: (m: string, err?: unknown) => console.warn(m, err instanceof Error ? err.message : err ?? ""),
};

async function registerRoot(cf: CloudFiles, id: string, root: string): Promise<void> {
  await cf.register({ id, path: root, displayName: "dosya", iconResource: `${process.execPath},0`, version: app.getVersion() });
}

/**
 * With the identity package registered (win-shell/identity.ts), register the
 * running drive again from a copy of dosya started through the package
 * (`dosya.exe --dosya-register-drive`, registerDriveInPackageProcess below).
 * A sync root registered with the package's identity is the package's, so
 * Explorer asks dosya-shell.dll for the drive's thumbnails; one registered by
 * the plain dosya.exe has no thumbnail handler. Never throws.
 */
export async function reregisterDriveThroughPackage(aumid: string): Promise<void> {
  const cf = loadAddon();
  const cfg = await readConfig();
  if (!cf?.runInPackage || !provider || !cfg.syncRootId) return;
  try {
    const code = await cf.runInPackage(aumid, ARG_REGISTER_DRIVE, 60_000);
    if (code !== 0) log.warn(`[drive] registration through the package ended with ${code}`);
  } catch (err) {
    log.warn("[drive] could not start dosya through the package", err);
  }
}

/** The flag for that copy. It carries nothing: the copy reads this PC's drive settings. */
export const ARG_REGISTER_DRIVE = "--dosya-register-drive";

/**
 * The copy's whole job: register the drive this PC has turned on, exactly as
 * startDrive does, then quit. Returns the exit code. Nothing in the command
 * line can name another folder or id.
 */
export async function registerDriveInPackageProcess(): Promise<number> {
  const cf = loadAddon();
  const cfg = await readConfig();
  if (!cf || !driveAllowed || !cfg.enabled || !cfg.syncRootId) return 2;
  try {
    await registerRoot(cf, cfg.syncRootId, cfg.root);
    return 0;
  } catch (err) {
    log.warn("[drive] registration in the package process failed", err);
    return 1;
  }
}

export function initDrive(opts: { apiBase: string; allowed?: boolean }): void {
  apiBase = opts.apiBase;
  driveAllowed = opts.allowed !== false;
}

/** `p` is the drive root or inside it (Windows paths, any case). */
function inDrive(root: string, p: string): boolean {
  // normalize first: "..\\" must not walk a request out of the drive.
  const r = win32.normalize(root).replace(/[\\/]+$/, "").toLowerCase();
  const k = win32.normalize(p).replace(/[\\/]+$/, "").toLowerCase();
  return k === r || k.startsWith(`${r}\\`);
}

/** The dosya file or folder at a path in the drive (Explorer's Share / Copy link), else null. */
export async function driveItemAt(p: string): Promise<DosyaItemRef | null> {
  const cf = loadAddon();
  if (!cf || !driveAllowed) return null;
  const cfg = await readConfig();
  if (!cfg.enabled || !inDrive(cfg.root, p)) return null;
  const id = decodeIdentity(cf.placeholderInfo(p)?.identity ?? null);
  const name = p.split(/[\\/]/).filter(Boolean).pop() ?? "";
  if (id?.kind === "file") return { workspaceId: id.w, kind: "file", id: id.f, name };
  if (id?.kind === "folder") return { workspaceId: id.w, kind: "folder", id: id.d, name };
  return null; // the root, a workspace folder, or a local item not uploaded yet
}

/**
 * Thumbnails for Explorer (dosya-shell.dll asks over thumb-pipe.ts): the
 * server-made preview of a drive file, never the file itself. At most four
 * fetches at once; Explorer asks for a whole folder in one go.
 */
function startThumbnails(cf: CloudFiles, root: string, client: RemoteClient): void {
  if (thumbServer) return;
  let running = 0;
  const waiting: (() => void)[] = [];
  const slot = async (): Promise<() => void> => {
    if (running >= 4) await new Promise<void>((r) => waiting.push(r));
    running++;
    return () => {
      running--;
      waiting.shift()?.();
    };
  };
  thumbServer = startThumbServer(async (req) => {
    if (!inDrive(root, req.path)) return null;
    const id = decodeIdentity(cf.placeholderInfo(req.path)?.identity ?? null);
    if (id?.kind !== "file") return null;
    const done = await slot();
    try {
      const v = id.v > 0 ? `&version=${id.v}` : "";
      return await client.requestBytes(`/api/files/${encodeURIComponent(id.f)}/thumb?w=${thumbSizeFor(req.size)}${v}`, MAX_THUMB_BYTES);
    } finally {
      done();
    }
  }, { log: (m, err) => log.warn(m, err) });
}

/** Start the drive if it is on. Called at start-up and after sign-in. Never throws. */
export async function startDrive(): Promise<void> {
  try {
    const cf = loadAddon();
    const cfg = await readConfig();
    if (!cf || !driveAllowed || !cfg.enabled || provider) return;
    const client = new RemoteClient(apiBase, createElectronEnv());
    const api = driveApi(client);
    const userId = await api.currentUserId();
    if (!userId) return; // signed out: started again after sign-in
    const id = cf.syncRootId(userId);
    if (cfg.syncRootId && cfg.syncRootId !== id) {
      // Another account used the drive on this PC: its registration goes first.
      await cf.unregister(cfg.syncRootId).catch(() => {});
    }
    await mkdir(cfg.root, { recursive: true });
    // Re-registered on every start: keeps the exe path and version current.
    await registerRoot(cf, id, cfg.root);
    cfg.syncRootId = id;
    await saveConfig();
    provider = new DriveProvider({
      cf, api, fs: driveFs, readRange, root: cfg.root, log,
      populated: cfg.populated,
      onPopulatedChange: (dirs) => {
        cfg.populated = dirs;
        saveSoon();
      },
    });
    provider.start();
    startThumbnails(cf, cfg.root, client);
    const p = provider;
    watcher = watch(cfg.root, { recursive: true }, (_event, name) => {
      if (name) p.noteLocalChange(join(cfg.root, name.toString()));
    });
    watcher.on("error", (err) => log.warn("[drive] watcher stopped", err));
    const refresh = () => void p.refreshAll().catch((err) => {
      if (err instanceof Error && err.message === "SESSION_EXPIRED") stopDrive();
      else log.warn("[drive] refresh failed", err);
    });
    refreshTimer = setInterval(refresh, REFRESH_MS);
    setTimeout(refresh, 20_000);
    startError = null;
    log.info(`[drive] connected at ${cfg.root}`);
  } catch (err) {
    log.warn("[drive] start failed", err);
    startError = err instanceof Error ? err.message : String(err);
    stopDrive();
  }
}

/** Disconnect (sign-out, quit). The registration and files stay; Explorer shows the drive as offline. */
export function stopDrive(): void {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
  watcher?.close();
  watcher = null;
  thumbServer?.close();
  thumbServer = null;
  provider?.stop();
  provider = null;
}

export async function driveStatus(): Promise<DriveStatus> {
  if (!loadAddon() || !driveAllowed) return { supported: false };
  const cfg = await readConfig();
  return {
    supported: true,
    enabled: cfg.enabled,
    connected: !!provider?.isConnected(),
    root: cfg.root,
    lastError: provider?.lastError ?? startError,
    skipped: provider?.skipped ?? 0,
  };
}

export async function enableDrive(): Promise<DriveToggleResult> {
  const cf = loadAddon();
  if (!cf || !driveAllowed) return { ok: false, reason: "unsupported" };
  const cfg = await readConfig();
  if (cfg.enabled) return { ok: true };
  // A folder that already holds the user's own files is never taken over.
  if (existsSync(cfg.root) && cfg.syncRootId === null && (await readdir(cfg.root)).length > 0) {
    return { ok: false, reason: "not-empty", message: cfg.root };
  }
  cfg.enabled = true;
  await saveConfig();
  await startDrive();
  if (!provider) {
    cfg.enabled = false;
    await saveConfig();
    return { ok: false, reason: "failed" };
  }
  return { ok: true };
}

/**
 * Turn the drive off: refused while any local change has not reached dosya.
 * Otherwise the folder is removed (everything in it is in dosya), the shell
 * registration dropped, and the setting cleared.
 */
export async function disableDrive(): Promise<DriveToggleResult> {
  const cf = loadAddon();
  const cfg = await readConfig();
  if (!cf || !cfg.enabled) return { ok: true };
  if (provider && (await provider.unsyncedCount()) > 0) return { ok: false, reason: "unsynced" };
  stopDrive();
  try {
    if (cfg.syncRootId) await cf.unregister(cfg.syncRootId);
  } catch (err) {
    log.warn("[drive] unregister failed", err);
  }
  await rm(cfg.root, { recursive: true, force: true }).catch((err) => log.warn("[drive] could not remove the folder", err));
  cfg.enabled = false;
  cfg.syncRootId = null;
  cfg.populated = [];
  await saveConfig();
  return { ok: true };
}

export async function driveRoot(): Promise<string> {
  return (await readConfig()).root;
}

/** The uninstaller's `--dosya-drive-unregister`: drop the shell registration, keep nothing running. */
export async function unregisterDriveForUninstall(): Promise<void> {
  const cf = loadAddon();
  const cfg = await readConfig();
  if (cf && cfg.syncRootId) await cf.unregister(cfg.syncRootId).catch(() => {});
}
