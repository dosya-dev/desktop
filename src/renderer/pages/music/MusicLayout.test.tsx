// apps/desktop/src/renderer/pages/music/MusicLayout.test.tsx
//
// MusicLayout's tab bar: the navigation inside Music now that the sidebar has
// one Music row under Files. Listen now, Playlists, Albums, Artists, Songs and
// On this Mac (with the size kept on this Mac), each lit on its own pages,
// links that move between them, and no tabs while Music is off here.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const WS = { id: "ws_1", name: "Studio", music_enabled: 1, e2ee_mode: 0 };
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ workspaces: [WS], active: WS, setActive: () => {}, isLoading: false, isError: false, refetch: () => {} }),
  onWorkspaceChange: () => () => {},
  getActiveWorkspaceId: () => "ws_1",
}));
const music = vi.hoisted(() => ({ state: "on" as "loading" | "on" | "off" }));
vi.mock("@/lib/use-music-enabled", () => ({ useMusicState: () => music.state, useMusicEnabled: () => music.state === "on" }));

const { MusicLayout } = await import("./MusicLayout");
const { activeMusicTab } = await import("./tabs");

const usage = vi.fn();
beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as { electronAPI: unknown }).electronAPI = { musicUsage: () => usage() };
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  // main.tsx stamps process.platform on <html>; these tests run "on a Mac".
  document.documentElement.dataset.platform = "darwin";
  // The intro has its own tests (MusicIntro.test.tsx): here it has been seen.
  localStorage.setItem("dosya.music.introSeen:ws_1", "1");
  music.state = "on";
  usage.mockReset();
  usage.mockResolvedValue({ bytes: 0, files: 0 });
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
});

const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

function Page({ name }: { name: string }) {
  return <p data-testid="page">{name}:{useLocation().pathname}</p>;
}

async function mount(at: string) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root!.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[at]}>
          <Routes>
            <Route path="/music" element={<MusicLayout />}>
              {["listen", "playlists", "albums", "albums/tags/:key", "artists", "artists/:key", "songs", "lists/:id", "offline"].map((p) => (
                <Route key={p} path={p} element={<Page name={p} />} />
              ))}
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
}

const q = (sel: string) => container!.querySelector<HTMLElement>(sel);
const tabs = () => [...container!.querySelectorAll<HTMLAnchorElement>("[data-music-tabs] a")];
const current = () => tabs().filter((a) => a.getAttribute("aria-current") === "page").map((a) => a.dataset.testid);

describe("MusicLayout tabs", () => {
  it("renders the six tabs in order, as links to their pages", async () => {
    await mount("/music/listen");
    const nav = q("[data-music-tabs]")!;
    expect(nav.tagName).toBe("NAV");
    expect(nav.getAttribute("aria-label")).toBe("Music");
    expect(tabs().map((a) => a.textContent?.trim())).toEqual(["Listen now", "Playlists", "Albums", "Artists", "Songs", "On this Mac"]);
    expect(tabs().map((a) => a.getAttribute("href"))).toEqual([
      "/music/listen", "/music/playlists", "/music/albums", "/music/artists", "/music/songs", "/music/offline",
    ]);
    expect(current()).toEqual(["music-tab-listen"]);
    expect(q('[data-testid="page"]')!.textContent).toBe("listen:/music/listen");
  });

  it("names the offline tab for the platform: Mac, PC or computer", async () => {
    for (const [platform, label] of [["darwin", "On this Mac"], ["win32", "On this PC"], ["linux", "On this computer"]] as const) {
      document.documentElement.dataset.platform = platform;
      await mount("/music/listen");
      expect(q('[data-testid="music-tab-offline"]')!.textContent?.trim()).toBe(label);
      act(() => root!.unmount());
      container!.remove();
      root = null;
    }
  });

  it("navigates between tabs and moves the lit tab", async () => {
    await mount("/music/listen");
    await act(async () => { (q('[data-testid="music-tab-albums"]') as HTMLAnchorElement).click(); });
    expect(q('[data-testid="page"]')!.textContent).toBe("albums:/music/albums");
    expect(current()).toEqual(["music-tab-albums"]);
    await act(async () => { (q('[data-testid="music-tab-offline"]') as HTMLAnchorElement).click(); });
    expect(q('[data-testid="page"]')!.textContent).toBe("offline:/music/offline");
    expect(current()).toEqual(["music-tab-offline"]);
  });

  it("lights the owning tab on detail pages", async () => {
    expect(activeMusicTab("/music/lists/l1")).toBe("playlists");
    expect(activeMusicTab("/music/albums/tags/k1")).toBe("albums");
    expect(activeMusicTab("/music/artists/a1/")).toBe("artists");
    expect(activeMusicTab("/music")).toBeNull();
    expect(activeMusicTab("/music/nowhere")).toBeNull();
    await mount("/music/lists/l1");
    expect(current()).toEqual(["music-tab-playlists"]);
  });

  it("shows how much is kept on this Mac on its tab, and nothing when none is", async () => {
    await mount("/music/listen");
    expect(q('[data-testid="music-kept-size"]')).toBeNull();
    act(() => root!.unmount());
    container!.remove();
    usage.mockResolvedValue({ bytes: 5 * 1024 * 1024, files: 2 });
    await mount("/music/listen");
    const size = q('[data-testid="music-tab-offline"] [data-testid="music-kept-size"]');
    expect(size).not.toBeNull();
    expect(size!.textContent).toMatch(/5/);
  });

  it("has no tabs while Music is off here", async () => {
    music.state = "off";
    await mount("/music/listen");
    expect(q("[data-music-off]")).not.toBeNull();
    expect(q("[data-music-tabs]")).toBeNull();
  });
});
