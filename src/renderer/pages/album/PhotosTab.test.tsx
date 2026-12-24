import { act } from "react";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { lib, api, perms, libraryResult, mount, unmount, $, $$, click, rightClick, lastView, loc, flush } from "../../test-utils/album-feed-harness";

const ws = vi.hoisted(() => ({ active: { id: "ws_1" } as Record<string, unknown> }));
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ active: ws.active, workspaces: [], setActive: () => {}, isLoading: false, isError: false, refetch: () => {} }),
}));
vi.mock("@/lib/personas-device/engine-host", () => ({
  personasEngine: () => ({ status: async () => ({ state: "off" }) }),
  personasPhotoRows: async () => new Map(),
}));
vi.mock("@/lib/use-permissions", () => ({
  usePermissions: () => ({ permissions: {}, roleId: "role_member", userId: "u", can: (p: string) => (p === "create_folders" ? perms.create : p === "create_share_links" ? perms.share : true) }),
}));
vi.mock("@/lib/use-library", async (orig) => ({
  ...(await orig<object>()),
  useLibrary: (v: unknown) => { lib.views.push(v); return libraryResult(); },
}));
vi.mock("@/lib/api-client", () => ({ api: { get: api.get, post: api.post, delete: api.delete, put: api.put }, apiBase: () => "https://api.test", ApiError: class ApiError extends Error {} }));
vi.mock("@/components/files/FileDetailPanel", () => ({ FileDetailPanel: () => null }));
vi.mock("@/components/safety/ReportDialog", () => ({ ReportDialog: () => null }));
vi.mock("@/lib/album-api", async (orig) => ({
  ...(await orig<object>()),
  archivePhotos: api.archivePhotos, unarchivePhotos: api.unarchivePhotos, addAlbumItems: api.addAlbumItems, listAlbums: api.listAlbums, createAlbum: api.createAlbum,
}));
vi.mock("@/components/files/LibraryGrid", () => ({
  // The search results' tiles (PhotoSearch draws them one by one).
  PhotoTile: (p: { file: { id: string } }) => <div data-search-photo={p.file.id} />,
  VideoCard: (p: { file: { id: string } }) => <div data-search-photo={p.file.id} />,
  LibraryGrid: (p: { months: { files: { id: string; name: string }[] }[]; onOpen: (f: unknown) => void; onToggleSelect: (id: string) => void; onContextMenu: (e: unknown, f: unknown) => void; favourites: Set<string> }) => (
    <div data-grid>
      {p.months.flatMap((m) => m.files).map((f) => (
        <div key={f.id} data-tile={f.id} data-fav={p.favourites.has(f.id) ? "1" : "0"} onContextMenu={(e) => p.onContextMenu(e, f)}>
          <button data-open={f.id} onClick={() => p.onOpen(f)} />
          <button data-select={f.id} onClick={() => p.onToggleSelect(f.id)} />
        </div>
      ))}
    </div>
  ),
}));
vi.mock("@/components/files/FileViewer", () => ({
  FileViewer: (p: { file: { id: string }; files: { id: string }[]; onClose: () => void }) => (
    <div data-viewer={p.file.id} data-list={p.files.map((f) => f.id).join(",")}><button data-close onClick={p.onClose} /></div>
  ),
  downloadViaDialog: vi.fn(),
}));
vi.mock("@/components/files/ShareModal", () => ({ ShareModal: () => null }));
vi.mock("@/components/files/FilePreviewImage", () => ({ FilePreviewImage: () => null }));
vi.mock("@/lib/resource-budget", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/resource-budget")>()), useResourceBudget: () => ({ maxListPages: 5 }) }));

const { PhotosTab } = await import("./PhotosTab");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
const f = (id: string, lock = "none") => ({ id, name: `${id}.jpg`, lock_mode: lock });

beforeEach(() => {
  ws.active = { id: "ws_1" };
  lib.views.length = 0; lib.files = [f("a"), f("b"), f("c", "full_lock")]; lib.total = 3; lib.isLoading = false; lib.error = null;
  perms.create = true; perms.share = true;
  api.get.mockResolvedValue({ ok: true, files: [{ file_id: "b" }] });
  api.post.mockResolvedValue({ ok: true });
  api.delete.mockResolvedValue({ ok: true });
  api.archivePhotos.mockResolvedValue(2);
  api.addAlbumItems.mockResolvedValue(2);
  api.listAlbums.mockResolvedValue([
    { id: "al1", title: "Family", access: "owner", cover: null, count: 4, layout: "gallery" },
    { id: "al2", title: "Theirs", access: "viewer", cover: null, count: 1, layout: "gallery" },
  ]);
});
afterEach(() => { unmount(); vi.clearAllMocks(); });
const open = (at = "/album/photos") => mount(<PhotosTab />, "/album/photos", at);

describe("PhotosTab", () => {
  it("lists media, archived excluded, with the five chips", async () => {
    await open();
    expect(lastView()).toMatchObject({ workspaceId: "ws_1", kind: "media", archived: "exclude" });
    expect(lastView()?.filter).toBeUndefined();
    expect($$("[data-photo-chip]").map((c) => c.textContent)).toEqual(["All", "Favourites", "Videos", "Live", "Screenshots"]);
    expect($$("[data-tile]")).toHaveLength(3);
    expect($("[data-photos-total]")?.textContent).toContain("3");
  });

  it("chips map to web's chipView", async () => {
    await open();
    await click($('[data-photo-chip="favourites"]'));
    expect(lastView()).toMatchObject({ kind: "media", filter: "favourites", archived: "exclude" });
    await click($('[data-photo-chip="videos"]'));
    expect(lastView()).toMatchObject({ kind: "videos", archived: "exclude" });
    expect(lastView()?.filter).toBeUndefined();
    await click($('[data-photo-chip="live"]'));
    expect(lastView()).toMatchObject({ kind: "photos", filter: "live" });
    await click($('[data-photo-chip="screenshots"]'));
    expect(lastView()).toMatchObject({ kind: "photos", filter: "screenshots" });
    await click($('[data-photo-chip="all"]'));
    expect(lastView()).toMatchObject({ kind: "media" });
    expect(lastView()?.filter).toBeUndefined();
  });

  it("?filter= picks the starting chip; unknown reads as All", async () => {
    await open("/album/photos?filter=live");
    expect(lastView()).toMatchObject({ kind: "photos", filter: "live" });
    expect($('[data-photo-chip="live"]')?.getAttribute("aria-pressed")).toBe("true");
    unmount();
    lib.views.length = 0;
    await open("/album/photos?filter=nonsense");
    expect(lastView()).toMatchObject({ kind: "media" });
    expect($('[data-photo-chip="all"]')?.getAttribute("aria-pressed")).toBe("true");
  });

  it("opening a tile opens the viewer with the visible list; a fully locked one opens nothing", async () => {
    await open();
    await click($('[data-open="a"]'));
    expect($("[data-viewer]")?.getAttribute("data-viewer")).toBe("a");
    expect($("[data-viewer]")?.getAttribute("data-list")).toBe("a,b");
    await click($("[data-close]"));
    expect($("[data-viewer]")).toBeNull();
    await click($('[data-open="c"]'));
    expect($("[data-viewer]")).toBeNull();
  });

  it("selecting offers Add to album and Archive; Archive calls the API for the selection", async () => {
    await open();
    expect($("[data-album-selection-bar]")).toBeNull();
    await click($('[data-select="a"]'));
    await click($('[data-select="b"]'));
    expect($("[data-album-selection-bar]")?.textContent).toContain("2 selected");
    expect($('[data-action="add-to-album"]')).not.toBeNull();
    expect($('[data-action="unarchive"]')).toBeNull();
    await click($('[data-action="archive"]'));
    expect(api.archivePhotos).toHaveBeenCalledWith("ws_1", ["a", "b"]);
    expect($('[data-tile="a"]')).toBeNull();
    expect($("[data-album-selection-bar]")).toBeNull();
  });

  it("Add to album lists only albums the member may add to and adds the selection", async () => {
    await open();
    await click($('[data-select="a"]'));
    await click($('[data-action="add-to-album"]'));
    expect($$("[data-add-target]").map((x) => x.getAttribute("data-add-target"))).toEqual(["al1"]);
    await click($('[data-add-target="al1"]'));
    expect(api.addAlbumItems).toHaveBeenCalledWith("ws_1", "al1", ["a"]);
    expect($('[role="dialog"]')).toBeNull();
    expect($("[data-album-selection-bar]")).toBeNull();
  });

  it("a failed write keeps the tiles and the selection", async () => {
    api.archivePhotos.mockRejectedValue(new Error("x"));
    await open();
    await click($('[data-select="a"]'));
    await click($('[data-action="archive"]'));
    expect($('[data-tile="a"]')).not.toBeNull();
    expect($("[data-album-selection-bar]")).not.toBeNull();
  });

  it("the right-click menu is the Files menu plus Add to album and Archive", async () => {
    await open();
    await rightClick($('[data-tile="a"]'));
    expect($$('[role="menuitem"]').map((x) => x.getAttribute("data-menu"))).toEqual([
      "open", "download", "share", "comments", "favourite", "info", "add-to-album", "archive",
      "rename", "copy", "move", "system-app", "new-version", "versions", "delete", "report",
    ]);
    await click($('[data-menu="archive"]'));
    expect(api.archivePhotos).toHaveBeenCalledWith("ws_1", ["a"]);
    await click($('[data-select="b"]'));
    await rightClick($('[data-tile="b"]'));
    await click($('[data-menu="archive"]'));
    expect(api.archivePhotos).toHaveBeenLastCalledWith("ws_1", ["b"]);
  });

  it("Delete from the menu confirms, then removes the file and drops the tile", async () => {
    api.delete.mockResolvedValue({ ok: true });
    await open();
    await rightClick($('[data-tile="a"]'));
    await click($('[data-menu="delete"]'));
    expect(api.delete).not.toHaveBeenCalled();
    const sentence = $("[data-delete-sentence]")!.textContent;
    expect(sentence).toBe("Are you sure you want to delete a.jpg?");
    expect(sentence).not.toContain("{name}");
    await click($("[data-confirm-delete]"));
    expect(api.delete).toHaveBeenCalledWith("/api/files/a?trash_only=1");
    expect($('[data-tile="a"]')).toBeNull();
  });

  it("Rename from the menu puts the new name", async () => {
    api.put.mockResolvedValue({ ok: true });
    await open();
    await rightClick($('[data-tile="a"]'));
    await click($('[data-menu="rename"]'));
    const input = $('[role="dialog"] input') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "new.jpg");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click($("[data-confirm-rename]"));
    expect(api.put).toHaveBeenCalledWith("/api/files/a/rename", { name: "new.jpg" });
  });

  it("favouriting through the menu posts and marks the tile; existing favourites load", async () => {
    await open();
    expect($('[data-tile="b"]')?.getAttribute("data-fav")).toBe("1");
    await rightClick($('[data-tile="a"]'));
    await click($('[data-menu="favourite"]'));
    expect(api.post).toHaveBeenCalledWith("/api/favourites", { file_id: "a", workspace_id: "ws_1" });
    expect($('[data-tile="a"]')?.getAttribute("data-fav")).toBe("1");
  });

  it("a file action refreshes the albums root of the workspace", async () => {
    const spy = vi.spyOn(QueryClient.prototype, "invalidateQueries");
    api.delete.mockResolvedValue({ ok: true });
    await open();
    await rightClick($('[data-tile="a"]'));
    await click($('[data-menu="delete"]'));
    await click($("[data-confirm-delete]"));
    expect(spy.mock.calls.some(([f]) => JSON.stringify((f as { queryKey: unknown }).queryKey) === JSON.stringify(["albums", "ws_1"]))).toBe(true);
    spy.mockRestore();
  });

  it("Get info does not claim the photo lives in Home", async () => {
    lib.files = [{ ...f("a"), size_bytes: 1234, created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z", mime_type: "image/jpeg" } as never];
    await open();
    await rightClick($('[data-tile="a"]'));
    await click($('[data-menu="info"]'));
    const dlg = $('[role="dialog"]');
    expect(dlg).not.toBeNull();
    expect(dlg!.textContent).not.toContain("Home");
  });

  it("right-click Add to album skips a fully locked file", async () => {
    await open();
    await rightClick($('[data-tile="c"]'));
    await click($('[data-menu="add-to-album"]'));
    expect(api.listAlbums).not.toHaveBeenCalled();
  });

  it("favouriting on the favourites feed refetches the library", async () => {
    const spy = vi.spyOn(QueryClient.prototype, "invalidateQueries");
    await open("/album/photos?filter=favourites");
    spy.mockClear();
    await rightClick($('[data-tile="a"]'));
    await click($('[data-menu="favourite"]'));
    expect(spy.mock.calls.some(([f]) => (f as { queryKey: unknown[] }).queryKey?.[0] === "library")).toBe(true);
    spy.mockRestore();
  });

  it("empty shows the copy, error shows Try again", async () => {
    lib.files = []; lib.total = 0;
    await open();
    expect($("[data-album-empty]")).not.toBeNull();
    unmount();
    lib.error = "boom";
    await open();
    expect($("[data-album-feed-error]")).not.toBeNull();
    expect(loc).toBe("/album/photos");
  });

  describe("search", () => {
    it("has no search field unless Album search is on for the workspace", async () => {
      ws.active = { id: "ws_1", album_enabled: 1, album_search_enabled: 0 };
      await open();
      expect($("[data-album-search-input]")).toBeNull();
      expect($$("[data-photo-chip]")).toHaveLength(5);
    });

    it("shows the field above the chips when it is on; a search replaces the feed and clearing brings it back", async () => {
      ws.active = { id: "ws_1", album_enabled: 1, album_search_enabled: 1 };
      api.get.mockImplementation(async (path: string) => (String(path).startsWith("/api/albums/search?")
        ? { ok: true, places: [], albums: [], items: [{ id: "s1", name: "s1.jpg", lock_mode: "none", taken_at: 1, archived: false }], next_cursor: null, content: { available: true, reason: null, can_enable: false, indexing_pending: 0 } }
        : { ok: true, files: [] }));
      await open();
      const input = $("[data-album-search-input]") as HTMLInputElement;
      expect(input).not.toBeNull();
      expect($$("[data-photo-chip]")).toHaveLength(5);
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "beach");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
      await flush();
      expect($("[data-photo-chip]")).toBeNull();
      expect($('[data-search-tile="s1"]')).not.toBeNull();
      expect(loc).toBe("/album/photos?q=beach");
      await click($("[data-album-search-clear]"));
      expect($$("[data-photo-chip]")).toHaveLength(5);
      expect($$("[data-tile]")).toHaveLength(3);
    });
  });
  describe("memories", () => {
    const CARD = { key: "otd:2023-12-09", kind: "on_this_day", title_parts: { years_ago: 3, window: "day" }, from: 1, to: 2, count: 3, cover_file_id: "c1", years_ago: 3 };
    const answer = (cards: unknown[], memories_off = false) => {
      api.get.mockImplementation(async (path: string) => (String(path).startsWith("/api/albums/memories?")
        ? { ok: true, memories_off, cards }
        : { ok: true, files: [] }));
    };
    const memoryCalls = () => api.get.mock.calls.map((c) => String(c[0])).filter((p) => p.startsWith("/api/albums/memories"));

    it("shows neither the strip nor the settings button while album_memories_enabled is 0, and asks for no memories", async () => {
      ws.active = { id: "ws_1", album_enabled: 1, album_memories_enabled: 0 };
      answer([CARD]);
      await open();
      expect($('[data-testid="memories-strip"]')).toBeNull();
      expect($('[data-testid="memories-settings-link"]')).toBeNull();
      expect(memoryCalls()).toEqual([]);
    });

    it("shows the strip above the chips when there is a card, plus the settings button", async () => {
      ws.active = { id: "ws_1", album_enabled: 1, album_memories_enabled: 1 };
      answer([CARD]);
      await open();
      const strip = $('[data-testid="memories-strip"]');
      expect(strip).not.toBeNull();
      expect(strip!.compareDocumentPosition($('[data-photo-chip="all"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      const link = $('[data-testid="memories-settings-link"]')!;
      expect(link.getAttribute("href")).toBe("/album/photos/memories");
      expect(link.getAttribute("aria-label")).toBe("Memories settings");
      const p = new URLSearchParams(memoryCalls()[0].split("?")[1]);
      expect(p.get("workspace_id")).toBe("ws_1");
      expect(p.has("tz_offset")).toBe(true);
      expect(p.get("date")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it("hides the strip with no cards or with Memories turned off, but keeps the settings button", async () => {
      ws.active = { id: "ws_1", album_enabled: 1, album_memories_enabled: 1 };
      answer([]);
      await open();
      expect($('[data-testid="memories-strip"]')).toBeNull();
      expect($('[data-testid="memories-settings-link"]')).not.toBeNull();
      unmount();
      answer([], true);
      await open();
      expect($('[data-testid="memories-strip"]')).toBeNull();
      expect($('[data-testid="memories-settings-link"]')).not.toBeNull();
    });
  });
});
