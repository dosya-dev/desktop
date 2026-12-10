// apps/desktop/src/renderer/pages/music/ListenNow.test.tsx
//
// Music > Listen now under the Music layout route: Jump back in, Albums in
// your workspace and Recently played, each from the live API; a 404
// music_not_enabled from any Music read turns the whole route into the off
// state (not an error, and not a loop of retries).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const get = vi.fn();
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  api: { get: (p: string) => get(p), put: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
  apiBase: () => "https://api.test",
}));
const WS = { id: "ws_1", name: "Studio", music_enabled: 1, e2ee_mode: 0 };
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ workspaces: [WS], active: WS, setActive: () => {}, isLoading: false, isError: false, refetch: () => {} }),
  onWorkspaceChange: () => () => {},
  getActiveWorkspaceId: () => "ws_1",
}));
vi.mock("@/lib/use-permissions", () => ({
  usePermissions: () => ({ permissions: { access_music: true }, isError: false, can: () => true }),
}));
vi.mock("@/lib/use-music-enabled", () => ({ useMusicState: () => "on", useMusicEnabled: () => true }));

const playQueue = vi.fn();
const clear = vi.fn();
vi.mock("@/stores/music-player", () => {
  const state = { queue: [], index: 0, playing: false, playQueue: (...a: unknown[]) => playQueue(...a), clear: () => clear() };
  const useMusicPlayer = Object.assign((sel: (s: typeof state) => unknown) => sel(state), {
    getState: () => state,
    setState: () => {},
    subscribe: () => () => {},
  });
  return { useMusicPlayer };
});

const { ApiError } = await import("@/lib/api-client");
const { MusicLayout } = await import("./MusicLayout");
const { ListenNowPage } = await import("./ListenNow");

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  // The intro has its own tests (MusicIntro.test.tsx): here it has been seen.
  localStorage.setItem("dosya.music.introSeen:ws_1", "1");
  get.mockReset();
  playQueue.mockReset();
  clear.mockReset();
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
});

const flush = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

async function mount() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  // The app's own retry policy retries a 404 twice; the route must not wait for them.
  const qc = new QueryClient({ defaultOptions: { queries: { retry: 2, retryDelay: 10 } } });
  await act(async () => {
    root!.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={["/music/listen"]}>
          <Routes>
            <Route path="/music" element={<MusicLayout />}>
              <Route path="listen" element={<ListenNowPage />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
}

const song = (id: string, title: string, artist: string, duration_ms = 200_000) => ({
  file_id: id, name: `${title}.mp3`, folder_id: null, extension: "mp3", size_bytes: 1000, created_at: 1, title, artist, duration_ms,
});
const list = (id: string, title: string) => ({
  id, created_by: "u1", kind: "playlist", title, description: null, cover_file_id: null, home_folder_id: null, artist: null,
  album_type: null, release_date: null, genre: null, created_at: 1, updated_at: 1, access: "owner", song_count: 3, duration_ms: 1,
  cover_file_ids: [], member_count: 0, is_shared: false, owner_name: null,
});

describe("Music > Listen now", () => {
  it("route shows off state on 404", async () => {
    get.mockImplementation(async (p: string) => {
      if (p.startsWith("/api/music/")) throw new ApiError("Not found", 404, { error: "music_not_enabled" });
      throw new Error(`unexpected ${p}`);
    });
    await mount();
    expect(container!.textContent).toContain("Music is not available in this workspace.");
    expect(container!.querySelector('[data-music-page="listen"]')).toBeNull();
    // No error loop: the page is gone, so nothing asks again.
    const asked = get.mock.calls.length;
    await new Promise((r) => setTimeout(r, 80));
    await flush();
    expect(get.mock.calls.length).toBeLessThanOrEqual(asked + 3);
  });

  it("clicking a recently played song plays it", async () => {
    const recent = [
      { kind: "list", list: list("l1", "Late Night Drive") },
      { kind: "song", song: song("f1", "Midnight Exit", "Kaya Rivers") },
      { kind: "song", song: song("f2", "Harbour Lights", "Deniz & the Sails") },
    ];
    get.mockImplementation(async (p: string) => {
      if (p.startsWith("/api/music/home")) return { ok: true, recent, counts: { songs: 2, favourites: 0, recently_added: 0, most_played: 0, missing_tags: 0 } };
      if (p.startsWith("/api/music/lists")) return { ok: true, lists: [] };
      if (p.startsWith("/api/music/library")) return { ok: true, view: "albums", items: [], next_cursor: null, total: 0, truncated: false };
      throw new Error(`unexpected ${p}`);
    });
    await mount();
    expect(container!.querySelector('[data-section="jump-back-in"]')!.textContent).toContain("Late Night Drive");
    const rows = [...container!.querySelectorAll<HTMLButtonElement>('[data-section="recently-played"] button[data-recent-song]')];
    expect(rows.map((r) => r.dataset.recentSong)).toEqual(["f1", "f2"]);

    await act(async () => { rows[1].click(); });
    expect(playQueue).toHaveBeenCalledTimes(1);
    const [tracks, start] = playQueue.mock.calls[0] as [Array<{ fileId: string; title: string; artist: string | null }>, number];
    // The loaded list plays from the song that was clicked.
    expect(tracks.map((t) => t.fileId)).toEqual(["f1", "f2"]);
    expect(start).toBe(1);
    expect(tracks[1]).toMatchObject({ title: "Harbour Lights", artist: "Deniz & the Sails" });
  });
});
