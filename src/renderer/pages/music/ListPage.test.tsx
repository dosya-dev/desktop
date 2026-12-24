// apps/desktop/src/renderer/pages/music/ListPage.test.tsx
//
// Music > one playlist or album (/music/lists/:id), plus the dialogs it opens:
// role-based controls, reorder (whole visible order; a stale order refetches),
// the New album upload (songs land in the order picked, whatever order the
// uploads finish in; a retry never makes a second album), Share (whole member
// list in one PUT) and Up next (the player queue after the current song).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const get = vi.fn();
const post = vi.fn();
const put = vi.fn();
const patch = vi.fn();
const del = vi.fn();
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  api: {
    get: (p: string) => get(p),
    post: (p: string, b?: unknown) => post(p, b),
    put: (p: string, b?: unknown) => put(p, b),
    patch: (p: string, b?: unknown) => patch(p, b),
    delete: (p: string, b?: unknown) => del(p, b),
  },
  apiBase: () => "https://api.test",
}));
const WS = { id: "ws_1", name: "Studio", music_enabled: 1, e2ee_mode: 0 };
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ workspaces: [WS], active: WS, setActive: () => {}, isLoading: false, isError: false, refetch: () => {} }),
  onWorkspaceChange: () => () => {},
  getActiveWorkspaceId: () => "ws_1",
}));
vi.mock("@/lib/use-music-enabled", () => ({ useMusicState: () => "on", useMusicEnabled: () => true }));
const toastError = vi.fn();
const toastSuccess = vi.fn();
vi.mock("sonner", () => ({ toast: { error: (...a: unknown[]) => toastError(...a), success: (...a: unknown[]) => toastSuccess(...a) } }));

const upload = vi.fn();
vi.mock("@/lib/upload-in-parts", () => ({ uploadFileInParts: (...a: unknown[]) => upload(...a) }));
vi.mock("@/lib/upload-transport", () => ({ uploadTransport: {} }));

const playAt = vi.fn();
const playQueue = vi.fn();
const player = { queue: [] as Array<{ fileId: string; title: string; artist: string | null; durationMs: number | null }>, index: 0, playing: false };
vi.mock("@/stores/music-player", () => {
  const state = () => ({ ...player, playAt: (i: number) => playAt(i), playQueue: (...a: unknown[]) => playQueue(...a), clear: () => {} });
  const useMusicPlayer = Object.assign((sel: (s: ReturnType<typeof state>) => unknown) => sel(state()), {
    getState: state,
    setState: () => {},
    subscribe: () => () => {},
  });
  return { useMusicPlayer };
});

const { ApiError } = await import("@/lib/api-client");
const { ListPage } = await import("./ListPage");
const { ListFormDialog } = await import("@/components/music/ListFormDialog");
const { UpNextPanel } = await import("@/components/music/UpNextPanel");
const { MusicLayout } = await import("./MusicLayout");
const { PlaylistsPage } = await import("./Playlists");
const { addAlbumSongs } = await import("@/lib/music-album-upload");
const { finishAlbum } = await import("@/components/music/ListFormDialog");

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  for (const f of [get, post, put, patch, del, toastError, toastSuccess, upload, playAt, playQueue]) f.mockReset();
  player.queue = [];
  player.index = 0;
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
});

const flush = async () => { for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

async function render(node: React.ReactNode, at = "/music/lists/l1") {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root!.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[at]}>
          <Routes>
            <Route path="/music/lists/:id" element={node} />
            <Route path="*" element={<p data-page="elsewhere" />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
}

const list = (over: Record<string, unknown> = {}) => ({
  id: "l1", created_by: "u1", kind: "playlist", title: "Late Night Drive", description: null, cover_file_id: null, home_folder_id: null,
  artist: null, album_type: null, release_date: null, genre: null, created_at: 1, updated_at: 1, access: "owner", song_count: 3,
  duration_ms: 600_000, cover_file_ids: [], member_count: 0, is_shared: false, owner_name: null, ...over,
});
const item = (id: string, title: string) => ({
  file_id: id, position: 0, added_by: "u1", added_at: 1, name: `${title}.mp3`, size_bytes: 1000, extension: "mp3",
  meta: { title, artist: "Kaya Rivers", album: "Nights", duration_ms: 200_000 },
});
const ITEMS = [item("a", "Alpha"), item("b", "Bravo"), item("c", "Charlie")];

function serveList(l: ReturnType<typeof list>, items = ITEMS, extra: (p: string) => unknown = () => undefined) {
  get.mockImplementation(async (p: string) => {
    const x = extra(p);
    if (x !== undefined) return x;
    if (p.startsWith("/api/music/lists/l1/items")) return { ok: true, items, hidden_count: 0 };
    if (p.startsWith("/api/music/lists/l1/members")) return { ok: true, members: [] };
    if (p.startsWith("/api/music/lists/l1?")) return { ok: true, list: l, members: [], home_folder: null };
    if (p.startsWith("/api/team")) return { ok: true, members: [] };
    throw new Error(`unexpected GET ${p}`);
  });
}

const q = (sel: string) => container!.querySelector<HTMLElement>(sel);
const qa = (sel: string) => [...container!.querySelectorAll<HTMLElement>(sel)];
// Dialogs render inside the container too (no portal), but look in the whole document to be safe.
const dq = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const click = async (el: Element | null) => { expect(el).not.toBeNull(); await act(async () => { (el as HTMLElement).click(); }); await flush(); };

async function typeInto(el: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function pickFiles(el: HTMLInputElement, files: File[]) {
  await act(async () => {
    Object.defineProperty(el, "files", { value: files, configurable: true });
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("Music > list page", () => {
  it("viewer sees no edit controls", async () => {
    serveList(list({ access: "viewer", is_shared: true, owner_name: "Deniz" }));
    await render(<ListPage />);
    expect(q('[data-music-page="list"]')).not.toBeNull();
    expect(qa("[data-song-row]").map((r) => r.dataset.songRow)).toEqual(["a", "b", "c"]);
    // Listening is for everybody.
    expect(q('[data-action="play"]')).not.toBeNull();
    expect(q('[data-action="shuffle"]')).not.toBeNull();
    for (const a of ["add-songs", "upload-songs", "share", "edit", "delete", "move-up", "move-down", "remove"]) {
      expect(q(`[data-action="${a}"]`), a).toBeNull();
    }
    expect(qa("[data-song-row][draggable=true]")).toHaveLength(0);
    // Keep on this Mac shows for every role; this test window has no keep bridge, so it is disabled.
    expect((q('[data-testid="keep-switch"]') as HTMLButtonElement).disabled).toBe(true);
    // Up next sits beside the table.
    expect(q('[data-testid="up-next"]')).not.toBeNull();
  });

  it("contributor may add songs but not reorder, remove or share", async () => {
    serveList(list({ access: "contributor", is_shared: true }));
    await render(<ListPage />);
    expect(q('[data-action="add-songs"]')).not.toBeNull();
    for (const a of ["share", "edit", "delete", "move-up", "remove"]) expect(q(`[data-action="${a}"]`), a).toBeNull();
  });

  it("reorder sends full id list; stale refetches", async () => {
    serveList(list({ access: "editor", is_shared: true }));
    put.mockResolvedValueOnce({ ok: true });
    await render(<ListPage />);
    expect(q('[data-action="share"]')).toBeNull();
    expect(q('[data-action="delete"]')).toBeNull();

    // Move Alpha down: the whole visible order goes in one PUT.
    await click(q('[data-row-actions="a"] [data-action="move-down"]'));
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]).toEqual(["/api/music/lists/l1/items", { workspace_id: "ws_1", file_ids: ["b", "a", "c"] }]);
    expect(qa("[data-song-row]").map((r) => r.dataset.songRow)).toEqual(["b", "a", "c"]);

    // Someone else changed the list: the server refuses, the page reloads it and says so.
    put.mockRejectedValueOnce(new ApiError("Conflict", 409, { error: "stale_order" }));
    const itemReads = () => get.mock.calls.filter(([p]) => String(p).startsWith("/api/music/lists/l1/items")).length;
    const before = itemReads();
    await click(q('[data-row-actions="c"] [data-action="move-up"]'));
    expect(put.mock.calls[1][1]).toEqual({ workspace_id: "ws_1", file_ids: ["b", "c", "a"] });
    expect(itemReads()).toBeGreaterThan(before);
    expect(toastError).toHaveBeenCalledWith(expect.stringMatching(/changed/i));
  });

  it("owner deletes an album and chooses whether its folder stays", async () => {
    serveList(list({ kind: "album", album_type: "ep", release_date: "2026-03-14" }));
    del.mockResolvedValue({ ok: true });
    await render(<ListPage />);
    expect(q('[data-music-page="list"]')!.textContent).toContain("EP · 2026");
    await click(q('[data-action="delete"]'));
    expect(dq('[data-testid="delete-list-dialog"]')!.textContent).toContain("Are you sure?");
    await click(dq('[data-action="delete-album-keep-folder"]'));
    expect(del).toHaveBeenCalledWith("/api/music/lists/l1?workspace_id=ws_1&keep_folder=1", undefined);
    expect(q('[data-page="elsewhere"]')).not.toBeNull();
  });

  it("share saves roles", async () => {
    serveList(list(), ITEMS, (p) => {
      if (p.startsWith("/api/music/lists/l1/members")) return { ok: true, members: [{ principal_type: "user", principal_id: "u2", role: "viewer" }] };
      if (p.startsWith("/api/team")) return { ok: true, members: [
        { user_id: "u1", name: "Firat Owner", email: "o@x.test" },
        { user_id: "u2", name: "Deniz Sails", email: "d@x.test" },
        { user_id: "u3", name: "Kaya Rivers", email: "k@x.test" },
      ] };
      return undefined;
    });
    put.mockResolvedValue({ ok: true, members: [] });
    await render(<ListPage />);
    await click(q('[data-action="share"]'));
    const dialog = dq('[data-testid="share-dialog"]')!;
    expect(dialog.closest('[role="dialog"]')!.getAttribute("aria-labelledby")).toBe("music-share-title");
    expect(dialog.querySelector('[data-person="u2"]')!.textContent).toContain("Deniz Sails");

    // u2 can now edit; invite u3 (Can listen by default); and the whole workspace can add songs.
    const role = dialog.querySelector<HTMLSelectElement>('[data-testid="share-role-u2"]')!;
    await act(async () => { role.value = "editor"; role.dispatchEvent(new Event("change", { bubbles: true })); });
    await typeInto(dialog.querySelector<HTMLInputElement>('[data-testid="share-invite-input"]')!, "kaya");
    await click(dialog.querySelector('[data-invite="u3"]'));
    await click(dialog.querySelector('[data-testid="share-everyone-switch"]'));
    const everyone = dq<HTMLSelectElement>('[data-testid="share-everyone-role"]')!;
    await act(async () => { everyone.value = "contributor"; everyone.dispatchEvent(new Event("change", { bubbles: true })); });
    await click(dq('[data-testid="share-done"]'));

    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]).toEqual(["/api/music/lists/l1/members", {
      workspace_id: "ws_1",
      members: [
        { principal_type: "workspace", principal_id: "ws_1", role: "contributor" },
        { principal_type: "user", principal_id: "u2", role: "editor" },
        { principal_type: "user", principal_id: "u3", role: "viewer" },
      ],
      base: [{ principal_type: "user", principal_id: "u2", role: "viewer" }],
    }]);
    expect(dq('[data-testid="share-dialog"]')).toBeNull();
  });
});

describe("Music > Up next", () => {
  it("Up next shows the queue after the current song", async () => {
    player.queue = [
      { fileId: "x", title: "Before", artist: null, durationMs: null },
      { fileId: "y", title: "Now", artist: null, durationMs: null },
      { fileId: "z", title: "Next One", artist: "Deniz", durationMs: 61_000 },
      { fileId: "w", title: "Last One", artist: null, durationMs: null },
    ];
    player.index = 1;
    await render(<UpNextPanel />);
    const rows = qa("[data-up-next]");
    expect(rows.map((r) => r.dataset.upNext)).toEqual(["z", "w"]);
    expect(rows[0].textContent).toContain("Next One");
    expect(rows[0].textContent).toContain("1:01");
    await click(rows[1]);
    expect(playAt).toHaveBeenCalledWith(3);
  });

  it("says so when nothing is queued after the current song", async () => {
    player.queue = [{ fileId: "y", title: "Now", artist: null, durationMs: null }];
    await render(<UpNextPanel />);
    expect(qa("[data-up-next]")).toHaveLength(0);
    expect(q('[data-testid="up-next"]')!.textContent).toContain("Nothing up next");
  });
});

describe("Music > New album", () => {
  const deferred = () => {
    let resolve!: (v: { fileId: string }) => void;
    const promise = new Promise<{ fileId: string }>((r) => { resolve = r; });
    return { promise, resolve };
  };

  function serveCreate(opts: { folderFailsOnce?: boolean } = {}) {
    let folderCalls = 0;
    post.mockImplementation(async (p: string, b: unknown) => {
      if (p === "/api/music/lists") return { ok: true, list: list({ id: "al1", kind: "album", title: (b as { title: string }).title }) };
      if (p === "/api/music/lists/al1/home-folder") {
        folderCalls += 1;
        if (opts.folderFailsOnce && folderCalls === 1) throw new Error("offline");
        return { ok: true, folder_id: "fold1" };
      }
      if (p === "/api/music/lists/al1/items") return { ok: true, added: (b as { file_ids: string[] }).file_ids.length };
      throw new Error(`unexpected POST ${p}`);
    });
  }
  const itemBatches = () => post.mock.calls.filter(([p]) => p === "/api/music/lists/al1/items").map(([, b]) => (b as { file_ids: string[] }).file_ids);
  const creates = () => post.mock.calls.filter(([p]) => p === "/api/music/lists").length;

  it("album upload adds finished files in picked order", async () => {
    serveCreate();
    get.mockImplementation(async () => ({ ok: true, view: "songs", items: [], next_cursor: null, total: 0, truncated: false }));
    const jobs = new Map<string, ReturnType<typeof deferred>>();
    upload.mockImplementation((req: { fileName: string }) => {
      const d = deferred();
      jobs.set(req.fileName, d);
      return d.promise;
    });
    const onCreated = vi.fn();
    const onClose = vi.fn();
    await render(<ListFormDialog kind="album" onClose={onClose} onCreated={onCreated} />);

    await typeInto(dq<HTMLInputElement>("#album-title")!, "Harbour Lights");
    await typeInto(dq<HTMLInputElement>("#album-release")!, "2026-02-30");
    expect(dq('[data-testid="album-date-error"]')).not.toBeNull();
    expect(dq<HTMLButtonElement>('[data-action="submit-album"]')!.disabled).toBe(true);
    await typeInto(dq<HTMLInputElement>("#album-release")!, "2026-02-28");

    const files = ["one.mp3", "two.mp3", "three.mp3"].map((n) => new File(["x"], n, { type: "audio/mpeg" }));
    await pickFiles(dq<HTMLInputElement>('[data-testid="album-songs-input"]')!, [...files, new File(["x"], "notes.txt")]);
    expect(toastError).toHaveBeenCalledWith("Only audio files can go in an album.");
    expect(dq('[data-testid="album-entries"]')!.querySelectorAll("li")).toHaveLength(3);

    await click(dq('[data-action="submit-album"]'));
    expect(creates()).toBe(1);
    expect(post.mock.calls.find(([p]) => p === "/api/music/lists")![1]).toMatchObject({ kind: "album", title: "Harbour Lights", release_date: "2026-02-28" });
    // The album opens at once; the uploads carry on in the background, into the album's own folder.
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: "al1" }));
    expect(upload.mock.calls.every(([req]) => (req as { folderId: string }).folderId === "fold1")).toBe(true);

    // Uploads run two at a time; the second finishes first and must wait for the first.
    expect([...jobs.keys()]).toEqual(["one.mp3", "two.mp3"]);
    await act(async () => { jobs.get("two.mp3")!.resolve({ fileId: "f2" }); });
    await flush();
    expect(itemBatches()).toEqual([]);
    await act(async () => { jobs.get("one.mp3")!.resolve({ fileId: "f1" }); });
    await flush();
    await act(async () => { jobs.get("three.mp3")!.resolve({ fileId: "f3" }); });
    await flush();
    expect(itemBatches().flat()).toEqual(["f1", "f2", "f3"]);
    expect(itemBatches()[0]).toEqual(["f1", "f2"]);
  });

  it("a retry after a failed setup reuses the album it already made", async () => {
    serveCreate({ folderFailsOnce: true });
    upload.mockResolvedValue({ fileId: "f1" });
    const onCreated = vi.fn();
    await render(<ListFormDialog kind="album" onClose={() => {}} onCreated={onCreated} />);
    await typeInto(dq<HTMLInputElement>("#album-title")!, "Harbour Lights");
    await pickFiles(dq<HTMLInputElement>('[data-testid="album-songs-input"]')!, [new File(["x"], "one.mp3", { type: "audio/mpeg" })]);

    await click(dq('[data-action="submit-album"]'));
    expect(toastError).toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
    expect(dq('[data-testid="album-form"]')).not.toBeNull();

    await click(dq('[data-action="submit-album"]'));
    expect(creates()).toBe(1);
    expect(onCreated).toHaveBeenCalledTimes(1);
    await flush();
    expect(itemBatches().flat()).toEqual(["f1"]);
  });
});

describe("Music > New playlist", () => {
  it("the New playlist button opens the dialog and the new playlist opens", async () => {
    get.mockImplementation(async (p: string) => {
      if (p.startsWith("/api/music/lists?")) return { ok: true, lists: [] };
      if (p.startsWith("/api/music/lists/p1")) return { ok: true, list: list({ id: "p1", title: "Road Trip" }), members: [], home_folder: null };
      return { ok: true, items: [], hidden_count: 0 };
    });
    post.mockResolvedValue({ ok: true, list: list({ id: "p1", title: "Road Trip" }) });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root!.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={["/music/playlists"]}>
            <Routes>
              <Route path="/music" element={<MusicLayout />}>
                <Route path="playlists" element={<PlaylistsPage />} />
                <Route path="lists/:id" element={<ListPage />} />
              </Route>
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();
    await click(q('[data-testid="new-playlist"]'));
    await typeInto(dq<HTMLInputElement>("#playlist-title")!, "  Road Trip ");
    await act(async () => { dq<HTMLFormElement>('[data-testid="playlist-form"]')!.requestSubmit(); });
    await flush();
    expect(post).toHaveBeenCalledWith("/api/music/lists", { workspace_id: "ws_1", kind: "playlist", title: "Road Trip" });
    expect(dq('[data-testid="playlist-form"]')).toBeNull();
    expect(q('[data-music-page="list"]')!.textContent).toContain("Road Trip");
  });
});

describe("Music > album songs from Files", () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `f${i}`);
  const itemPosts = () => post.mock.calls.filter(([p]) => p === "/api/music/lists/al1/items").map(([, b]) => (b as { file_ids: string[] }).file_ids);
  beforeEach(() => { post.mockImplementation(async (_p: string, b: unknown) => ({ ok: true, added: (b as { file_ids: string[] }).file_ids.length })); });

  it("an album from 200 Files songs is one addItems and one refresh", async () => {
    const refresh = vi.fn();
    await finishAlbum({ ws: "ws_1", listId: "al1", folderId: null, picks: ids(200).map((fileId) => ({ fileId })), cover: null, refresh, t: ((k: string) => k) as never });
    expect(itemPosts()).toEqual([ids(200)]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(upload).not.toHaveBeenCalled();
  });

  it("more than 500 Files songs go in 500-id requests, in order, with one refresh", async () => {
    const onAdded = vi.fn();
    const r = await addAlbumSongs({ workspaceId: "ws_1", listId: "al1", folderId: "fold1", picks: ids(600).map((fileId) => ({ fileId })), onAdded });
    expect(r).toEqual({ failedUploads: 0, addFailed: false });
    expect(itemPosts().map((b) => b.length)).toEqual([500, 100]);
    expect(itemPosts().flat()).toEqual(ids(600));
    expect(onAdded).toHaveBeenCalledTimes(1);
  });

  it("Files songs before an upload go in one batch; the upload and the songs after it follow in order", async () => {
    upload.mockResolvedValue({ fileId: "up1" });
    const picks = [{ fileId: "a" }, { fileId: "b" }, { file: new File(["x"], "u.mp3") }, { fileId: "c" }];
    const onAdded = vi.fn();
    await addAlbumSongs({ workspaceId: "ws_1", listId: "al1", folderId: "fold1", picks, onAdded });
    expect(itemPosts()).toEqual([["a", "b"], ["up1", "c"]]);
    expect(onAdded).toHaveBeenCalledTimes(2);
  });
});

describe("Music > Share at the cap", () => {
  it("with 100 people the workspace switch is off limits instead of dropping someone", async () => {
    const people = Array.from({ length: 100 }, (_, i) => ({ principal_type: "user", principal_id: `p${i}`, role: "viewer" }));
    serveList(list(), ITEMS, (p) => {
      if (p.startsWith("/api/music/lists/l1/members")) return { ok: true, members: people };
      if (p.startsWith("/api/team")) return { ok: true, members: people.map((m) => ({ user_id: m.principal_id, name: m.principal_id, email: `${m.principal_id}@x.test` })) };
      return undefined;
    });
    put.mockResolvedValue({ ok: true, members: [] });
    await render(<ListPage />);
    await click(q('[data-action="share"]'));
    const sw = dq<HTMLButtonElement>('[data-testid="share-everyone-switch"]')!;
    expect(sw.disabled).toBe(true);
    expect(sw.getAttribute("aria-describedby")).toBe("music-share-full");
    expect(dq('[data-testid="share-full"]')).not.toBeNull();
    await click(sw);
    await click(dq('[data-testid="share-done"]'));
    const sent = (put.mock.calls[0][1] as { members: Array<{ principal_type: string }> }).members;
    expect(sent).toHaveLength(100);
    expect(sent.every((m) => m.principal_type === "user")).toBe(true);
  });
});

describe("Music > drag while reordering", () => {
  it("rows stop dragging while a reorder is in flight", async () => {
    serveList(list({ access: "editor", is_shared: true }));
    let finish!: () => void;
    put.mockImplementation(() => new Promise((r) => { finish = () => r({ ok: true }); }));
    await render(<ListPage />);
    expect(qa("[data-song-row][draggable=true]")).toHaveLength(3);
    await click(q('[data-row-actions="a"] [data-action="move-down"]'));
    expect(qa("[data-song-row][draggable=true]")).toHaveLength(0);
    await act(async () => { finish(); });
    await flush();
    expect(qa("[data-song-row][draggable=true]")).toHaveLength(3);
  });
});
