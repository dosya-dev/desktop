// apps/desktop/src/renderer/pages/music/OnThisMac.test.tsx
//
// Music > On this Mac: the kept songs of the open workspace, playing from the
// first row, and "Remove all" behind an "Are you sure?" confirm.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  api: { get: vi.fn(), post: vi.fn() },
  apiBase: () => "https://api.test",
}));
const WS = { id: "ws_1", name: "Studio" };
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ workspaces: [WS], active: WS }),
  onWorkspaceChange: () => () => {},
  getActiveWorkspaceId: () => "ws_1",
}));
const playQueue = vi.fn();
vi.mock("@/stores/music-player", () => {
  const state = () => ({ queue: [], index: 0, playQueue: (...a: unknown[]) => playQueue(...a) });
  const useMusicPlayer = Object.assign((sel: (s: ReturnType<typeof state>) => unknown) => sel(state()), { getState: state });
  return { useMusicPlayer };
});

const { OnThisMacPage } = await import("./OnThisMac");

const song = (fileId: string, workspaceId: string | null, keptAt: number) => ({
  fileId, version: 1, bytes: 1_000_000, ext: "mp3", name: `${fileId}.mp3`, title: `Song ${fileId}`, artist: "Kaya",
  durationMs: 1000, keptAt, workspaceId,
});

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let songs: ReturnType<typeof song>[];
const musicClear = vi.fn(async () => { songs = []; });

beforeEach(() => {
  playQueue.mockReset();
  musicClear.mockClear();
  songs = [song("a", "ws_1", 3), song("b", "ws_1", 2), song("x", "ws_other", 1)];
  (window as unknown as { electronAPI: unknown }).electronAPI = { musicKeptSongs: async () => songs, musicClear };
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

const flush = async () => { for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
async function render() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<OnThisMacPage />); });
  await flush();
}
const q = (sel: string) => document.querySelector<HTMLElement>(sel);
const qa = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)];
const click = async (el: Element | null) => { expect(el).not.toBeNull(); await act(async () => { (el as HTMLElement).click(); }); await flush(); };

describe("On this Mac", () => {
  it("heads the page for the platform: Mac, PC or computer", async () => {
    for (const [platform, label] of [["darwin", "On this Mac"], ["win32", "On this PC"], ["linux", "On this computer"]] as const) {
      document.documentElement.dataset.platform = platform;
      await render();
      expect(q("h1")!.textContent).toBe(label);
      act(() => root!.unmount());
      container!.remove();
      root = null;
    }
    delete document.documentElement.dataset.platform;
  });

  it("a kept-songs index that cannot be read shows the error state, not 'Nothing kept', and Try again reads again", async () => {
    let fail = true;
    const read = vi.fn(async () => { if (fail) throw new Error("disk"); return songs; });
    (window as unknown as { electronAPI: unknown }).electronAPI = { musicKeptSongs: read, musicClear };
    await render();
    expect(q('[data-testid="offline-error"]')).not.toBeNull();
    expect(container!.textContent).not.toContain("Nothing kept");
    fail = false;
    await click(q("[data-error-retry]"));
    expect(q('[data-testid="offline-error"]')).toBeNull();
    expect(qa("[data-song-row]").map((r) => r.dataset.songRow)).toEqual(["a", "b"]);
  });

  it("lists the open workspace's kept songs and plays them", async () => {
    await render();
    expect(qa("[data-song-row]").map((r) => r.dataset.songRow)).toEqual(["a", "b"]);
    expect(q('[data-testid="offline-meta"]')?.textContent).toMatch(/^2 songs · /);
    await click(q('[data-action="play"]'));
    expect(playQueue).toHaveBeenCalledTimes(1);
    const [tracks, index] = playQueue.mock.calls[0];
    expect(index).toBe(0);
    expect(tracks.map((t: { fileId: string }) => t.fileId)).toEqual(["a", "b"]);
  });

  it("Remove all asks first, then removes every kept song", async () => {
    await render();
    await click(q('[data-action="remove-all"]'));
    const dialog = q('[data-testid="remove-all-dialog"]');
    expect(dialog).not.toBeNull();
    expect(q("#music-remove-all-title")?.textContent).toBe("Are you sure?");
    // It says what goes: all three songs kept on this Mac, the other workspace's too.
    expect(q("#music-remove-all-desc")?.textContent).toContain("3 songs");
    expect(musicClear).not.toHaveBeenCalled();
    await click(q('[data-action="confirm-remove-all"]'));
    expect(musicClear).toHaveBeenCalledTimes(1);
    expect(q('[data-testid="remove-all-dialog"]')).toBeNull();
    expect(qa("[data-song-row]")).toHaveLength(0);
    expect(document.body.textContent).toContain("Nothing kept on this Mac yet");
  });

  it("shows the empty state with nothing kept", async () => {
    songs = [];
    await render();
    expect(document.body.textContent).toContain("Nothing kept on this Mac yet");
    expect(q('[data-action="remove-all"]')).toBeNull();
  });
});
