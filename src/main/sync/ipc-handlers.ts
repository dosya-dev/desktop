import { app, ipcMain, dialog, shell, BrowserWindow } from "electron";
import { isAbsolute } from "path";
import { realpathSync } from "fs";
import { homedir, tmpdir } from "os";
import type { SyncEngineHandle } from "./engine-host";
import type { SyncPair, SyncMode, ConflictResolution } from "./types";
import { estimateFolder } from "./folder-estimate";
import { hasPair } from "./status-assembly";
import { currentDistribution } from "../distribution";
import { shouldReceiveStatus } from "./broadcast-targets";
import { makeIpcGate, rendererOrigin } from "../ipc-sender";
import { tMain } from "../i18n";
import { PickedFolders } from "./picked-folders";
import { syncRootRefusal, pickRendererConfig, spendSyncRootPick } from "./sync-root-gate";
import { rendererPairUpdate } from "./pair-update-fields";
import { heldDeletionQuestion, stillTheHoldAsked } from "./held-deletion-question";
import { confirmDangerousAction } from "../confirm-action";

const VALID_SYNC_MODES: SyncMode[] = ["two-way", "push", "push-safe", "pull", "pull-safe"];
const VALID_CONFLICT_STRATEGIES = ["last-write-wins", "keep-both"];
const VALID_RESOLUTIONS = ["keep-local", "keep-remote", "keep-both"];
/** An exclude can be a whole path, and this is the longest one Linux has. */
const MAX_PATTERN_LENGTH = 4096;

function assertString(val: unknown, name: string): asserts val is string {
  if (typeof val !== "string" || val.length === 0 || val.length > 1000) {
    throw new Error(`Invalid ${name}: must be a non-empty string`);
  }
}

function assertStringArray(val: unknown, name: string): asserts val is string[] {
  if (!Array.isArray(val) || !val.every((v) => typeof v === "string")) {
    throw new Error(`${name} must be an array of strings`);
  }
}

export function registerSyncIpcHandlers(
  engine: SyncEngineHandle,
  /** After the settings were stored: some take effect outside the engine. */
  onGlobalConfigSaved: () => void = () => {},
): void {
  // ── Sender validation (S-1) ──────────────────────────────────────
  // Same gate as src/main/ipc.ts: every channel here refuses a message that
  // did not come from the app's own top-level renderer. `on` is not
  // destructured because nothing in this file registers one - add it (and the
  // gate, never bare ipcMain) if that changes; ipc-gate-coverage.test.ts fails
  // loudly if a bare registration ever appears.
  const { handle } = makeIpcGate(
    ipcMain,
    rendererOrigin({ isPackaged: app.isPackaged, devServerUrl: process.env.ELECTRON_RENDERER_URL }),
  );

  // Folders the user just chose in the native picker. The renderer runs remote
  // script (the ONLYOFFICE api.js), so a path it names is only a sync root if
  // a human picked it here first. One pick is good for one pair created or
  // moved, and only for a few minutes - see picked-folders.ts.
  const picked = new PickedFolders(process.platform);
  const gateDeps = {
    picked,
    platform: process.platform,
    home: homedir(),
    tmpDir: tmpdir(),
    realpath: (p: string) => { try { return realpathSync(p); } catch { return null; } },
  };
  const assertSyncRoot = (path: unknown): void => {
    const refusal = syncRootRefusal(path, gateDeps);
    if (refusal) throw new Error(refusal);
  };
  // Gate + spend the pick around a pair create/retarget (sync-root-gate.ts).
  const spendPick = <R>(path: string, run: () => R | Promise<R>): Promise<R> =>
    spendSyncRootPick(path, gateDeps, run);
  // The Playwright harness adds pairs on temp folders without a native dialog
  // it could drive. Only under the test runner, and only reachable from the
  // main process (electronApp.evaluate), never from the renderer.
  if (process.env.NODE_ENV === "test") {
    (globalThis as { __dosyaTestRememberPickedFolder?: (p: string) => void }).__dosyaTestRememberPickedFolder =
      (p) => picked.remember(p);
  }

  handle("sync:get-config", () => engine.getConfig());

  handle("sync:save-config", async (_e, updates) => {
    if (typeof updates !== "object" || updates === null) {
      throw new Error("Invalid config updates");
    }
    // Global settings only: `pairs` here would be saved verbatim and started
    // on the next launch, around every check sync:add-pair makes.
    const saved = await engine.saveGlobalConfig(pickRendererConfig(updates as Record<string, unknown>));
    onGlobalConfigSaved();
    return saved;
  });

  handle("sync:get-status", () => engine.getStatus());

  handle("sync:add-pair", async (_e, rendererOpts: Omit<SyncPair, "id" | "createdAt">) => {
    // Validate required fields
    if (typeof rendererOpts !== "object" || rendererOpts === null) throw new Error("Invalid sync pair");
    // Never from the renderer: writing code-running paths from the server is
    // turned on only through sync:set-allow-sensitive, behind a native
    // dialog (bounty report 2026-12-13). Dropped, not refused, so an older
    // renderer that echoes a whole pair object still works.
    const { allowSensitive: _allowSensitive, ...opts } = rendererOpts;
    assertString(opts.workspaceId, "workspaceId");
    assertString(opts.workspaceName, "workspaceName");
    assertString(opts.localPath, "localPath");
    assertString(opts.remoteFolderName, "remoteFolderName");
    assertString(opts.region, "region");

    // Picked by the user just now, and not a home/system/credential folder
    // (sync-root-gate.ts). Checked here so a bad path is refused before any
    // other field is looked at; the pick itself is spent below, around the
    // engine call.
    assertSyncRoot(opts.localPath);

    if (opts.syncMode && !VALID_SYNC_MODES.includes(opts.syncMode)) {
      throw new Error(`Invalid syncMode: ${opts.syncMode}`);
    }
    if (opts.conflictStrategy && !VALID_CONFLICT_STRATEGIES.includes(opts.conflictStrategy)) {
      throw new Error(`Invalid conflictStrategy: ${opts.conflictStrategy}`);
    }
    // The sandbox grant travels with the path; only a string or "clear it" is
    // valid. Checked here as well as in sync:update-pair - a pair is created
    // with its bookmark, so this is the door it comes through first.
    if (opts.bookmark !== undefined && opts.bookmark !== null && typeof opts.bookmark !== "string") {
      throw new Error("bookmark must be a string");
    }

    // An exclude keeps files on this computer, so one that cannot be kept
    // refuses the pair: left out without a word, what it was written for
    // would be uploaded.
    const patterns: unknown = opts.excludedPatterns ?? [];
    assertStringArray(patterns, "excludedPatterns");
    const tooLong = patterns.find((p) => p.length > MAX_PATTERN_LENGTH);
    if (tooLong !== undefined) {
      throw new Error(`The exclude pattern "${tooLong.slice(0, 60)}..." is too long (max 4,096 characters). Use a shorter one.`);
    }
    const excludedPatterns = patterns.filter((p) => p.length > 0);

    // Apply safe defaults for optional fields
    const pollInterval = typeof opts.pollIntervalMs === "number" && opts.pollIntervalMs >= 5000 && opts.pollIntervalMs <= 300000
      ? opts.pollIntervalMs
      : 30000;

    const pair: SyncPair = {
      ...opts,
      id: `sp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      createdAt: Date.now(),
      pollIntervalMs: pollInterval,
      syncMode: opts.syncMode || "push-safe",
      // keep-both for NEW pairs: when both sides changed the same file,
      // last-write-wins silently discards one of them. Keeping both costs a
      // second file in the folder; the alternative costs somebody's work.
      // Existing pairs keep whatever they were configured with.
      conflictStrategy: opts.conflictStrategy || "keep-both",
      selectiveFolders: Array.isArray(opts.selectiveFolders) ? opts.selectiveFolders : [],
      excludedPatterns,
      enabled: opts.enabled !== false,
    };
    await spendPick(pair.localPath, () => engine.addPair(pair));
    return pair;
  });

  // No native confirmation here, deliberately (bounty 2026-12-12 asked).
  // Removing a pair stops syncing and forgets the pair's local bookkeeping:
  // it deletes no file on either side, and the folder can be added again.
  // That is the same reach sync:pause-pair and sync:pause-all already give a
  // bare call, so a dialog would add a click for the user and no boundary. It
  // cannot be chained into something worse either: re-creating the pair needs
  // a fresh native pick (picked-folders.ts).
  handle("sync:remove-pair", (_e, { pairId }) => {
    assertString(pairId, "pairId");
    return engine.removePair(pairId);
  });

  handle("sync:update-pair", (_e, { pairId, updates }) => {
    assertString(pairId, "pairId");
    // Only { localPath, bookmark } (the "Reselect folder" button). The rest of
    // a pair - workspace, remote folder, mode, excludes - cannot be changed
    // from the renderer: see pair-update-fields.ts.
    const safe = rendererPairUpdate(updates);
    // `bookmark: null` means "clear the grant", as it always has on this channel.
    const apply = () => engine.updatePair(pairId, safe as Partial<SyncPair>);
    // Moving a pair's folder ("Reselect folder") is a new sync root: the same
    // gate as sync:add-pair, and it spends the pick the same way.
    return safe.localPath !== undefined ? spendPick(safe.localPath, apply) : apply();
  });

  // Cheap file/folder count so the Add-folder modal can warn about huge trees
  // before the user commits to syncing one.
  // Only for a folder the user just picked: counting an arbitrary directory
  // would tell a script what exists on disk. Reads the pick without spending
  // it - the modal counts first and creates the pair afterwards.
  handle("sync:estimate-local-folder", async (_e, { path }) => {
    assertString(path, "path");
    if (!isAbsolute(path)) throw new Error("path must be absolute");
    if (!picked.has(path)) throw new Error("path was not picked");
    return estimateFolder(path);
  });

  handle("sync:pick-local-folder", async (_e, opts?: { defaultPath?: string }) => {
    const win = BrowserWindow.getFocusedWindow();
    if (!win) return null;
    const defaultPath = opts?.defaultPath;
    if (defaultPath !== undefined) {
      assertString(defaultPath, "defaultPath");
      if (!isAbsolute(defaultPath)) throw new Error("defaultPath must be absolute");
    }
    const result = await dialog.showOpenDialog(win, {
      properties: ["openDirectory", "createDirectory"],
      title: tMain("sync.heading.selectSyncFolder"),
      ...(defaultPath ? { defaultPath } : {}),
      // Sandboxed builds only. macOS hands back a token that reopens this exact
      // grant after a relaunch; a saved path alone is inert in the sandbox.
      securityScopedBookmarks: currentDistribution() === "mas",
    });
    if (result.canceled) return null;
    const path = result.filePaths[0];
    if (!path) return null;
    picked.remember(path);
    return { path, bookmark: result.bookmarks?.[0] };
  });

  handle("sync:get-folder-tree", async (_e, { workspaceId }) => {
    assertString(workspaceId, "workspaceId");
    return engine.getFolderTree(workspaceId);
  });

  handle("sync:pause-pair", (_e, { pairId }) => {
    assertString(pairId, "pairId");
    return engine.pausePair(pairId);
  });
  handle("sync:resume-pair", (_e, { pairId }) => {
    assertString(pairId, "pairId");
    return engine.resumePair(pairId);
  });
  handle("sync:pause-all", () => engine.pauseAll());
  handle("sync:pause-all-for", (_e, { ms }) => {
    const n = typeof ms === "number" && ms > 0 && ms <= 24 * 60 * 60 * 1000 ? ms : 60 * 60 * 1000;
    return engine.pauseAllFor(n);
  });
  handle("sync:resume-all", () => engine.resumeAll());
  handle("sync:sync-now", (_e, { pairId }) => {
    assertString(pairId, "pairId");
    return engine.syncNow(pairId);
  });

  handle("sync:resolve-conflict", (_e, { conflictId, resolution }) => {
    assertString(conflictId, "conflictId");
    assertString(resolution, "resolution");
    if (!VALID_RESOLUTIONS.includes(resolution)) {
      throw new Error(`Invalid resolution: ${resolution}. Must be one of: ${VALID_RESOLUTIONS.join(", ")}`);
    }
    return engine.resolveConflict(conflictId, resolution as "keep-local" | "keep-remote" | "keep-both");
  });

  handle("sync:open-sync-folder", async (_e, { pairId }) => {
    assertString(pairId, "pairId");
    const config = await engine.getConfig();
    const pair = config.pairs.find((p) => p.id === pairId);
    if (pair) shell.openPath(pair.localPath);
  });

  handle("sync:list-conflicts", (_e, { pairIds, offset, limit }) => {
    if (pairIds !== undefined) assertStringArray(pairIds, "pairIds");
    if (typeof offset !== "number" || typeof limit !== "number") throw new Error("offset and limit must be numbers");
    return engine.listConflicts({ pairIds, offset, limit });
  });

  handle("sync:resolve-conflicts", (_e, { pairIds, resolution }) => {
    assertStringArray(pairIds, "pairIds");
    assertString(resolution, "resolution");
    if (!VALID_RESOLUTIONS.includes(resolution)) {
      throw new Error(`Invalid resolution: ${resolution}. Must be one of: ${VALID_RESOLUTIONS.join(", ")}`);
    }
    return engine.resolveConflicts(pairIds, resolution as ConflictResolution);
  });

  /**
   * A renderer that has been open across a pair removal can still name a pair
   * that no longer exists. That is stale UI, not an error worth throwing at
   * a button - log it and do nothing.
   */
  const withPair = (channel: string, run: (pairId: string) => unknown) =>
    handle(channel, (_e, { pairId }) => {
      assertString(pairId, "pairId");
      if (!hasPair(engine.getStatus(), pairId)) {
        console.warn(`[sync] ${channel}: no such sync folder (${pairId}) - ignoring`);
        return;
      }
      return run(pairId);
    });

  // "N files not synced" pill actions (Contract 9).
  withPair("sync:retry-file-errors", (pairId) => engine.retryFileErrors(pairId));
  withPair("sync:clear-file-errors", (pairId) => engine.clearFileErrors(pairId));

  // A large local deletion held back from the cloud: the user decides - in a
  // native dialog owned by this process, naming the folder and the number of
  // files, because a renderer-side button is no proof a person pressed it
  // (held-deletion-question.ts). Resolves true only when the deletion was
  // confirmed and handed to the engine; false when there was nothing held,
  // the user cancelled, or the hold changed while the dialog was open.
  // Keeping the cloud copies (dismiss, below) destroys nothing and stays a
  // plain call.
  const askingAboutHold = new Set<string>();
  handle("sync:confirm-pending-deletion", async (event, { pairId }): Promise<boolean> => {
    assertString(pairId, "pairId");
    const asked = heldDeletionQuestion(engine.getStatus(), pairId);
    if (!asked) {
      console.warn(`[sync] sync:confirm-pending-deletion: nothing held for ${pairId} - ignoring`);
      return false;
    }
    // One dialog per hold at a time: a renderer cannot stack them.
    if (askingAboutHold.has(pairId)) return false;
    askingAboutHold.add(pairId);
    try {
      const yes = await confirmDangerousAction(
        { kind: "confirm-pending-deletion", localPath: asked.localPath, count: asked.count, direction: asked.direction },
        event.sender,
      );
      if (!yes) return false;
      if (!stillTheHoldAsked(asked, heldDeletionQuestion(engine.getStatus(), pairId))) {
        console.warn(`[sync] sync:confirm-pending-deletion: the hold on ${pairId} changed while asking - not applied`);
        return false;
      }
      await engine.confirmPendingDeletion(pairId);
      return true;
    } finally {
      askingAboutHold.delete(pairId);
    }
  });
  withPair("sync:dismiss-pending-deletion", (pairId) => engine.dismissPendingDeletion(pairId));

  // Let a pair write paths from the server that can run code or grant access
  // here (.vscode/tasks.json, .npmrc, a shell rc file, a PowerShell profile:
  // sensitive-path.ts). Off by default (bounty report 2026-12-13). Turning it
  // on is asked in a native dialog owned by this process, naming the folder,
  // because the renderer runs remote script and a button there is no proof a
  // person pressed it; the folder shown comes from the saved config, never
  // from the renderer. Turning it off protects more and is a plain call.
  // Resolves to the pair's setting afterwards.
  const askingAboutSensitive = new Set<string>();
  handle("sync:set-allow-sensitive", async (event, { pairId, allow }): Promise<boolean> => {
    assertString(pairId, "pairId");
    if (typeof allow !== "boolean") throw new Error("allow must be a boolean");
    const pair = (await engine.getConfig()).pairs.find((p) => p.id === pairId);
    if (!pair) throw new Error("Pair not found");
    const current = pair.allowSensitive === true;
    if (allow === current) return current;
    if (!allow) {
      await engine.updatePair(pairId, { allowSensitive: false });
      return false;
    }
    // One dialog per pair at a time: a renderer cannot stack them.
    if (askingAboutSensitive.has(pairId)) return current;
    askingAboutSensitive.add(pairId);
    try {
      const yes = await confirmDangerousAction({ kind: "allow-sensitive-sync", localPath: pair.localPath }, event.sender);
      if (!yes) return false;
      await engine.updatePair(pairId, { allowSensitive: true });
      return true;
    } finally {
      askingAboutSensitive.delete(pairId);
    }
  });

  // Forward engine events to renderer.
  //
  // Only windows the user can actually see. A hidden or minimized window used
  // to keep committing React trees at the status rate (DSK-003); the renderer
  // pulls a fresh snapshot on "show" instead (sync-store's init/refresh).
  function broadcast(channel: string, data: unknown): void {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!shouldReceiveStatus(win)) continue;
      win.webContents.send(channel, data);
    }
  }

  // Conflict events must still be delivered. "conflict-detected" and "error"
  // are one-shot and the renderer must not miss them while hidden, so they
  // stay on the unconditional path - only destroyed windows are skipped.
  function broadcastAlways(channel: string, data: unknown): void {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(channel, data);
    }
  }

  engine.on("status-changed", (status) => broadcast("sync:status-changed", status));
  engine.on("conflict-detected", (conflict) => broadcastAlways("sync:conflict-detected", conflict));
  engine.on("error", (err) => broadcastAlways("sync:error", err));
}
