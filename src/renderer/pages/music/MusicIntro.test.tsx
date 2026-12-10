// apps/desktop/src/renderer/pages/music/MusicIntro.test.tsx
//
// Music's intro on the way in (MusicLayout + components/music/MusicIntro): shown until Listen now is
// pressed once per workspace, whatever the library holds; Add songs only with upload permission,
// into the Music folder, then the library is re-read. Every Music tab with an empty library points
// back to it.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const get = vi.fn();
const post = vi.fn();
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  api: { get: (p: string) => get(p), post: (p: string, b: unknown) => post(p, b), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
  apiBase: () => "https://api.test",
}));
const WS = { id: "ws_1", name: "Studio", music_enabled: 1, e2ee_mode: 0 };
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ workspaces: [WS], active: WS, setActive: () => {}, isLoading: false, isError: false, refetch: () => {} }),
  onWorkspaceChange: () => () => {},
  getActiveWorkspaceId: () => "ws_1",
}));
const perms = vi.hoisted(() => ({ map: {} as Record<string, boolean> }));
vi.mock("@/lib/use-permissions", () => ({
  usePermissions: () => ({ permissions: perms.map, isError: false, can: (p: string) => !!perms.map[p], rootFolderId: null, rootFolderName: null }),
}));
vi.mock("@/lib/use-music-enabled", () => ({ useMusicState: () => "on", useMusicEnabled: () => true }));
const uploadFileInParts = vi.fn();
vi.mock("@/lib/upload-in-parts", () => ({ uploadFileInParts: (...a: unknown[]) => uploadFileInParts(...a) }));
vi.mock("@/stores/music-player", () => {
  const state = { queue: [], index: 0, playing: false, playQueue: () => {}, clear: () => {} };
  const useMusicPlayer = Object.assign((sel: (s: typeof state) => unknown) => sel(state), { getState: () => state, setState: () => {}, subscribe: () => () => {} });
  return { useMusicPlayer };
});

const { MusicLayout } = await import("./MusicLayout");
const { MUSIC_ACCEPT } = await import("@/components/music/MusicIntro");
const { musicIntroSeenKey } = await import("@/lib/music-intro-seen");
const { PlaylistsPage } = await import("./Playlists");
const { AlbumsPage } = await import("./Albums");
const { ArtistsPage } = await import("./Artists");
const { SongsPage } = await import("./Songs");
const { ListenNowPage } = await import("./ListenNow");

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as { electronAPI: unknown }).electronAPI = { musicUsage: () => Promise.resolve({ bytes: 0, files: 0 }) };
});

let songs = 0;
let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  localStorage.clear();
  songs = 0;
  perms.map = { access_music: true, upload_files: true, create_folders: true };
  get.mockReset();
  get.mockImplementation(async (p: string) => {
    if (p.startsWith("/api/music/home")) return { ok: true, recent: [], counts: { songs, favourites: 0, recently_added: 0, most_played: 0, missing_tags: 0 } };
    if (p.startsWith("/api/music/lists")) return { ok: true, lists: [] };
    if (p.startsWith("/api/music/library")) return { ok: true, view: "songs", items: [], next_cursor: null, total: 0, truncated: false };
    return { ok: true };
  });
  post.mockReset();
  post.mockResolvedValue({ ok: true, folder: { id: "fold_music" } });
  uploadFileInParts.mockReset();
  uploadFileInParts.mockResolvedValue({ fileId: "f1" });
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
});

// Busy machines run these slowly: room for the page's few async reads.
vi.setConfig({ testTimeout: 20_000 });

const flush = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
/** Flushes until `sel` is on the page (or a few seconds pass). */
const waitFor = async (sel: string) => {
  for (let i = 0; i < 60 && !container!.querySelector(sel); i++) await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
};

function Where() {
  const l = useLocation();
  return <output data-testid="where">{l.pathname + l.search}</output>;
}

async function mount(at: string, pages: Record<string, ComponentType> = {}) {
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
              {["listen", "playlists", "albums", "artists", "songs"].map((p) => {
                const P = pages[p];
                return <Route key={p} path={p} element={P ? <P /> : <p data-testid="page">{p}</p>} />;
              })}
            </Route>
          </Routes>
          <Where />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
}

const q = <T extends HTMLElement = HTMLElement>(sel: string) => container!.querySelector<T>(sel);
const intro = () => q('[data-testid="music-intro"]');
const homeCalls = () => get.mock.calls.filter((c) => String(c[0]).startsWith("/api/music/home")).length;

describe("Music intro", () => {
  it("first visit shows the intro in place of the tabs", async () => {
    await mount("/music/listen");
    expect(intro()).not.toBeNull();
    expect(q("[data-music-tabs]")).toBeNull();
    expect(container!.textContent).toContain("All your music in one place");
    expect(container!.textContent).toContain("Already have songs in Files? They show up here on their own.");
    expect(container!.textContent).toContain("Supported formats: MP3, M4A, AAC, FLAC, WAV, OGG, Opus, AIFF, WMA, MKA");
    expect(container!.textContent).toContain("keep songs on this Mac");
    expect(q('[data-testid="music-intro-listen"]')!.textContent).toBe("Listen now");
  });

  it("shows on first visit even when the library has songs", async () => {
    songs = 5;
    await mount("/music");
    expect(intro()).not.toBeNull();
  });

  it("Listen now marks it seen and opens Listen now", async () => {
    await mount("/music");
    await act(async () => { q<HTMLButtonElement>('[data-testid="music-intro-listen"]')!.click(); });
    await flush();
    expect(localStorage.getItem(musicIntroSeenKey("ws_1"))).toBe("1");
    expect(intro()).toBeNull();
    expect(q("[data-music-tabs]")).not.toBeNull();
    expect(q('[data-testid="where"]')!.textContent).toBe("/music/listen");
  });

  it("once seen, an empty library shows the normal page with the compact empty state", async () => {
    localStorage.setItem(musicIntroSeenKey("ws_1"), "1");
    await mount("/music/listen", { listen: ListenNowPage });
    await waitFor("[data-music-empty-library]");
    expect(intro()).toBeNull();
    expect(q("[data-music-empty-library]")).not.toBeNull();
    expect(container!.textContent).not.toContain("Jump back in");
    expect(q('[data-testid="music-get-started"]')!.getAttribute("href")).toBe("/music/listen?intro=1");
  });

  it("?intro=1 opens it again", async () => {
    localStorage.setItem(musicIntroSeenKey("ws_1"), "1");
    await mount("/music/listen?intro=1");
    expect(intro()).not.toBeNull();
    await act(async () => { q<HTMLButtonElement>('[data-testid="music-intro-listen"]')!.click(); });
    await flush();
    expect(q('[data-testid="where"]')!.textContent).toBe("/music/listen");
    expect(intro()).toBeNull();
  });

  it("a deep link to another tab opens that tab", async () => {
    await mount("/music/playlists");
    expect(intro()).toBeNull();
    expect(q('[data-testid="page"]')!.textContent).toBe("playlists");
  });

  it("hides Add songs without upload permission", async () => {
    perms.map = { access_music: true, upload_files: false };
    await mount("/music/listen");
    expect(q('[data-testid="music-intro-add-songs"]')).toBeNull();
    expect(q('[data-testid="music-intro-listen"]')).not.toBeNull();
    expect(q('[data-testid="music-intro-open-files"]')!.getAttribute("href")).toBe("/files");
  });

  it("Add songs opens an audio-only picker", async () => {
    await mount("/music/listen");
    const input = q<HTMLInputElement>('[data-testid="music-intro-add-songs-input"]')!;
    expect(input.accept).toBe(MUSIC_ACCEPT);
    expect(input.accept).toContain("audio/*");
    expect(input.multiple).toBe(true);
    const click = vi.spyOn(input, "click").mockImplementation(() => {});
    await act(async () => { q<HTMLButtonElement>('[data-testid="music-intro-add-songs"]')!.click(); });
    expect(click).toHaveBeenCalledTimes(1);
  });

  it("uploads picked songs into the Music folder, then re-reads the library", async () => {
    await mount("/music/listen");
    const input = q<HTMLInputElement>('[data-testid="music-intro-add-songs-input"]')!;
    Object.defineProperty(input, "files", { value: [new File(["x"], "one.mp3"), new File(["x"], "notes.txt")], configurable: true });
    const before = homeCalls();
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    await flush();
    await waitFor('[data-testid="music-intro-status"] span');
    expect(post).toHaveBeenCalledWith("/api/folders", { workspace_id: "ws_1", parent_id: null, name: "Music" });
    expect(uploadFileInParts).toHaveBeenCalledTimes(1);
    expect(uploadFileInParts.mock.calls[0][0]).toMatchObject({ fileName: "one.mp3", workspaceId: "ws_1", folderId: "fold_music" });
    expect(homeCalls()).toBeGreaterThan(before);
    expect(q('[data-testid="music-intro-status"]')!.textContent).toContain("We’re reading your songs…");
  });

  it("fills the content area, and its pictures are hidden from screen readers", async () => {
    await mount("/music/listen");
    expect(intro()!.className).toContain("h-full");
    const column = q('[data-testid="music-intro-column"]')!;
    expect(column.className).toContain("min-h-full");
    expect(q('[data-testid="music-intro-hero"]')!.className).toContain("flex-1");
    expect(column.lastElementChild).toBe(q('[data-testid="music-intro-explainers"]'));
    const arts = [...container!.querySelectorAll("[data-music-art]")];
    expect(arts).toHaveLength(3);
    for (const a of arts) expect(a.getAttribute("aria-hidden")).toBe("true");
    expect(arts[0].className).toContain("h-[clamp(220px,38vh,360px)]");
    for (const a of arts.slice(1)) expect(a.className).toContain("[@media(max-height:680px)]:hidden");
  });
});

describe("Music tabs with an empty library", () => {
  const tabs: Array<[string, ComponentType]> = [["playlists", PlaylistsPage], ["albums", AlbumsPage], ["artists", ArtistsPage], ["songs", SongsPage]];
  for (const [name, Page] of tabs) {
    it(`${name} points back to the intro`, async () => {
      localStorage.setItem(musicIntroSeenKey("ws_1"), "1");
      await mount(`/music/${name}`, { [name]: Page });
      await waitFor("[data-music-empty-library]");
      expect(q("[data-music-empty-library]")).not.toBeNull();
      expect(q('[data-testid="music-get-started"]')!.getAttribute("href")).toBe("/music/listen?intro=1");
    });
  }
});
