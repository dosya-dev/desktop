import { createHash, randomBytes } from "node:crypto";
import * as fsp from "node:fs/promises";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import { app, dialog, powerSaveBlocker, shell, type BrowserWindow } from "electron";
import QRCode from "qrcode";
import { currentDistribution } from "../distribution";
import { tMain as t } from "../i18n";
import { acquireFolderAccess, type AccessHandle, type AppSeam } from "../sync/bookmarks";
import { createIdentity, fingerprint, type Identity } from "./cert";
import { openLibrary } from "./library";
import { localAddresses, pairingLink } from "./link";
import { safeSegment, type FileKind } from "./names";
import { startReceiver, type PairedDevice, type Receiver } from "./server";
import type { PhoneReceiveState, WallTile } from "./types";
import { Speed, Wall } from "./wall";
import { isOnSlowBand } from "./wifi";

/**
 * "Receive from phone" as the app runs it: where the photos go, which phones
 * are remembered, and what the page shows. The receiver only listens while
 * that page is open.
 */

interface Saved {
  identity: Identity;
  port: number;
  devices: PairedDevice[];
  folder?: string;
  /** Mac App Store build: the grant that reopens `folder` after a relaunch. */
  bookmark?: string;
}

const MAX_DEVICES = 20;
const PUSH_MS = 200;
/** Slower than this for a while is worth a hint. 5 GHz gives about 20 MB/s through a router. */
const SLOW_BYTES_PER_SECOND = 7_000_000;
const SLOW_AFTER_MS = 12_000;
const dir = () => join(app.getPath("userData"), "phone-receive");

const nothingYet = {
  planning: false, files: 0, bytes: 0, filesDone: 0, bytesDone: 0, failed: 0,
  bytesPerSecond: 0, seconds: 0, takenAt: null, slow: null,
} satisfies Partial<PhoneReceiveState>;

let saved: Saved | null = null;
let receiver: Receiver | null = null;
let access: AccessHandle | null = null;
let blocker: number | null = null;
let state: PhoneReceiveState = idle();
/** Where the page hears what happens. Pictures go once each, not with every figure. */
export interface PhoneReceivePage { state(state: PhoneReceiveState): void; tile(tile: WallTile): void }

/** What belongs to one run of the phone. */
interface Run {
  wall: Wall;
  speed: Speed;
  startedAt: number;
  slowSince: number | null;
  address: string;
}
let run: Run | null = null;
let page: PhoneReceivePage | null = null;
let pushTimer: ReturnType<typeof setTimeout> | null = null;
/** Start and stop take turns: leaving the page and coming back is quick. */
let turn: Promise<unknown> = Promise.resolve();

function idle(): PhoneReceiveState {
  return { phase: "off", qr: null, folder: null, device: null, ...nothingYet };
}

function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const next = turn.then(work, work);
  turn = next.catch(() => {});
  return next;
}

async function load(): Promise<Saved> {
  if (saved) return saved;
  try {
    const raw = JSON.parse(await fsp.readFile(join(dir(), "receiver.json"), "utf8")) as Saved;
    if (raw.identity?.key && raw.identity.cert && Array.isArray(raw.devices)) return (saved = raw);
  } catch { /* first use, or unreadable: start over, phones scan again */ }
  return (saved = { identity: createIdentity(), port: 0, devices: [] });
}

async function store(): Promise<void> {
  await fsp.mkdir(dir(), { recursive: true });
  const path = join(dir(), "receiver.json");
  const temp = `${path}.${randomBytes(4).toString("hex")}`;
  await fsp.writeFile(temp, JSON.stringify(saved), { mode: 0o600 }); // holds the private key
  await fsp.rename(temp, path);
}

function changed(patch: Partial<PhoneReceiveState>, now = false): void {
  state = { ...state, ...patch };
  if (now) {
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = null;
    page?.state(state);
  } else pushTimer ??= setTimeout(() => { pushTimer = null; page?.state(state); }, PUSH_MS);
}

function progressed(bytes: number): void {
  if (!run) return;
  const now = Date.now();
  const bytesPerSecond = run.speed.add(bytes, now);
  changed({ bytesDone: Math.max(0, state.bytesDone + bytes), bytesPerSecond, seconds: (now - run.startedAt) / 1000 });
  if (!bytesPerSecond || state.planning) return;
  if (bytesPerSecond > SLOW_BYTES_PER_SECOND) {
    run.slowSince = null;
    // Well above, so the hint does not come and go.
    if (state.slow && bytesPerSecond > SLOW_BYTES_PER_SECOND * 1.5) changed({ slow: null });
    return;
  }
  run.slowSince ??= now;
  const left = (state.bytes - state.bytesDone) / bytesPerSecond;
  if (state.slow || now - run.slowSince < SLOW_AFTER_MS || left < 60) return;
  const mine = run;
  changed({ slow: "unknown" });
  void isOnSlowBand(mine.address).then((yes) => { if (yes && run === mine && state.slow) changed({ slow: "this-computer" }); });
}

/** Counts a file, and asks for its picture when the wall wants one. */
function arrived(file: { kind: FileKind; size: number; takenAt: number | null }): number | null {
  if (!run) return null;
  changed({ filesDone: state.filesDone + 1, takenAt: file.takenAt ?? state.takenAt });
  return run.wall.ask(file.kind, Date.now());
}

function pictured(slot: number, src: string): void {
  const cell = run?.wall.place(slot) ?? null;
  if (cell !== null) page?.tile({ cell, src });
}

function finished(failed: number): void {
  stayAwake(false);
  changed({
    phase: "done", failed, planning: false, slow: null,
    seconds: run ? (Date.now() - run.startedAt) / 1000 : 0,
  }, true);
}

function stayAwake(on: boolean): void {
  if (on && blocker === null) blocker = powerSaveBlocker.start("prevent-app-suspension");
  else if (!on && blocker !== null) { powerSaveBlocker.stop(blocker); blocker = null; }
}

/** Electron types what this returns as a bare Function. */
const scoped: AppSeam = {
  startAccessingSecurityScopedResource: (bookmark) => app.startAccessingSecurityScopedResource(bookmark) as () => void,
};

/** The folder photos go to, or null when the store build has not been given one. */
function destination(s: Saved): string | null {
  if (access?.ok) access.release();
  access = null;
  if (s.folder) {
    access = acquireFolderAccess(s.bookmark, { distribution: currentDistribution(), app: scoped, path: s.folder });
    if (access.ok) return s.folder;
  }
  return currentDistribution() === "mas" ? null : app.getPath("pictures");
}

async function showCode(): Promise<void> {
  if (!receiver || !saved) return;
  const hosts = localAddresses();
  if (!hosts.length) return changed({ phase: "no-network", qr: null }, true);
  const link = pairingLink({
    hosts, port: receiver.port, fingerprint: fingerprint(saved.identity.cert), token: receiver.newPairingToken(), name: computerName(),
  });
  changed({ qr: await QRCode.toDataURL(link, { width: 480, margin: 2, errorCorrectionLevel: "L" }) }, true);
}

const computerName = () => safeSegment(hostname().replace(/\.(local|lan|home)$/i, "").replace(/-/g, " "), "Computer");

export function startPhoneReceive(to: PhoneReceivePage): Promise<PhoneReceiveState> {
  return inTurn(async () => {
    page = to;
    if (receiver) return state;
    const s = await load();
    const root = destination(s);
    state = { ...idle(), phase: root ? "waiting" : "needs-folder", folder: root };
    if (!root) return state;
    receiver = await startReceiver({
      identity: s.identity,
      computerName: computerName(),
      port: s.port,
      devices: () => s.devices,
      remember: async (device) => {
        s.devices = [device, ...s.devices.filter((d) => d.id !== device.id)].slice(0, MAX_DEVICES);
        await store();
      },
      // The record sits with the app, not in the folder: it is keyed by both,
      // so another folder starts from nothing.
      library: (device) => {
        const folder = join(root, safeSegment(device.name, "Phone"));
        const key = createHash("sha256").update(`${device.id}\n${folder}`).digest("hex");
        return openLibrary(folder, join(dir(), "records", `${key}.jsonl`));
      },
      events: {
        connected: (device, address) => {
          run = { wall: new Wall(), speed: new Speed(), startedAt: Date.now(), slowSince: null, address };
          changed({ phase: "connected", qr: null, device: device.name, folder: join(root, safeSegment(device.name, "Phone")), ...nothingYet }, true);
        },
        planned: (files, bytes, planning) => {
          stayAwake(true);
          if (run && state.phase !== "receiving") run.startedAt = Date.now();
          changed({ phase: "receiving", files, bytes, planning });
        },
        progress: progressed,
        received: arrived,
        preview: pictured,
        finished,
      },
    });
    if (s.port !== receiver.port) { s.port = receiver.port; await store(); }
    await showCode();
    return state;
  });
}

export function stopPhoneReceive(): Promise<void> {
  return inTurn(async () => {
    page = null;
    run = null;
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = null;
    const closing = receiver;
    receiver = null;
    await closing?.close();
    stayAwake(false);
    if (access?.ok) access.release();
    access = null;
    state = idle();
  });
}

export async function choosePhoneReceiveFolder(win: BrowserWindow | null, to: PhoneReceivePage): Promise<PhoneReceiveState> {
  const mas = currentDistribution() === "mas";
  const options: Electron.OpenDialogOptions = {
    title: t("phone-receive.action.chooseFolder"),
    defaultPath: app.getPath("pictures"),
    properties: ["openDirectory", "createDirectory"],
    securityScopedBookmarks: mas,
  };
  const picked = await (win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options));
  if (picked.canceled || !picked.filePaths[0]) return state;
  await stopPhoneReceive();
  const s = await load();
  s.folder = picked.filePaths[0];
  s.bookmark = picked.bookmarks?.[0];
  await store();
  return startPhoneReceive(to);
}

export async function openPhoneReceiveFolder(): Promise<void> {
  if (!state.folder) return;
  await fsp.mkdir(state.folder, { recursive: true });
  const problem = await shell.openPath(state.folder);
  if (problem) throw new Error(`${basename(state.folder)}: ${problem}`);
}
