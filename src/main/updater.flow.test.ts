// @vitest-environment node
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What an update goes through from the check to the restart. Electron and
 * electron-updater are stand-ins that send the same events in the same order
 * as the real ones; on a Mac the system takes the update after the download.
 */
class Note extends EventEmitter {
  static all: Note[] = [];
  closed = false;
  show() { Note.all.push(this); }
  close() { this.closed = true; }
}
const world = vi.hoisted(() => ({ electron: {} as Record<string, any>, updater: null as any, signatureOk: true, verified: 0 }));
vi.mock("electron", () => world.electron);
vi.mock("electron-updater", () => ({ get autoUpdater() { return world.updater; } }));
vi.mock("./i18n", () => ({ tMain: (key: string) => key }));
vi.mock("./shipit-cleanup", () => ({ discardStaleShipItState: () => {} }));
vi.mock("./confirm-action", () => ({ confirmDangerousAction: async () => true }));
vi.mock("./distribution", () => ({ currentDistribution: () => "direct", isStoreManaged: () => false, storeUpdatesUrl: () => null }));
vi.mock("./update-signature", () => ({
  updateSignatureRequired: (platform: string) => platform !== "darwin",
  verifyDownloadedUpdate: async () => { world.verified++; return world.signatureOk ? { ok: true } : { ok: false, reason: "wrong" }; },
}));

const HOURS_4 = 4 * 60 * 60 * 1000;
const PLATFORM = process.platform;
let home: string;
let network: { online: boolean; version: string; macTakesIt: "yes" | "no" | "never" };
let shown: string[];

/** electron-updater, as far as updater.ts sees it. */
class Updater extends EventEmitter {
  autoDownload = true;
  autoInstallOnAppQuit = true;
  checks = 0;
  installs = 0;
  quitHooks = 0;
  /** On Windows the installer does not start. */
  installerFails = false;
  setFeedURL() {}
  addQuitHandler() { this.quitHooks++; }
  async checkForUpdates() {
    this.checks++;
    this.emit("checking-for-update");
    if (!network.online) {
      const err = new Error("connect ECONNREFUSED\nHeaders: {\n  server: x\n}");
      this.emit("error", err);
      throw err;
    }
    this.emit("update-available", { version: network.version });
    if (this.autoDownload) await this.downloadUpdate();
    return { isUpdateAvailable: true };
  }
  async downloadUpdate() {
    this.emit("download-progress", { percent: 100 });
    this.emit("update-downloaded", { version: network.version, downloadedFile: "/tmp/dosya.zip" });
    await Promise.resolve();
    if (process.platform !== "darwin" || !this.autoInstallOnAppQuit) return;
    if (network.macTakesIt === "yes") world.electron.autoUpdater.emit("update-downloaded");
    if (network.macTakesIt === "no") this.emit("error", new Error("no space left on device"));
  }
  quitAndInstall() {
    this.installs++;
    if (this.installerFails) { this.emit("error", new Error("spawn EACCES")); return; }
    world.electron.autoUpdater.emit("before-quit-for-update");
  }
}

async function start(platform: NodeJS.Platform) {
  Object.defineProperty(process, "platform", { value: platform });
  await import("electron-updater");
  const updater = await import("./updater");
  const quit = await import("./quit-state");
  const channels: Record<string, (event?: unknown) => unknown> = {};
  await updater.initAutoUpdater({ handle: (name: string, fn: () => unknown) => { channels[name] = fn; } } as never);
  updater.onUpdateStatus((s) => shown.push(s.state));
  return { ...updater, ...quit, channels, state: () => updater.getUpdateStatus() };
}
/** Time goes by, and what was set off gets done: loading electron-updater takes real turns of the event loop. */
async function pass(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await vi.dynamicImportSettled();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.resetModules();
  home = mkdtempSync(join(tmpdir(), "updater-"));
  network = { online: true, version: "9.9.9", macTakesIt: "yes" };
  Object.assign(world, { updater: new Updater(), signatureOk: true, verified: 0 });
  shown = [];
  Note.all = [];
  for (const key of Object.keys(world.electron)) delete world.electron[key];
  Object.assign(world.electron, {
    app: { isPackaged: true, getVersion: () => "3.2.0", getPath: () => home },
    Notification: Note,
    BrowserWindow: { getAllWindows: () => [] },
    shell: { showItemInFolder: vi.fn(), openExternal: vi.fn() },
    autoUpdater: new EventEmitter(),
  });
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  Object.defineProperty(process, "platform", { value: PLATFORM });
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe.each(["darwin", "win32"] as const)("an update on %s", (platform) => {
  it("is announced once and stays on offer for days, also without a network", async () => {
    const app = await start(platform);
    await pass(5_000);
    expect(app.state()).toMatchObject({ state: "ready", version: "9.9.9" });
    await pass(2 * HOURS_4);
    network.online = false;
    await pass(4 * HOURS_4);
    await app.checkForUpdatesNow();
    expect(app.state()).toMatchObject({ state: "ready", version: "9.9.9" });
    expect(Note.all).toHaveLength(1);
    expect(world.updater.checks).toBe(1);

    Note.all[0].emit("action");
    expect(world.updater.installs).toBe(1);
    expect(app.state()).toEqual({ state: "installing", version: "9.9.9" });
    expect(app.isQuitting()).toBe(true);
  });

  it("is looked for again when the last check failed, and the reason is one line", async () => {
    network.online = false;
    const app = await start(platform);
    await pass(5_000);
    expect(app.state()).toEqual({ state: "error", message: "connect ECONNREFUSED" });
    network.online = true;
    await pass(HOURS_4);
    expect(app.state()).toMatchObject({ state: "ready" });
  });

  it("installs nothing before one is ready", async () => {
    network.online = false;
    const app = await start(platform);
    await pass(5_000);
    app.installUpdateNow();
    expect(world.updater.installs).toBe(0);
    expect(app.isQuitting()).toBe(false);
  });

  it("asks about unsaved text first", async () => {
    const app = await start(platform);
    await pass(5_000);
    let quitAnyway = () => {};
    app.setInstallQuitGate((proceed) => { quitAnyway = proceed; return false; });
    app.installUpdateNow();
    expect(app.state()).toMatchObject({ state: "ready" });
    expect(app.isQuitting()).toBe(false);
    quitAnyway();
    expect(world.updater.installs).toBe(1);
  });

  it("can be fetched by hand after a crash loop, when none comes by itself", async () => {
    writeFileSync(join(home, "launch-record.json"), JSON.stringify({ version: "3.2.0", timestamps: [1, 2, 3].map((s) => Date.now() - s * 1000) }));
    const app = await start(platform);
    await pass(5_000);
    expect(app.state()).toEqual({ state: "available", version: "9.9.9" });
    expect(shown).not.toContain("downloading");
    await app.checkForUpdatesNow();
    await pass(0);
    expect(app.state()).toMatchObject({ state: "ready", version: "9.9.9" });
    expect(world.updater.autoInstallOnAppQuit).toBe(false);
  });
});

describe("on a Mac", () => {
  it("nothing is announced that the system did not take", async () => {
    network.macTakesIt = "no";
    const app = await start("darwin");
    await pass(5_000);
    expect(shown).not.toContain("ready");
    expect(Note.all).toHaveLength(0);
    app.installUpdateNow();
    expect(app.isQuitting()).toBe(false);
    // There is room again: it is announced, and nothing restarts by itself.
    network.macTakesIt = "yes";
    await pass(HOURS_4);
    expect(app.state()).toMatchObject({ state: "ready" });
    expect(world.updater.installs).toBe(0);
  });

  it("an update that the system says nothing about is looked for again", async () => {
    network.macTakesIt = "never";
    const app = await start("darwin");
    await pass(5_000);
    expect(app.state()).toEqual({ state: "downloading", percent: 100 });
    network.macTakesIt = "yes";
    await pass(HOURS_4);
    expect(app.state()).toMatchObject({ state: "ready" });
    expect(Note.all).toHaveLength(1);
  });
});

describe("on Windows", () => {
  it("an installer that does not start leaves the app as it was, and the notice goes", async () => {
    const app = await start("win32");
    await pass(5_000);
    world.updater.installerFails = true;
    app.installUpdateNow();
    expect(app.state()).toEqual({ state: "error", message: "spawn EACCES" });
    expect(app.isQuitting()).toBe(false);
    expect(Note.all[0].closed).toBe(true);
  });

  it("a fault after the quit has begun does not call it off", async () => {
    const app = await start("win32");
    await pass(5_000);
    app.installUpdateNow();
    world.updater.emit("error", new Error("late"));
    expect(app.isQuitting()).toBe(true);
  });

  it("an update with a wrong signature is never offered or installed", async () => {
    world.signatureOk = false;
    const app = await start("win32");
    await pass(5_000);
    expect(world.verified).toBe(1);
    expect(app.state()).toMatchObject({ state: "error" });
    app.installUpdateNow();
    expect([world.updater.installs, world.updater.quitHooks, world.updater.autoInstallOnAppQuit, Note.all.length]).toEqual([0, 0, false, 0]);
  });
});

it("on Linux the downloaded file is shown, and the app stays open", async () => {
  const app = await start("linux");
  await pass(5_000);
  expect(app.state()).toMatchObject({ state: "ready", filePath: "/tmp/dosya.zip" });
  app.installUpdateNow();
  expect(world.electron.shell.showItemInFolder).toHaveBeenCalledWith("/tmp/dosya.zip");
  expect(app.isQuitting()).toBe(false);
});
