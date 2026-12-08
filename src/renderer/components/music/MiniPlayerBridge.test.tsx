// The main window's side of the mini player: it posts the player's state at
// most 4 times a second (null once the queue clears, which closes the mini
// window) and applies the commands the mini window sends back, "favourite"
// through the same /api/favourites the Files page stars with.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const api = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  delete: vi.fn(),
}));
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  api: { get: api.get, post: api.post, delete: api.delete, put: vi.fn(), patch: vi.fn() },
  apiBase: () => "https://api.test",
}));
vi.mock("@/lib/workspace-context", () => ({
  onWorkspaceChange: () => () => {},
  getActiveWorkspaceId: () => "ws_1",
}));

const store = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const s = {
    state: {} as Record<string, unknown>,
    calls: [] as Array<[string, unknown[]]>,
    set(patch: Record<string, unknown>) {
      s.state = { ...s.state, ...patch };
      for (const l of [...listeners]) l();
    },
    listeners,
  };
  return s;
});
vi.mock("@/stores/music-player", () => ({
  useMusicPlayer: {
    getState: () => store.state,
    subscribe: (fn: () => void) => { store.listeners.add(fn); return () => store.listeners.delete(fn); },
  },
}));

const { MiniPlayerBridge } = await import("./MiniPlayerBridge");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

const track = { fileId: "f1", name: "a.mp3", title: "Neon Tunnels", artist: "Kaya Rivers", durationMs: 252_000, listId: null };
const spy = (name: string) => (...args: unknown[]) => { store.calls.push([name, args]); };

let sent: unknown[] = [];
let commandListener: ((c: unknown) => void) | null = null;
let miniListener: ((open: boolean) => void) | null = null;
let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
  commandListener = null;
  miniListener = null;
  store.calls = [];
  store.listeners.clear();
  api.get.mockReset().mockResolvedValue({ ok: true, files: [{ file_id: "other" }] });
  api.post.mockReset().mockResolvedValue({ ok: true });
  api.delete.mockReset().mockResolvedValue({ ok: true });
  store.state = {
    queue: [track], index: 0, playing: true, position: 10, duration: 252,
    toggle: spy("toggle"), next: spy("next"), prev: spy("prev"), seek: spy("seek"),
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    sendPlayerState: (s: unknown) => sent.push(s),
    onPlayerCommand: (cb: (c: unknown) => void) => { commandListener = cb; return () => { commandListener = null; }; },
    onMiniPlayerOpen: (cb: (open: boolean) => void) => { miniListener = cb; return () => { miniListener = null; }; },
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  vi.useRealTimers();
});

const mount = () => act(() => root!.render(<MiniPlayerBridge />));
const setMini = (open: boolean) => act(() => miniListener!(open));
/** Mounted with a mini window open, as when the member pressed the button. */
const mountOpen = () => { mount(); setMini(true); };

describe("MiniPlayerBridge", () => {
  it("posts the state at once, then at most 4 times a second", async () => {
    mountOpen();
    expect(sent).toEqual([{ title: "Neon Tunnels", artist: "Kaya Rivers", coverFileId: "f1", playing: true, position: 10, duration: 252 }]);
    for (let i = 1; i <= 10; i++) act(() => store.set({ position: 10 + i / 10 }));
    expect(sent).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    // One trailing post with the newest position (and the favourite, now read).
    expect(sent).toHaveLength(2);
    expect((sent[1] as { position: number }).position).toBeCloseTo(11);
    expect((sent[1] as { favourite?: boolean }).favourite).toBe(false);
    expect(api.get).toHaveBeenCalledWith("/api/favourites?workspace_id=ws_1");
  });

  it("a bridge that starts while a mini window is open (back from an editor) asks main and keeps posting", async () => {
    // The previous bridge unmounted with the app shell; this fresh one never heard player:mini-open.
    const api = (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI;
    api.isMiniPlayerOpen = vi.fn(async () => true);
    mount();
    await act(async () => { await Promise.resolve(); });
    expect(api.isMiniPlayerOpen).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
    expect((sent[0] as { title: string }).title).toBe("Neon Tunnels");
    act(() => store.set({ playing: false }));
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect((sent.at(-1) as { playing: boolean }).playing).toBe(false);
  });

  it("a mini-open event heard before the start-up answer wins over it", async () => {
    let answer!: (open: boolean) => void;
    const api = (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI;
    api.isMiniPlayerOpen = () => new Promise<boolean>((r) => { answer = r; });
    mount();
    setMini(false);
    await act(async () => { answer(true); await Promise.resolve(); });
    expect(sent).toEqual([]);
  });

  it("posts null once when the queue clears", () => {
    mountOpen();
    act(() => store.set({ queue: [], index: 0, playing: false }));
    act(() => store.set({ position: 0 }));
    expect(sent.at(-1)).toBeNull();
    expect(sent.filter((s) => s === null)).toHaveLength(1);
  });

  it("commands from mini reach the main renderer's player", () => {
    mount();
    act(() => commandListener!("toggle"));
    act(() => commandListener!("next"));
    act(() => commandListener!("prev"));
    act(() => commandListener!({ seek: 42 }));
    expect(store.calls).toEqual([["toggle", []], ["next", []], ["prev", []], ["seek", [42]]]);
  });

  it("favourite toggles the current song in the file favourites", async () => {
    mountOpen();
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    act(() => commandListener!("favourite"));
    expect(api.post).toHaveBeenCalledWith("/api/favourites", { file_id: "f1", workspace_id: "ws_1" });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect((sent.at(-1) as { favourite?: boolean }).favourite).toBe(true);
    act(() => commandListener!("favourite"));
    expect(api.delete).toHaveBeenCalledWith("/api/favourites?workspace_id=ws_1&file_id=f1");
  });

  it("posts nothing and reads no favourites while no mini window is open", async () => {
    mount();
    for (let i = 1; i <= 5; i++) {
      act(() => store.set({ position: 10 + i }));
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    }
    expect(sent).toEqual([]);
    expect(api.get).not.toHaveBeenCalled();
    setMini(true);
    expect(sent).toHaveLength(1);
    setMini(false);
    sent = [];
    act(() => store.set({ position: 30 }));
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(sent).toEqual([]);
  });

  it("a failing favourites read is tried once per mini window, never on every post", async () => {
    api.get.mockReset().mockRejectedValue(new Error("offline"));
    mountOpen();
    for (let i = 1; i <= 8; i++) {
      act(() => store.set({ position: 10 + i }));
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    }
    expect(sent.length).toBeGreaterThan(4);
    expect(api.get).toHaveBeenCalledTimes(1);
    expect((sent.at(-1) as { favourite?: boolean }).favourite).toBeUndefined();
    // A new mini window tries again, once.
    setMini(false);
    setMini(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it("does nothing without the bridge (the browser, tests)", () => {
    (window as unknown as { electronAPI: unknown }).electronAPI = {};
    mount();
    expect(sent).toEqual([]);
  });
});
