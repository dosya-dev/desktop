// The player bar along the bottom of the shell: nothing while the queue is
// empty; the song, the transport, a seek bar and the "This Mac" chip once it
// holds one; the mini-player button only when the bridge can open one; and a
// stop when Music closes to this member.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("@/lib/api-client", async (orig) => ({ ...(await orig<typeof import("@/lib/api-client")>()), apiBase: () => "https://api.test" }));
const music = vi.hoisted(() => ({ state: "on" as "loading" | "on" | "off" }));
vi.mock("@/lib/use-music-enabled", () => ({ useMusicState: () => music.state }));

const player = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  calls: [] as Array<[string, unknown[]]>,
}));
vi.mock("@/stores/music-player", () => {
  const useMusicPlayer = Object.assign((sel: (s: Record<string, unknown>) => unknown) => sel(player.state), {
    getState: () => player.state,
  });
  return { useMusicPlayer };
});

const { PlayerBar } = await import("./PlayerBar");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

const spy = (name: string) => (...args: unknown[]) => { player.calls.push([name, args]); };
const track = { fileId: "f1", name: "a.mp3", title: "Neon Tunnels", artist: "Kaya Rivers", durationMs: 252_000, listId: null };

let root: Root | null = null;
let container: HTMLDivElement | null = null;
beforeEach(() => {
  music.state = "on";
  player.calls = [];
  player.state = {
    queue: [track], index: 0, playing: true, position: 146, duration: 252, volume: 0.7, muted: false,
    toggle: spy("toggle"), next: spy("next"), prev: spy("prev"), seek: spy("seek"), setVolume: spy("setVolume"),
    toggleMute: spy("toggleMute"), clear: spy("clear"),
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = {};
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
});

async function mount() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<PlayerBar />); });
}
const q = (sel: string) => container!.querySelector<HTMLElement>(sel);

describe("PlayerBar", () => {
  it("renders nothing while the queue is empty", async () => {
    player.state.queue = [];
    await mount();
    expect(q("[data-player-bar]")).toBeNull();
  });

  it("shows the song, drives the player and has no mini button without the bridge", async () => {
    await mount();
    expect(q('[data-testid="player-title"]')!.textContent).toBe("Neon Tunnels");
    expect(q("[data-player-bar]")!.textContent).toContain("Kaya Rivers");
    expect(q('[data-testid="player-device"]')!.textContent).toContain("This Mac");
    // The cover is a noraw thumbnail, never /raw.
    const img = q("[data-player-bar] img") as HTMLImageElement;
    expect(img.src).toContain("/thumb?");
    expect(img.src).toContain("noraw=1");
    expect(img.src).not.toContain("/raw");

    await act(async () => { (q('[data-testid="player-toggle"]') as HTMLButtonElement).click(); });
    await act(async () => { (q('button[aria-label="Next track"]') as HTMLButtonElement).click(); });
    expect(player.calls.map(([n]) => n)).toEqual(["toggle", "next"]);
    expect(q('[data-testid="open-mini-player"]')).toBeNull();
  });

  it("shows the mini-player button once the bridge can open one", async () => {
    const openMiniPlayer = vi.fn();
    (window as unknown as { electronAPI: unknown }).electronAPI = { openMiniPlayer };
    await mount();
    await act(async () => { (q('[data-testid="open-mini-player"]') as HTMLButtonElement).click(); });
    expect(openMiniPlayer).toHaveBeenCalledTimes(1);
  });

  it("stops the player when Music is off for this member", async () => {
    music.state = "off";
    await mount();
    expect(player.calls.map(([n]) => n)).toContain("clear");
  });
});
