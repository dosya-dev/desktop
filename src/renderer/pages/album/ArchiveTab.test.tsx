import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { lib, api, perms, libraryResult, mount, unmount, $, $$, click, rightClick, lastView } from "../../test-utils/album-feed-harness";

vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ active: { id: "ws_1" }, workspaces: [], setActive: () => {}, isLoading: false, isError: false, refetch: () => {} }),
}));
vi.mock("@/lib/use-permissions", () => ({ usePermissions: () => ({ permissions: {}, roleId: "role_member", userId: "u", can: () => true }) }));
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
  LibraryGrid: (p: { months: { files: { id: string }[] }[]; onOpen: (f: unknown) => void; onToggleSelect: (id: string) => void; onContextMenu: (e: unknown, f: unknown) => void }) => (
    <div>
      {p.months.flatMap((m) => m.files).map((f) => (
        <div key={f.id} data-tile={f.id} onContextMenu={(e) => p.onContextMenu(e, f)}>
          <button data-open={f.id} onClick={() => p.onOpen(f)} />
          <button data-select={f.id} onClick={() => p.onToggleSelect(f.id)} />
        </div>
      ))}
    </div>
  ),
}));
vi.mock("@/components/files/FileViewer", () => ({
  FileViewer: (p: { file: { id: string }; files: { id: string }[] }) => <div data-viewer={p.file.id} data-list={p.files.map((f) => f.id).join(",")} />,
  downloadViaDialog: vi.fn(),
}));
vi.mock("@/components/files/ShareModal", () => ({ ShareModal: () => null }));
vi.mock("@/components/files/FilePreviewImage", () => ({ FilePreviewImage: () => null }));
vi.mock("@/lib/resource-budget", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/resource-budget")>()), useResourceBudget: () => ({ maxListPages: 5 }) }));

const { ArchiveTab } = await import("./ArchiveTab");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
beforeEach(() => {
  lib.views.length = 0; lib.files = [{ id: "a", name: "a.jpg", lock_mode: "none" }, { id: "b", name: "b.jpg", lock_mode: "none" }];
  lib.total = 2; lib.isLoading = false; lib.error = null; perms.create = true;
  api.get.mockResolvedValue({ ok: true, files: [] });
  api.unarchivePhotos.mockResolvedValue(1);
  api.listAlbums.mockResolvedValue([]);
});
afterEach(() => { unmount(); vi.clearAllMocks(); });
const open = () => mount(<ArchiveTab />, "/album/archive", "/album/archive");

describe("ArchiveTab", () => {
  it("lists archived photos only, with Photos and Videos chips and the explainer", async () => {
    await open();
    expect(lastView()).toMatchObject({ workspaceId: "ws_1", kind: "photos", archived: "only" });
    expect($$("[data-archive-chip]").map((c) => c.textContent)).toEqual(["Photos", "Videos"]);
    expect($("[data-archive-explainer]")?.textContent).toContain("timeline");
    await click($('[data-archive-chip="videos"]'));
    expect(lastView()).toMatchObject({ kind: "videos", archived: "only" });
  });

  it("selecting offers Unarchive (not Archive) and calls the API", async () => {
    await open();
    await click($('[data-select="a"]'));
    expect($('[data-action="archive"]')).toBeNull();
    expect($('[data-action="add-to-album"]')).not.toBeNull();
    await click($('[data-action="unarchive"]'));
    expect(api.unarchivePhotos).toHaveBeenCalledWith("ws_1", ["a"]);
    expect($('[data-tile="a"]')).toBeNull();
  });

  it("the menu says Unarchive; opening a tile opens the viewer with the visible list", async () => {
    await open();
    await rightClick($('[data-tile="b"]'));
    expect($('[data-menu="archive"]')).toBeNull();
    await click($('[data-menu="unarchive"]'));
    expect(api.unarchivePhotos).toHaveBeenCalledWith("ws_1", ["b"]);
    await click($('[data-open="a"]'));
    expect($("[data-viewer]")?.getAttribute("data-list")).toBe("a");
  });

  it("nothing archived shows the empty copy", async () => {
    lib.files = []; lib.total = 0;
    await open();
    expect($("[data-album-empty]")?.textContent).toContain("Nothing archived yet");
  });
});
