import type { BrowserWindowConstructorOptions } from "electron";
import type { PlayerCommand, PlayerStateMsg } from "./player-messages";

/**
 * The Music mini player: a small always-on-top window (the Desktop app · Mini
 * player board) built the same way as the About window (about-window.ts). It
 * loads the same renderer bundle at `#/mini` (pages/music/MiniPlayer.tsx),
 * with the same sandboxed, context-isolated preload, and may not navigate or
 * open anything.
 *
 * The mini window plays nothing. The main window's renderer IS the player, so
 * main only relays:
 *   main renderer --player:state-->   main --player:state-->   mini window
 *   mini window   --player:command--> main --player:command--> main renderer
 * Every payload is checked here, and anything that does not match the shapes
 * below is dropped.
 *
 * The player posts state only while a mini window exists: main tells it so
 * over `player:mini-open` (true on open, false on close).
 *
 * One per app: a second open focuses it. It is not the main window, so the
 * window reclaimer never sees it (it is never reclaimed); while it is open it
 * holds the main window's reclaim (onOpenChange → player-state.ts), even
 * paused, because the queue it drives lives in that renderer. It closes when the
 * queue clears (the main renderer posts a null state) and when the main
 * renderer, and with it the player, goes away.
 *
 * No Electron value import: the window is made through an injected factory,
 * so `node --test` can drive the whole lifecycle with a fake (index.ts hands
 * it `new BrowserWindow`).
 */

export type { PlayerCommand, PlayerStateMsg };

export const MINI_WINDOW_SIZE = { width: 360, height: 520 };

const MAX_TEXT = 1000;
const MAX_ID = 200;
const ID_RE = /^[A-Za-z0-9_-]+$/;

function finiteNonNegative(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/** The state, or null if `raw` is not exactly a PlayerStateMsg. */
export function parsePlayerState(raw: unknown): PlayerStateMsg | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.title !== "string" || r.title.length > MAX_TEXT) return null;
  if (r.artist !== null && (typeof r.artist !== "string" || r.artist.length > MAX_TEXT)) return null;
  if (r.coverFileId !== null && (typeof r.coverFileId !== "string" || r.coverFileId.length > MAX_ID || !ID_RE.test(r.coverFileId))) return null;
  if (typeof r.playing !== "boolean") return null;
  if (!finiteNonNegative(r.position) || !finiteNonNegative(r.duration)) return null;
  if (r.favourite !== undefined && typeof r.favourite !== "boolean") return null;
  const out: PlayerStateMsg = {
    title: r.title,
    artist: r.artist as string | null,
    coverFileId: r.coverFileId as string | null,
    playing: r.playing,
    position: r.position,
    duration: r.duration,
  };
  if (typeof r.favourite === "boolean") out.favourite = r.favourite;
  return out;
}

/** The command, or null if `raw` is not exactly a PlayerCommand. */
export function parsePlayerCommand(raw: unknown): PlayerCommand | null {
  if (raw === "toggle" || raw === "next" || raw === "prev" || raw === "favourite") return raw;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const keys = Object.keys(raw);
    const seek = (raw as { seek?: unknown }).seek;
    if (keys.length === 1 && keys[0] === "seek" && finiteNonNegative(seek)) return { seek };
  }
  return null;
}

/** `#/mini` on the renderer's base URL, whatever hash it already carries. */
export function miniUrl(rendererUrl: string): string {
  return `${rendererUrl.split("#")[0]}#/mini`;
}

/** Just enough of WebContents for the relay. */
export interface ContentsLike {
  send(channel: string, ...args: unknown[]): void;
  isDestroyed?(): boolean;
}

/** Just enough of BrowserWindow for this module (and a test fake). */
export interface MiniWindowLike {
  isDestroyed(): boolean;
  show(): void;
  focus(): void;
  close(): void;
  setTitle(title: string): void;
  setMenuBarVisibility(visible: boolean): void;
  setAlwaysOnTop(flag: boolean, level?: "floating"): void;
  loadURL(url: string): Promise<unknown>;
  on(event: string, fn: (...args: never[]) => void): unknown;
  once(event: string, fn: (...args: never[]) => void): unknown;
  webContents: ContentsLike & {
    setWindowOpenHandler(fn: (details: { url: string }) => { action: "deny" }): void;
    on(event: string, fn: (...args: never[]) => void): unknown;
  };
}

export interface MiniPlayerDeps {
  createWindow(options: BrowserWindowConstructorOptions): MiniWindowLike;
  /** The renderer's base URL, exactly as the main window loads it. */
  rendererUrl(): string;
  preloadPath: string;
  /** The main window's renderer (the player), or null when it is gone. */
  mainContents(): ContentsLike | null;
  /** Bring the main window back (recreating it if it was reclaimed). */
  showMain(): void;
  /** The window title, in the app's language. */
  title(): string;
  onLocaleChange(fn: () => void): () => void;
  platform: NodeJS.Platform;
  /** Told when a mini window opens and closes (index.ts holds the main window's reclaim meanwhile). */
  onOpenChange?(open: boolean): void;
}

export interface MiniPlayer {
  open(): MiniWindowLike;
  close(): void;
  /** The open mini window, or null. */
  current(): MiniWindowLike | null;
  /** The last state the main renderer posted (null once the queue cleared). */
  lastState(): PlayerStateMsg | null;
  /** From the main renderer: a state to show, or null when the queue cleared. False when dropped. */
  relayState(sender: unknown, raw: unknown): boolean;
  /** From the mini window: a command for the player. False when dropped. */
  relayCommand(sender: unknown, raw: unknown): boolean;
  /** From the mini window: back to the full window. */
  showMain(sender: unknown): void;
  /** The main renderer (the player) navigated, crashed or was destroyed. */
  mainRendererGone(): void;
  /** True when `sender` is the main window's renderer (the player), the only one that may report playback. */
  fromMain(sender: unknown): boolean;
}

export function createMiniPlayer(deps: MiniPlayerDeps): MiniPlayer {
  let win: MiniWindowLike | null = null;
  let last: PlayerStateMsg | null = null;

  const current = () => (win && !win.isDestroyed() ? win : null);
  const fromMini = (sender: unknown) => {
    const w = current();
    return !!w && sender === w.webContents;
  };
  const close = () => current()?.close();
  /** Tell the player whether a mini window exists: it posts state (and reads favourites) only then. */
  const tellMain = (open: boolean) => {
    deps.onOpenChange?.(open);
    const main = deps.mainContents();
    if (main && !main.isDestroyed?.()) main.send("player:mini-open", open);
  };

  return {
    current,
    close,
    lastState: () => last,

    open() {
      const existing = current();
      if (existing) {
        existing.show();
        existing.focus();
        return existing;
      }
      const mac = deps.platform === "darwin";
      const w = deps.createWindow({
        ...MINI_WINDOW_SIZE,
        // 360x520 is the page's size on every platform, not the frame's: a
        // native Windows/Linux frame would otherwise clip the bottom row.
        useContentSize: true,
        title: deps.title(),
        resizable: false,
        maximizable: false,
        fullscreenable: false,
        alwaysOnTop: true,
        show: false,
        backgroundColor: "#0b0b0c",
        ...(mac ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 12, y: 12 } } : { autoHideMenuBar: true }),
        webPreferences: {
          preload: deps.preloadPath,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          webSecurity: true,
        },
      });
      win = w;
      w.setMenuBarVisibility(false);
      // Above full-screen apps' ordinary windows too, like the system's own mini players.
      w.setAlwaysOnTop(true, "floating");
      // Nothing in this window opens or navigates anywhere.
      w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      w.webContents.on("will-navigate", (event: { preventDefault(): void }) => event.preventDefault());
      w.on("page-title-updated", (e: { preventDefault(): void }) => e.preventDefault());
      w.once("ready-to-show", () => w.show());
      const offLocale = deps.onLocaleChange(() => {
        if (!w.isDestroyed()) w.setTitle(deps.title());
      });
      w.on("closed", () => {
        offLocale();
        if (win === w) {
          win = null;
          last = null; // the next mini window starts from a fresh post
          tellMain(false);
        }
      });
      void w.loadURL(miniUrl(deps.rendererUrl()));
      tellMain(true);
      return w;
    },

    relayState(sender, raw) {
      // Only the player (the main window's renderer) posts state.
      const main = deps.mainContents();
      if (!main || sender !== main) return false;
      if (raw === null) {
        last = null;
        close(); // the queue cleared: nothing left to show
        return true;
      }
      const state = parsePlayerState(raw);
      if (!state) return false;
      last = state;
      const w = current();
      if (w && !w.webContents.isDestroyed?.()) w.webContents.send("player:state", state);
      return true;
    },

    relayCommand(sender, raw) {
      if (!fromMini(sender)) return false; // only the mini window sends commands
      const command = parsePlayerCommand(raw);
      if (command === null) return false;
      const main = deps.mainContents();
      if (!main || main.isDestroyed?.()) return false;
      main.send("player:command", command);
      return true;
    },

    showMain(sender) {
      if (!fromMini(sender)) return;
      deps.showMain();
    },

    mainRendererGone() {
      last = null;
      close();
    },

    fromMain(sender) {
      const main = deps.mainContents();
      return !!main && !main.isDestroyed?.() && sender === main;
    },
  };
}

// ── The app's one instance ──────────────────────────────────────────
// index.ts configures it (it owns the main window); ipc.ts registers the
// channels that drive it. Until configured, every call is a no-op.

let instance: MiniPlayer | null = null;

export function configureMiniPlayer(deps: MiniPlayerDeps): MiniPlayer {
  instance = createMiniPlayer(deps);
  return instance;
}

export function miniPlayer(): MiniPlayer | null {
  return instance;
}
