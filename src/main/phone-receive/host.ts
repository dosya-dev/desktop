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
import { safeSegment } from "./names";
import { startReceiver, type PairedDevice, type Receiver } from "./server";
import type { PhoneReceiveState } from "./types";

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
const dir = () => join(app.getPath("userData"), "phone-receive");

let saved: Saved | null = null;
let receiver: Receiver | null = null;
let access: AccessHandle | null = null;
let blocker: number | null = null;
let state: PhoneReceiveState = idle();
let push: ((state: PhoneReceiveState) => void) | null = null;
let pushTimer: ReturnType<typeof setTimeout> | null = null;
/** Start and stop take turns: leaving the page and coming back is quick. */
let turn: Promise<unknown> = Promise.resolve();

function idle(): PhoneReceiveState {
  return { phase: "off", qr: null, folder: null, device: null, files: 0, bytes: 0, filesDone: 0, bytesDone: 0, failed: 0, lastName: null };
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
    push?.(state);
  } else pushTimer ??= setTimeout(() => { pushTimer = null; push?.(state); }, PUSH_MS);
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

export function startPhoneReceive(send: (state: PhoneReceiveState) => void): Promise<PhoneReceiveState> {
  return inTurn(async () => {
    push = send;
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
        connected: (device) => changed({
          phase: "connected", qr: null, device: device.name, folder: join(root, safeSegment(device.name, "Phone")),
          files: 0, bytes: 0, filesDone: 0, bytesDone: 0, failed: 0, lastName: null,
        }, true),
        planned: (files, bytes) => { stayAwake(true); changed({ phase: "receiving", files, bytes }); },
        progress: (bytes) => changed({ bytesDone: Math.max(0, state.bytesDone + bytes) }),
        received: (name) => changed({ filesDone: state.filesDone + 1, lastName: name }),
        finished: (failed) => { stayAwake(false); changed({ phase: "done", failed }, true); },
      },
    });
    if (s.port !== receiver.port) { s.port = receiver.port; await store(); }
    await showCode();
    return state;
  });
}

export function stopPhoneReceive(): Promise<void> {
  return inTurn(async () => {
    push = null;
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

export async function choosePhoneReceiveFolder(win: BrowserWindow | null, send: (state: PhoneReceiveState) => void): Promise<PhoneReceiveState> {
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
  return startPhoneReceive(send);
}

export async function openPhoneReceiveFolder(): Promise<void> {
  if (!state.folder) return;
  await fsp.mkdir(state.folder, { recursive: true });
  const problem = await shell.openPath(state.folder);
  if (problem) throw new Error(`${basename(state.folder)}: ${problem}`);
}
