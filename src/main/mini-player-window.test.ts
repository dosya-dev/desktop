import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createMiniPlayer,
  miniUrl,
  parsePlayerCommand,
  parsePlayerState,
  MINI_WINDOW_SIZE,
  type MiniPlayerDeps,
  type MiniWindowLike,
} from "./mini-player-window.ts";

type Handler = (...args: any[]) => void;

class FakeContents {
  sent: [string, unknown][] = [];
  handlers = new Map<string, Handler>();
  openHandler: ((d: { url: string }) => { action: string }) | null = null;
  send(channel: string, payload: unknown) {
    this.sent.push([channel, payload]);
  }
  isDestroyed() {
    return false;
  }
  setWindowOpenHandler(fn: (d: { url: string }) => { action: "deny" }) {
    this.openHandler = fn;
  }
  on(event: string, fn: Handler) {
    this.handlers.set(event, fn);
  }
}

class FakeWindow {
  destroyed = false;
  shown = 0;
  focused = 0;
  url = "";
  title = "";
  alwaysOnTop: unknown[] = [];
  handlers = new Map<string, Handler[]>();
  webContents = new FakeContents();
  options: Record<string, any>;
  constructor(options: Record<string, any>) {
    this.options = options;
  }
  isDestroyed() {
    return this.destroyed;
  }
  show() {
    this.shown++;
  }
  focus() {
    this.focused++;
  }
  close() {
    this.destroyed = true;
    for (const fn of this.handlers.get("closed") ?? []) fn();
  }
  setTitle(t: string) {
    this.title = t;
  }
  setMenuBarVisibility() {}
  setAlwaysOnTop(...args: unknown[]) {
    this.alwaysOnTop = args;
  }
  loadURL(url: string) {
    this.url = url;
    return Promise.resolve();
  }
  on(event: string, fn: Handler) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn]);
  }
  once(event: string, fn: Handler) {
    this.on(event, fn);
  }
}

function setup(over: Partial<MiniPlayerDeps> = {}) {
  const windows: FakeWindow[] = [];
  const main = new FakeContents();
  let showMain = 0;
  const player = createMiniPlayer({
    createWindow: (o) => {
      const w = new FakeWindow(o as Record<string, any>);
      windows.push(w);
      return w as unknown as MiniWindowLike;
    },
    rendererUrl: () => "app://bundle/index.html#/music",
    preloadPath: "/preload.js",
    mainContents: () => main,
    showMain: () => {
      showMain++;
    },
    title: () => "Mini player",
    onLocaleChange: () => () => {},
    platform: "darwin",
    ...over,
  });
  return { player, windows, main, showMainCount: () => showMain };
}

const STATE = { title: "Song", artist: "Band", coverFileId: "f_1", playing: true, position: 12.5, duration: 200 };

test("one mini window at a time", () => {
  const { player, windows } = setup();
  const a = player.open();
  const b = player.open();
  assert.equal(windows.length, 1);
  assert.equal(a, b);
  assert.equal(windows[0].focused, 1, "the second open focuses the first window");
  windows[0].close();
  player.open();
  assert.equal(windows.length, 2, "a closed window is replaced by a new one");
});

test("the mini window is built like the About window: 360x520, always on top, sandboxed, hiddenInset", () => {
  const { player, windows } = setup();
  player.open();
  const o = windows[0].options;
  assert.equal(o.width, MINI_WINDOW_SIZE.width);
  assert.equal(o.width, 360);
  assert.equal(o.height, 520);
  assert.equal(o.alwaysOnTop, true);
  assert.equal(o.useContentSize, true, "360x520 is the content size, frame or not");
  assert.equal(o.titleBarStyle, "hiddenInset");
  assert.deepEqual(o.webPreferences, { preload: "/preload.js", contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true });
  assert.equal(windows[0].url, "app://bundle/index.html#/mini");
  assert.deepEqual(windows[0].webContents.openHandler?.({ url: "https://evil.example" }), { action: "deny" });
  let prevented = false;
  windows[0].webContents.handlers.get("will-navigate")?.({ preventDefault: () => (prevented = true) });
  assert.equal(prevented, true);
});

test("commands from mini reach the main renderer", () => {
  const { player, windows, main } = setup();
  player.open();
  const mini = windows[0].webContents;
  assert.equal(player.relayCommand(mini, "toggle"), true);
  assert.equal(player.relayCommand(mini, { seek: 42 }), true);
  assert.equal(player.relayCommand(mini, "favourite"), true);
  assert.deepEqual(main.sent, [
    ["player:mini-open", true],
    ["player:command", "toggle"],
    ["player:command", { seek: 42 }],
    ["player:command", "favourite"],
  ]);
});

test("commands that are malformed or not from the mini window are dropped", () => {
  const { player, windows, main } = setup();
  player.open();
  const mini = windows[0].webContents;
  assert.equal(player.relayCommand(mini, "delete-everything"), false);
  assert.equal(player.relayCommand(mini, { seek: -1 }), false);
  assert.equal(player.relayCommand(mini, { seek: 1, extra: true }), false);
  assert.equal(player.relayCommand(main, "toggle"), false, "the main renderer is not the mini window");
  assert.deepEqual(main.sent, [["player:mini-open", true]]);
});

test("state from the main renderer reaches the mini window; malformed state is dropped", () => {
  const { player, windows, main } = setup();
  player.open();
  assert.equal(player.relayState(main, STATE), true);
  assert.equal(player.relayState(main, { ...STATE, playing: "yes" }), false);
  assert.equal(player.relayState(windows[0].webContents, STATE), false, "the mini window cannot post state");
  assert.equal(player.relayState(new FakeContents(), STATE), false, "nor can any other app-origin window");
  assert.deepEqual(windows[0].webContents.sent, [["player:state", STATE]]);
  assert.deepEqual(player.lastState(), STATE);
});

test("the mini window closes when the queue clears or the player goes away", () => {
  const { player, windows, main } = setup();
  player.open();
  player.relayState(main, STATE);
  player.relayState(main, null);
  assert.equal(windows[0].destroyed, true);
  assert.equal(player.lastState(), null);
  assert.equal(player.current(), null);
  player.open();
  player.mainRendererGone();
  assert.equal(windows[1].destroyed, true);
});

test("the player hears when a mini window opens and closes", () => {
  const { player, windows, main } = setup();
  player.open();
  player.open(); // focusing the open one says nothing new
  assert.deepEqual(main.sent, [["player:mini-open", true]]);
  windows[0].close();
  assert.deepEqual(main.sent, [["player:mini-open", true], ["player:mini-open", false]]);
});

test("onOpenChange hears a mini window open and close (it holds the main window's reclaim)", () => {
  const changes: boolean[] = [];
  const { player, windows } = setup({ onOpenChange: (open) => changes.push(open) });
  player.open();
  player.open();
  windows[0].close();
  assert.deepEqual(changes, [true, false]);
});

test("fromMain admits only the main window's renderer (player:set-playing's sender check)", () => {
  const { player, windows, main } = setup();
  player.open();
  assert.equal(player.fromMain(main), true);
  assert.equal(player.fromMain(windows[0].webContents), false);
  assert.equal(player.fromMain({}), false);
  const gone = setup({ mainContents: () => null });
  assert.equal(gone.player.fromMain(gone.main), false);
});

test("state is dropped while the main renderer is gone", () => {
  const { player } = setup({ mainContents: () => null });
  player.open();
  assert.equal(player.relayState(null, STATE), false);
});

test("back to the full window only from the mini window", () => {
  const { player, windows, main, showMainCount } = setup();
  player.open();
  player.showMain(main);
  assert.equal(showMainCount(), 0);
  player.showMain(windows[0].webContents);
  assert.equal(showMainCount(), 1);
});

test("parsePlayerState accepts exactly the message shape", () => {
  assert.deepEqual(parsePlayerState(STATE), STATE);
  assert.deepEqual(parsePlayerState({ ...STATE, artist: null, coverFileId: null, favourite: true }), { ...STATE, artist: null, coverFileId: null, favourite: true });
  assert.equal(parsePlayerState({ ...STATE, coverFileId: "../raw" }), null);
  assert.equal(parsePlayerState({ ...STATE, position: Number.NaN }), null);
  assert.equal(parsePlayerState({ ...STATE, title: 5 }), null);
  assert.equal(parsePlayerState([]), null);
  assert.equal(parsePlayerState("x"), null);
  // Extra keys are not carried over.
  assert.deepEqual(parsePlayerState({ ...STATE, evil: "<script>" }), STATE);
});

test("parsePlayerCommand accepts exactly the commands", () => {
  for (const c of ["toggle", "next", "prev", "favourite"]) assert.equal(parsePlayerCommand(c), c);
  assert.deepEqual(parsePlayerCommand({ seek: 3.5 }), { seek: 3.5 });
  assert.equal(parsePlayerCommand({ seek: Number.POSITIVE_INFINITY }), null);
  assert.equal(parsePlayerCommand("play"), null);
  assert.equal(parsePlayerCommand(null), null);
});

test("miniUrl replaces any hash on the base URL", () => {
  assert.equal(miniUrl("http://localhost:5174"), "http://localhost:5174#/mini");
  assert.equal(miniUrl("app://bundle/index.html#/files?x=1"), "app://bundle/index.html#/mini");
});
