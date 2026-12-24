import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { lib, libraryResult, mount, unmount, $, $$, click, rightClick, lastView, loc, flush } from "../../test-utils/album-feed-harness";

const h = vi.hoisted(() => {
  class ApiError extends Error {
    status: number;
    data: Record<string, unknown>;
    constructor(status: number, data: Record<string, unknown>) { super(String(data.error ?? "err")); this.status = status; this.data = data; }
  }
  return { ApiError, api: { get: vi.fn(), post: vi.fn(), delete: vi.fn(), put: vi.fn(), patch: vi.fn() } };
});
const { api, ApiError } = h;

vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ active: { id: "ws_1" }, workspaces: [], setActive: () => {}, isLoading: false, isError: false, refetch: () => {} }),
}));
vi.mock("@/lib/use-permissions", () => ({
  usePermissions: () => ({ permissions: {}, roleId: "role_member", userId: "u", can: () => true }),
}));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: null }) }));
vi.mock("@/lib/use-library", async (orig) => ({
  ...(await orig<object>()),
  useLibrary: (v: unknown) => { lib.views.push(v); return libraryResult(); },
}));
vi.mock("@/lib/api-client", () => ({ api: h.api, apiBase: () => "https://api.test", ApiError: h.ApiError, NetworkError: class NetworkError extends Error {} }));
vi.mock("@/components/files/FileDetailPanel", () => ({ FileDetailPanel: () => null }));
vi.mock("@/components/safety/ReportDialog", () => ({ ReportDialog: () => null }));
vi.mock("@/components/files/LibraryGrid", () => ({
  // The single tiles the Trip, Story and Board bodies draw, wired the same way as the grid stand-in.
  PhotoTile: Tile,
  VideoCard: Tile,
  LibraryGrid: (p: {
    months: { files: { id: string; name: string }[] }[]; selectable?: boolean; selected: Set<string>;
    onOpen: (f: unknown) => void; onToggleSelect: (id: string) => void; onContextMenu: (e: unknown, f: unknown) => void;
  }) => (
    <div data-grid data-selectable={String(p.selectable ?? true)}>
      {p.months.flatMap((m) => m.files).map((f) => (
        <div key={f.id} data-tile={f.id} data-picked={p.selected.has(f.id) ? "1" : "0"} onContextMenu={(e) => p.onContextMenu(e, f)}>
          <button data-open={f.id} onClick={() => p.onOpen(f)} />
          {/* Like the real grid: no select gesture when the grid is not selectable. */}
          {p.selectable !== false && <button data-select={f.id} onClick={() => p.onToggleSelect(f.id)} />}
        </div>
      ))}
    </div>
  ),
}));
function Tile(p: {
  file: { id: string; name: string }; selected: boolean;
  handlers: { selectable: boolean; open: (f: unknown) => void; toggle: (id: string) => void; contextMenu: (e: unknown, f: unknown) => void };
}) {
  return (
    <div data-tile={p.file.id} data-picked={p.selected ? "1" : "0"} onContextMenu={(e) => p.handlers.contextMenu(e, p.file)}>
      <button data-open={p.file.id} onClick={() => p.handlers.open(p.file)} />
      {p.handlers.selectable && <button data-select={p.file.id} onClick={() => p.handlers.toggle(p.file.id)} />}
    </div>
  );
}
vi.mock("@/components/album/TripRouteMap", () => ({
  TripRouteMap: (p: { stops: { name: string }[] }) => <div data-route-map>{p.stops.map((s) => s.name).join(" > ")}</div>,
}));
vi.mock("@/components/files/FileViewer", () => ({
  FileViewer: (p: { file: { id: string }; files: { id: string }[]; onClose: () => void }) => (
    <div data-viewer={p.file.id} data-list={p.files.map((f) => f.id).join(",")}><button data-close onClick={p.onClose} /></div>
  ),
  downloadViaDialog: vi.fn(),
}));
vi.mock("@/components/files/ShareModal", () => ({ ShareModal: () => null }));
vi.mock("@/components/files/FilePreviewImage", () => ({ FilePreviewImage: () => null }));
vi.mock("@/lib/resource-budget", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/resource-budget")>()), useResourceBudget: () => ({ maxListPages: 5, virtualOverscanRows: 2 }) }));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: (o: { count: number }) => ({
    getTotalSize: () => o.count * 36,
    getVirtualItems: () => Array.from({ length: o.count }, (_, i) => ({ key: i, index: i, start: i * 36, size: 36 })),
  }),
}));

const { AlbumPage } = await import("./AlbumPage");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
const f = (id: string, lock = "none") => ({ id, name: `${id}.jpg`, lock_mode: lock });

const state = {
  access: "owner" as string,
  layout: "gallery" as string,
  title: "Summer",
  description: "Beach days" as string | null,
  members: [] as unknown[],
  detailFails: false,
};

function detail() {
  return {
    ok: true,
    album: { id: "al1", created_by: "u", title: state.title, description: state.description, cover_file_id: null, home_folder_id: "hf1", kind: "album", layout: state.layout, sort_mode: "taken_desc", created_at: 1, updated_at: 1 },
    access: state.access,
    members: state.members,
    home_folder: { id: "hf1", state: "ok", can_upload: true, reason: null },
  };
}

beforeEach(() => {
  lib.views.length = 0; lib.files = [f("a"), f("b"), f("c", "full_lock")]; lib.total = 3; lib.isLoading = false; lib.error = null;
  Object.assign(state, { access: "owner", layout: "gallery", title: "Summer", description: "Beach days", members: [], detailFails: false });
  api.get.mockImplementation(async (url: string) => {
    if (url.startsWith("/api/albums/al1?")) {
      if (state.detailFails) throw new ApiError(404, { error: "not_found" });
      return detail();
    }
    if (url.startsWith("/api/team")) return { ok: true, members: [{ user_id: "u2", name: "Ada Lovelace", email: "ada@example.com", avatar_url: null }] };
    if (url.startsWith("/api/folders/tree")) return { ok: true, folders: [{ id: "fo1", name: "Elsewhere", parent_id: null, file_count: 0 }] };
    return { ok: true, files: [] };
  });
  api.patch.mockImplementation(async (_url: string, body: { layout?: string; title?: string }) => {
    if (body.layout) state.layout = body.layout;
    if (body.title) state.title = body.title;
    return { ok: true };
  });
  api.post.mockResolvedValue({ ok: true, added: 1 });
  api.put.mockResolvedValue({ ok: true });
  api.delete.mockResolvedValue({ ok: true, removed: 1 });
});
afterEach(() => { unmount(); vi.clearAllMocks(); });

const open = () => mount(<AlbumPage />, "/album/:id", "/album/al1");
const MANAGE = ["share", "change-kind", "add-photos", "rename", "delete-album"];
const typeInto = async (el: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

describe("AlbumPage header", () => {
  it("shows the back link, title, kind badge, description and count; reads the album's items", async () => {
    await open();
    expect($("[data-album-back]")?.getAttribute("href")).toBe("/album");
    expect($("[data-album-back]")?.textContent).toContain("Albums");
    expect($("h1")?.textContent).toContain("Summer");
    expect($("[data-kind-badge]")?.getAttribute("data-kind-badge")).toBe("gallery");
    expect($("[data-album-description]")?.textContent).toBe("Beach days");
    expect($("[data-album-count]")?.textContent).toContain("3");
    expect(lastView()).toMatchObject({ workspaceId: "ws_1", kind: "media", albumId: "al1", sort: "taken_desc" });
    expect($("[data-album-body]")?.getAttribute("data-album-body")).toBe("gallery");
  });

  it("an owner gets Share, Change kind, Add photos, Rename and Delete", async () => {
    await open();
    for (const a of MANAGE) expect($(`[data-action="${a}"]`), a).not.toBeNull();
    expect($('[data-tag="private"]')?.textContent).toContain("Only you");
  });

  it("an editor gets everything but Delete", async () => {
    state.access = "editor";
    await open();
    for (const a of ["share", "change-kind", "add-photos", "rename"]) expect($(`[data-action="${a}"]`), a).not.toBeNull();
    expect($('[data-action="delete-album"]')).toBeNull();
  });

  it("a contributor may only add photos", async () => {
    state.access = "contributor";
    await open();
    expect($('[data-action="add-photos"]')).not.toBeNull();
    for (const a of ["share", "change-kind", "rename", "delete-album"]) expect($(`[data-action="${a}"]`), a).toBeNull();
    expect($("[data-grid]")?.getAttribute("data-selectable")).toBe("false");
  });

  it("a viewer gets none of the actions, cannot select, and the menu has no Remove from album", async () => {
    state.access = "viewer";
    await open();
    for (const a of MANAGE) expect($(`[data-action="${a}"]`), a).toBeNull();
    expect($("[data-grid]")?.getAttribute("data-selectable")).toBe("false");
    expect($("[data-select]")).toBeNull();
    await rightClick($('[data-tile="a"]'));
    expect($('[role="menu"]')).not.toBeNull();
    expect($('[data-menu="remove-from-album"]')).toBeNull();
  });

  it("an album that cannot be read says so", async () => {
    state.detailFails = true;
    await open();
    expect($("[data-album-not-found]")?.textContent).toContain("This album isn't available");
  });

  it("a failed read that is not a 404 shows the error state, and Try again asks again", async () => {
    state.detailFails = true;
    const real = api.get.getMockImplementation()!;
    api.get.mockImplementation(async (url: string) => {
      if (url.startsWith("/api/albums/al1?") && state.detailFails) throw new ApiError(500, { error: "boom" });
      return real(url);
    });
    await open();
    expect($("[data-album-not-found]")).toBeNull();
    expect($('[data-testid="album-error"]')).not.toBeNull();
    state.detailFails = false;
    await click($("[data-error-retry]"));
    expect($('[data-testid="album-error"]')).toBeNull();
    expect(document.body.textContent).toContain("Summer");
  });

  it("rename: Enter saves only the title", async () => {
    await open();
    await click($('[data-action="rename"]'));
    const input = $("[data-album-title-input]") as HTMLInputElement;
    expect(input.value).toBe("Summer");
    await typeInto(input, "Winter");
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
    expect(api.patch).toHaveBeenCalledWith("/api/albums/al1", { workspace_id: "ws_1", title: "Winter" });
    expect($("h1")?.textContent).toContain("Winter");
  });

  it("members are shown as avatars, and the private tag goes", async () => {
    state.members = [{ principal_type: "user", principal_id: "u2", role: "viewer" }];
    await open();
    expect($("[data-album-members]")?.textContent).toContain("AL");
    expect($('[data-tag="private"]')).toBeNull();
  });
});

describe("AlbumPage tiles", () => {
  it("opens the viewer with the album's list; a locked tile opens nothing", async () => {
    await open();
    await click($('[data-open="a"]'));
    expect($("[data-viewer]")?.getAttribute("data-viewer")).toBe("a");
    expect($("[data-viewer]")?.getAttribute("data-list")).toBe("a,b");
    await click($("[data-close]"));
    await click($('[data-open="c"]'));
    expect($("[data-viewer]")).toBeNull();
  });

  it("a viewer opens photos too, but never a locked one", async () => {
    state.access = "viewer";
    await open();
    await click($('[data-open="c"]'));
    expect($("[data-viewer]")).toBeNull();
    await click($('[data-open="b"]'));
    expect($("[data-viewer]")?.getAttribute("data-viewer")).toBe("b");
  });
});

describe("AlbumPage remove from album", () => {
  it("selection offers Remove from album, which removes the selection", async () => {
    await open();
    await click($('[data-select="a"]'));
    expect($("[data-album-selection-bar]")?.textContent).toContain("1 selected");
    await click($('[data-action="remove-from-album"]'));
    expect(api.delete).toHaveBeenCalledWith("/api/albums/al1/items", { workspace_id: "ws_1", file_ids: ["a"] });
    expect($("[data-album-selection-bar]")).toBeNull();
  });

  it("the right-click menu removes the clicked photo", async () => {
    await open();
    await rightClick($('[data-tile="b"]'));
    await click($('[data-menu="remove-from-album"]'));
    expect(api.delete).toHaveBeenCalledWith("/api/albums/al1/items", { workspace_id: "ws_1", file_ids: ["b"] });
  });

  it("photos in the album's folder go through the move-or-delete dialog; Delete trashes them after Are you sure", async () => {
    api.delete.mockImplementation(async (url: string, body?: { file_ids: string[] }) => {
      if (url === "/api/albums/al1/items" && body?.file_ids.includes("b")) throw new ApiError(409, { error: "in_home_folder", file_ids: ["b"] });
      return { ok: true, removed: 1 };
    });
    await open();
    await click($('[data-select="a"]'));
    await click($('[data-select="b"]'));
    await click($('[data-action="remove-from-album"]'));
    expect(api.delete).toHaveBeenCalledWith("/api/albums/al1/items", { workspace_id: "ws_1", file_ids: ["a"] });
    const dialog = $("[data-remove-from-album-dialog]");
    expect(dialog?.getAttribute("data-step")).toBe("choose");
    expect(dialog?.textContent).toContain("Stored in this album");
    expect(api.post).not.toHaveBeenCalledWith("/api/files/batch-delete", expect.anything());
    await click($('[data-remove-from-album-dialog] [data-action="delete"]'));
    expect($("[data-remove-from-album-dialog]")?.getAttribute("data-step")).toBe("confirm-delete");
    expect($("[data-remove-from-album-dialog]")?.textContent).toContain("Are you sure?");
    await click($('[data-action="confirm-delete"]'));
    expect(api.post).toHaveBeenCalledWith("/api/files/batch-delete", { workspace_id: "ws_1", file_ids: ["b"] });
    expect($("[data-remove-from-album-dialog]")).toBeNull();
  });

  it("Move out of this album picks a folder (not the album's own) and moves the photos", async () => {
    api.delete.mockImplementation(async (url: string, body?: { file_ids: string[] }) => {
      if (url === "/api/albums/al1/items" && body?.file_ids.includes("b")) throw new ApiError(409, { error: "in_home_folder", file_ids: ["b"] });
      return { ok: true, removed: 1 };
    });
    await open();
    await click($('[data-select="b"]'));
    await click($('[data-action="remove-from-album"]'));
    await click($('[data-remove-from-album-dialog] [data-action="move-out"]'));
    const picker = $$('[role="dialog"]').find((d) => d.textContent?.includes("Elsewhere"));
    expect(picker).toBeTruthy();
    const row = [...picker!.querySelectorAll("button")].find((b) => b.textContent?.includes("Elsewhere"));
    await click(row!);
    const confirm = [...picker!.querySelectorAll("button")].find((b) => b.textContent?.includes("Move out of this album"));
    await click(confirm!);
    expect(api.put).toHaveBeenCalledWith("/api/files/b/move", { folder_id: "fo1" });
  });
});

describe("AlbumPage delete album", () => {
  it("asks Are you sure with Keep the folder on by default, then deletes and goes to Albums", async () => {
    await open();
    await click($('[data-action="delete-album"]'));
    const dialog = $("[data-delete-album-dialog]");
    expect(dialog?.textContent).toContain("Are you sure?");
    expect(($("[data-keep-folder]") as HTMLInputElement).checked).toBe(true);
    await click($('[data-action="confirm-delete-album"]'));
    expect(api.delete).toHaveBeenCalledWith("/api/albums/al1?workspace_id=ws_1&keep_folder=1");
    expect(loc).toBe("/album");
  });

  it("unticking Keep the folder deletes the folder too", async () => {
    await open();
    await click($('[data-action="delete-album"]'));
    await click($("[data-keep-folder]"));
    await click($('[data-action="confirm-delete-album"]'));
    expect(api.delete).toHaveBeenCalledWith("/api/albums/al1?workspace_id=ws_1&keep_folder=0");
  });
});

describe("AlbumPage Change kind", () => {
  it("PATCHes only the layout, and the page switches body", async () => {
    await open();
    await click($('[data-action="change-kind"]'));
    const dialog = $("[data-change-kind-dialog]");
    expect(dialog).not.toBeNull();
    expect($('[data-change-kind-dialog] [data-kind="gallery"]')?.getAttribute("aria-checked")).toBe("true");
    await click($('[data-change-kind-dialog] [data-kind="trip"]'));
    await click($('[data-action="save-kind"]'));
    expect(api.patch).toHaveBeenCalledTimes(1);
    expect(api.patch).toHaveBeenCalledWith("/api/albums/al1", { workspace_id: "ws_1", layout: "trip" });
    expect($("[data-change-kind-dialog]")).toBeNull();
    expect($("[data-album-body]")?.getAttribute("data-album-body")).toBe("trip");
    expect($("[data-kind-badge]")?.getAttribute("data-kind-badge")).toBe("trip");
  });

  it("saving the same kind sends nothing", async () => {
    await open();
    await click($('[data-action="change-kind"]'));
    await click($('[data-action="save-kind"]'));
    expect(api.patch).not.toHaveBeenCalled();
    expect($("[data-change-kind-dialog]")).toBeNull();
  });

  it("a Board album reads upload order and says newest first", async () => {
    state.layout = "board";
    await open();
    expect(lastView()).toMatchObject({ albumId: "al1", sort: "uploaded_desc" });
    expect($("[data-album-count]")?.textContent).toContain("newest first");
  });
});

describe("AlbumPage Share and Add photos", () => {
  it("Share: everyone in the workspace, saved as the whole member list", async () => {
    await open();
    await click($('[data-action="share"]'));
    expect($("[data-album-members-dialog]")?.textContent).toContain("Ada Lovelace");
    await click($("[data-album-everyone-switch]"));
    await click($("[data-album-members-save]"));
    expect(api.put).toHaveBeenCalledWith("/api/albums/al1/members", {
      workspace_id: "ws_1",
      members: [{ principal_type: "workspace", principal_id: "ws_1", role: "viewer" }],
      base: [],
    });
  });

  it("Add photos: picks from Photos (archived left out) and adds them as pointers", async () => {
    await open();
    await click($('[data-action="add-photos"]'));
    expect($("[data-add-photos-dialog]")).not.toBeNull();
    expect(lastView()).toMatchObject({ kind: "media", archived: "exclude" });
    expect(lastView()?.albumId).toBeUndefined();
    await click($('[data-add-photos-dialog] [data-open="a"]'));
    expect($('[data-add-photos-dialog] [data-tile="a"]')?.getAttribute("data-picked")).toBe("1");
    await click($('[data-action="add-selected"]'));
    expect(api.post).toHaveBeenCalledWith("/api/albums/al1/items", { workspace_id: "ws_1", file_ids: ["a"] });
    expect($("[data-add-photos-dialog]")).toBeNull();
  });
});

describe("AlbumPage Trip, Story and Board", () => {
  const dated = (id: string, iso: string, lock = "none") => ({ ...f(id, lock), mime_type: "image/jpeg", taken_at: Math.floor(Date.parse(iso) / 1000), current_version: 1 });
  const captionsUrl = (url: string) => url.startsWith("/api/albums/al1/captions?");
  const placesUrl = (url: string) => url.startsWith("/api/albums/al1/places?");
  const withRoutes = (extra: (url: string) => unknown) => {
    const base = api.get.getMockImplementation()!;
    api.get.mockImplementation(async (url: string) => (await extra(url)) ?? base(url));
  };

  it.each(["trip", "story", "board"])("a %s album keeps Share, Change kind, Add photos and Delete in the header", async (kind) => {
    state.layout = kind;
    lib.files = [dated("a", "2026-04-19T10:00:00Z")];
    await open();
    expect($("[data-album-body]")?.getAttribute("data-album-body")).toBe(kind);
    for (const a of MANAGE) expect($(`[data-action="${a}"]`), a).not.toBeNull();
    await click($('[data-action="change-kind"]'));
    expect($("[data-change-kind-dialog]")).not.toBeNull();
  });

  it("Trip: route map and place sections from the album's places; the viewer walks places then No location", async () => {
    state.layout = "trip";
    withRoutes((url) => placesUrl(url) ? {
      ok: true,
      sections: [{ key: "kas", name: "Kaş", country_code: "TR", country: "Turkey", latitude: 36.2, longitude: 29.6, from_day: "2025-07-12", to_day: "2025-07-12", count: 1, items: [dated("p1", "2025-07-12T10:00:00Z")] }],
      no_location: [dated("n1", "2025-06-01T10:00:00Z")],
    } : undefined);
    await open();
    expect($("[data-route-map]")?.textContent).toBe("Kaş");
    // The whole album's span (n1 is in June, no location), not just the place's days.
    expect($("[data-album-count]")?.textContent?.replace(/\s/g, " ")).toMatch(/^Jun 2025 – Jul 2025 · \d+ photos? · 1 place$/);
    expect($('[data-trip-section="no-location"] [data-tile="n1"]')).not.toBeNull();
    await click($('[data-open="p1"]'));
    expect($("[data-viewer]")?.getAttribute("data-list")).toBe("p1,n1");
  });

  it("Trip: with no located photo the header shows no places part", async () => {
    state.layout = "trip";
    withRoutes((url) => placesUrl(url) ? { ok: true, sections: [], no_location: [dated("n1", "2025-06-01T10:00:00Z")] } : undefined);
    await open();
    expect($("[data-album-count]")?.textContent).not.toMatch(/place/);
    expect($("[data-album-count]")?.textContent).toMatch(/^Jun 2025 · /);
  });

  it("Trip: the unnamed place is not counted as a place", async () => {
    state.layout = "trip";
    withRoutes((url) => placesUrl(url) ? {
      ok: true,
      sections: [
        { key: "kas", name: "Kaş", country_code: "TR", country: "Turkey", latitude: 36.2, longitude: 29.6, from_day: "2025-07-12", to_day: "2025-07-12", count: 1, items: [dated("p1", "2025-07-12T10:00:00Z")] },
        { key: "unknown", name: "Unnamed place", country_code: "", country: "", latitude: 1, longitude: 1, from_day: "2025-07-13", to_day: "2025-07-13", count: 1, items: [dated("p2", "2025-07-13T10:00:00Z")] },
      ],
      no_location: [],
    } : undefined);
    await open();
    expect($("[data-album-count]")?.textContent).toMatch(/ · 1 place$/);
  });

  it("Story: an owner may add a caption; a viewer reads captions but cannot add one", async () => {
    state.layout = "story";
    lib.files = [dated("a", "2026-04-19T10:00:00Z"), dated("b", "2026-04-20T10:00:00Z")];
    withRoutes((url) => captionsUrl(url) ? { ok: true, captions: [{ day: "2026-04-19", caption: "Six candles and a lot of noise." }] } : undefined);
    await open();
    expect($('[data-story-day="2026-04-20"]')?.textContent).toContain("Add a caption");
    unmount();
    state.access = "viewer";
    await open();
    expect($('[data-story-day="2026-04-19"]')?.textContent).toContain("Six candles and a lot of noise.");
    expect(document.body.textContent).not.toContain("Add a caption");
    expect($("[data-select]")).toBeNull();
  });

  it("Board: select and right-click Remove from album work on its tiles", async () => {
    state.layout = "board";
    lib.files = [dated("a", "2026-04-19T10:00:00Z"), dated("b", "2026-04-20T10:00:00Z")];
    await open();
    expect($("[data-board-grid]")).not.toBeNull();
    await click($('[data-select="a"]'));
    expect($('[data-tile="a"]')?.getAttribute("data-picked")).toBe("1");
    await rightClick($('[data-tile="b"]'));
    await click($('[data-menu="remove-from-album"]'));
    expect(api.delete).toHaveBeenCalled();
  });
});
