// apps/desktop/src/renderer/pages/music/music-errors.test.tsx
//
// A failed Music read is never an empty library. Each screen shows the shared
// error state (not "No playlists yet", "No albums yet" and so on) and its
// Try again asks the server again; a 404/403 on a detail page keeps the
// "not found" copy, with no retry, because asking again cannot help.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const get = vi.fn();
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  api: { get: (p: string) => get(p), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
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
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/stores/music-player", () => {
  const state = { queue: [], index: 0, playing: false, playQueue: () => {}, playAt: () => {}, clear: () => {} };
  const useMusicPlayer = Object.assign((sel: (s: typeof state) => unknown) => sel(state), {
    getState: () => state, setState: () => {}, subscribe: () => () => {},
  });
  return { useMusicPlayer };
});

const { ApiError } = await import("@/lib/api-client");
const { ListenNowPage } = await import("./ListenNow");
const { PlaylistsPage } = await import("./Playlists");
const { AlbumsPage } = await import("./Albums");
const { ArtistsPage } = await import("./Artists");
const { ArtistPage } = await import("./Artist");
const { TagAlbumPage } = await import("./TagAlbum");
const { ListPage } = await import("./ListPage");
const { AddSongsDialog } = await import("@/components/music/AddSongsDialog");

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
beforeEach(() => { get.mockReset(); });
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
});

const flush = async () => { for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

async function render(path: string, at: string, node: React.ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { gcTime: 0 } } });
  await act(async () => {
    root!.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[at]}>
          <Routes><Route path={path} element={node} /></Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
}

const HOME = { ok: true, recent: [], counts: { songs: 2, favourites: 0, recently_added: 0, most_played: 0, missing_tags: 0 } };
const emptyLib = (view: string) => ({ ok: true, view, items: [], next_cursor: null, total: 0, truncated: false });
const song = (id: string) => ({
  file_id: id, name: `${id}.mp3`, folder_id: null, extension: "mp3", size_bytes: 1, created_at: 1,
  title: `Song ${id}`, artist: "Kaya", album: "Nights", album_artist: "Kaya", duration_ms: 1000, has_artwork: 0,
});
const LIST = {
  id: "l1", created_by: "u1", kind: "playlist", title: "Late Night Drive", description: null, cover_file_id: null, home_folder_id: null,
  artist: null, album_type: null, release_date: null, genre: null, created_at: 1, updated_at: 1, access: "owner", song_count: 1,
  duration_ms: 1, cover_file_ids: [], member_count: 0, is_shared: false, owner_name: null,
};

/**
 * Serve every Music read; `failing(p)` returns the error a path should throw
 * while the test keeps it failing.
 */
function serve(failing: (p: string) => Error | null, extra: (p: string) => unknown = () => undefined) {
  get.mockImplementation(async (p: string) => {
    const err = failing(p);
    if (err) throw err;
    const x = extra(p);
    if (x !== undefined) return x;
    if (p.startsWith("/api/music/home")) return HOME;
    if (p.startsWith("/api/music/lists/l1/items")) return { ok: true, items: [], hidden_count: 0 };
    if (p.startsWith("/api/music/lists/l1?")) return { ok: true, list: LIST, members: [], home_folder: null };
    if (p.startsWith("/api/music/lists")) return { ok: true, lists: [] };
    if (p.startsWith("/api/music/library")) {
      const view = new URLSearchParams(p.split("?")[1]).get("view") ?? "songs";
      return emptyLib(view);
    }
    if (p.startsWith("/api/team")) return { ok: true, members: [] };
    throw new Error(`unexpected GET ${p}`);
  });
}

const boom = () => new ApiError("Internal error", 500);
const q = (sel: string) => document.querySelector<HTMLElement>(sel);
const calls = (prefix: string) => get.mock.calls.filter((c) => (c[0] as string).startsWith(prefix)).length;
const retry = async (testId: string) => {
  const btn = q(`[data-testid="${testId}"] [data-error-retry]`);
  expect(btn, `${testId} has Try again`).not.toBeNull();
  await act(async () => { btn!.click(); });
  await flush();
};

describe("Music screens: a failed read shows the error state and Try again asks again", () => {
  it("Listen now: a failed home read is not 'Nothing played yet'", async () => {
    let fail = true;
    serve((p) => (fail && p.startsWith("/api/music/home") ? boom() : null));
    await render("/music/listen", "/music/listen", <ListenNowPage />);
    expect(q('[data-testid="listen-home-error"]')).not.toBeNull();
    expect(container!.textContent).not.toContain("Nothing played yet");
    const before = calls("/api/music/home");
    fail = false;
    await retry("listen-home-error");
    expect(calls("/api/music/home")).toBe(before + 1);
    expect(q('[data-testid="listen-home-error"]')).toBeNull();
    expect(container!.textContent).toContain("Nothing played yet");
  });

  it("Listen now: failed album reads are not 'No albums yet'", async () => {
    let fail = true;
    serve((p) => (fail && p.startsWith("/api/music/lists") ? boom() : null));
    await render("/music/listen", "/music/listen", <ListenNowPage />);
    expect(q('[data-testid="listen-albums-error"]')).not.toBeNull();
    fail = false;
    await retry("listen-albums-error");
    expect(q('[data-testid="listen-albums-error"]')).toBeNull();
  });

  it("Playlists: a failed read is not 'No playlists yet'", async () => {
    let fail = true;
    serve((p) => (fail && p.startsWith("/api/music/lists") ? boom() : null));
    await render("/music/playlists", "/music/playlists", <PlaylistsPage />);
    expect(q('[data-testid="playlists-error"]')).not.toBeNull();
    expect(q('[data-testid="playlists-error"] [data-empty-badge]')).not.toBeNull();
    expect(container!.textContent).toContain("We couldn't load your playlists");
    expect(container!.textContent).toContain("Your playlists and songs are still here. Try again in a moment.");
    expect(container!.textContent).not.toContain("No playlists yet");
    const before = calls("/api/music/lists");
    fail = false;
    await retry("playlists-error");
    expect(calls("/api/music/lists")).toBe(before + 1);
    expect(container!.textContent).toContain("No playlists yet");
  });

  it("Albums: failed reads are not 'No albums yet' (made albums and tag albums)", async () => {
    let fail = true;
    serve((p) => (fail && (p.startsWith("/api/music/lists") || p.startsWith("/api/music/library")) ? boom() : null));
    await render("/music/albums", "/music/albums", <AlbumsPage />);
    expect(q('[data-testid="albums-error"]')).not.toBeNull();
    expect(q('[data-testid="tag-albums-error"]')).not.toBeNull();
    expect(container!.textContent).not.toContain("No albums yet");
    fail = false;
    await retry("albums-error");
    await retry("tag-albums-error");
    expect(q('[data-testid="albums-error"]')).toBeNull();
    expect(q('[data-testid="tag-albums-error"]')).toBeNull();
    expect(container!.textContent).toContain("No albums yet");
  });

  it("Artists: a failed read is not 'No artists yet'", async () => {
    let fail = true;
    serve((p) => (fail && p.startsWith("/api/music/library") ? boom() : null));
    await render("/music/artists", "/music/artists", <ArtistsPage />);
    expect(q('[data-testid="artists-error"]')).not.toBeNull();
    expect(container!.textContent).not.toContain("No artists yet");
    fail = false;
    await retry("artists-error");
    expect(container!.textContent).toContain("No artists yet");
  });

  it("Artist: a 500 shows the error state with Try again; a 404 keeps 'not found' without one", async () => {
    let err: Error | null = boom();
    serve((p) => (p.startsWith("/api/music/library") ? err : null), (p) =>
      p.startsWith("/api/music/library") && p.includes("view=songs") ? { ok: true, view: "songs", items: [song("s1")], next_cursor: null, total: 1, truncated: false } : undefined);
    await render("/music/artists/:key", "/music/artists/kaya", <ArtistPage />);
    expect(q('[data-testid="artist-error"]')).not.toBeNull();
    expect(container!.textContent).not.toContain("find this artist");
    err = null;
    await retry("artist-error");
    expect(q('[data-music-page="artist"]')).not.toBeNull();

    act(() => root!.unmount()); root = null; container?.remove();
    err = new ApiError("Not found", 404);
    await render("/music/artists/:key", "/music/artists/kaya", <ArtistPage />);
    expect(container!.textContent).toContain("find this artist");
    expect(q("[data-error-retry]")).toBeNull();
  });

  it("Tag album: a 500 shows the error state with Try again; a 403 keeps 'not found'", async () => {
    let err: Error | null = boom();
    serve((p) => (p.startsWith("/api/music/library") ? err : null), (p) =>
      p.startsWith("/api/music/library") ? { ok: true, view: "songs", items: [song("s1")], next_cursor: null, total: 1, truncated: false } : undefined);
    await render("/music/albums/tags/:key", "/music/albums/tags/nights", <TagAlbumPage />);
    expect(q('[data-testid="tag-album-error"]')).not.toBeNull();
    err = null;
    await retry("tag-album-error");
    expect(q('[data-music-page="tag-album"]')).not.toBeNull();

    act(() => root!.unmount()); root = null; container?.remove();
    err = new ApiError("Forbidden", 403);
    await render("/music/albums/tags/:key", "/music/albums/tags/nights", <TagAlbumPage />);
    expect(container!.textContent).toContain("find this album");
    expect(q("[data-error-retry]")).toBeNull();
  });

  it("List page: a 500 on the list is the error state; a 404 keeps 'not found'", async () => {
    let err: Error | null = boom();
    serve((p) => (p.startsWith("/api/music/lists/l1?") ? err : null));
    await render("/music/lists/:id", "/music/lists/l1", <ListPage />);
    expect(q('[data-testid="list-error"]')).not.toBeNull();
    expect(container!.textContent).not.toContain("find this playlist");
    err = null;
    await retry("list-error");
    expect(q('[data-music-page="list"]')).not.toBeNull();

    act(() => root!.unmount()); root = null; container?.remove();
    err = new ApiError("Not found", 404);
    await render("/music/lists/:id", "/music/lists/l1", <ListPage />);
    expect(container!.textContent).toContain("find this playlist");
    expect(q("[data-error-retry]")).toBeNull();
  });

  it("List page: failed songs are not 'No songs yet'", async () => {
    let fail = true;
    serve((p) => (fail && p.startsWith("/api/music/lists/l1/items") ? boom() : null));
    await render("/music/lists/:id", "/music/lists/l1", <ListPage />);
    expect(q('[data-testid="list-songs-error"]')).not.toBeNull();
    expect(container!.textContent).not.toContain("No songs yet");
    const before = calls("/api/music/lists/l1/items");
    fail = false;
    await retry("list-songs-error");
    expect(calls("/api/music/lists/l1/items")).toBe(before + 1);
    expect(container!.textContent).toContain("No songs yet");
  });

  it("Add songs dialog: a failed library read is not 'No songs found'", async () => {
    let fail = true;
    serve((p) => (fail && p.startsWith("/api/music/library") ? boom() : null));
    await render("/", "/", <AddSongsDialog listId="l1" existingIds={new Set()} onClose={() => {}} />);
    expect(q('[data-testid="add-songs-error"]')).not.toBeNull();
    expect(document.body.textContent).not.toContain("No songs found");
    fail = false;
    await retry("add-songs-error");
    expect(document.body.textContent).toContain("No songs found");
  });
});
