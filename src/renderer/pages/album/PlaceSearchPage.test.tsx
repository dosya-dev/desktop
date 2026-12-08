import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn(), put: vi.fn() }));
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<object>()),
  api: { get: (p: string, s?: AbortSignal) => api.get(p, s), post: api.post, delete: api.delete, put: api.put },
  apiBase: () => "https://api.test",
}));
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ active: { id: "ws_1" }, workspaces: [], setActive: () => {}, isLoading: false, isError: false, refetch: () => {} }),
}));
vi.mock("@/lib/use-permissions", () => ({
  usePermissions: () => ({ permissions: {}, roleId: "role_member", userId: "u", can: () => true }),
}));
vi.mock("@/lib/use-favourites", () => ({ useFavourites: () => ({ ids: new Set<string>(), toggle: vi.fn(async () => {}) }) }));
vi.mock("@/components/files/FileDetailPanel", () => ({ FileDetailPanel: () => null }));
vi.mock("@/components/safety/ReportDialog", () => ({ ReportDialog: () => null }));
vi.mock("@/components/files/ShareModal", () => ({ ShareModal: () => null }));
vi.mock("@/components/files/FilePreviewImage", () => ({ FilePreviewImage: () => null }));
vi.mock("@/components/files/FileViewer", () => ({
  FileViewer: (p: { file: { id: string }; files: { id: string }[] }) => <div data-viewer={p.file.id} data-list={p.files.map((f) => f.id).join(",")} />,
  downloadViaDialog: vi.fn(),
}));

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const { PlaceSearchPage, monthGroupsOf } = await import("./PlaceSearchPage");
const { ApiError } = await import("@/lib/api-client");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

const JUL = Date.UTC(2025, 6, 12) / 1000;
const JUN = Date.UTC(2025, 5, 3) / 1000;
const item = (id: string, extra: Record<string, unknown> = {}) => ({
  id, name: `${id}.jpg`, size_bytes: 1, mime_type: "image/jpeg", extension: "jpg", created_at: 1, updated_at: 1,
  current_version: 1, lock_mode: "none", share_count: 0, comment_count: 0, folder_id: "d1", taken_at: JUL, taken_is_wall_clock: 1, archived: false, ...extra,
});
const PLACE = { key: "123", name: "Kaş", country_code: "TR", country: "Türkiye" };
const page = (p: Record<string, unknown> = {}) => ({ ok: true, place: PLACE, items: [], next_cursor: null, truncated: false, ...p });
const placeCalls = () => api.get.mock.calls.filter((c) => String(c[0]).startsWith("/api/albums/search/place?"));

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let loc = "";
function Where() { const l = useLocation(); loc = l.pathname + l.search; return null; }
const flush = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
async function mount(at: string | { pathname: string; state: unknown } = "/album/search/place/123") {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={[at]}>
          <Where />
          <Routes>
            <Route path="/album/search/place/:key" element={<PlaceSearchPage />} />
            <Route path="*" element={<div data-elsewhere />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
}
const $ = (s: string) => document.querySelector(s) as HTMLElement | null;
const $$ = (s: string) => [...document.querySelectorAll(s)] as HTMLElement[];
const click = async (el: Element | null) => { await act(async () => { (el as HTMLElement).click(); }); await flush(); };
const loadMoreButton = () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Load more");

beforeEach(() => {
  api.get.mockReset();
  api.post.mockReset();
  api.post.mockResolvedValue({ ok: true, changed: 1 });
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
  document.body.innerHTML = "";
});

describe("PlaceSearchPage", () => {
  it("lists the place's photos by month, archived ones badged, and loads more without repeats", async () => {
    api.get
      .mockResolvedValueOnce(page({ items: [item("a", { archived: true }), item("b"), item("c", { taken_at: JUN })], next_cursor: "n2" }))
      .mockResolvedValueOnce(page({ items: [item("c", { taken_at: JUN }), item("d", { taken_at: JUN })], next_cursor: null }));
    await mount();
    const params = new URLSearchParams(String(placeCalls()[0][0]).split("?")[1]);
    expect(params.get("workspace_id")).toBe("ws_1");
    expect(params.get("key")).toBe("123");
    expect(params.get("cursor")).toBeNull();
    expect($("h1")?.textContent).toBe("Kaş");
    expect(document.body.textContent).toContain("Türkiye");
    expect($$("h2").length).toBe(2);
    expect($('[data-testid="archived-badge-a"]')).not.toBeNull();
    expect($('[data-testid="archived-badge-b"]')).toBeNull();
    await click(loadMoreButton()!);
    expect(new URLSearchParams(String(placeCalls()[1][0]).split("?")[1]).get("cursor")).toBe("n2");
    expect($$('[data-search-tile="c"]')).toHaveLength(1);
    expect($('[data-search-tile="d"]')).not.toBeNull();
    expect(loadMoreButton()).toBeUndefined();
  });

  it("archiving from the menu reads the page again so the badge follows", async () => {
    api.get
      .mockResolvedValueOnce(page({ items: [item("a")] }))
      .mockResolvedValueOnce(page({ items: [item("a", { archived: true })] }));
    await mount();
    expect($('[data-testid="archived-badge-a"]')).toBeNull();
    await act(async () => { $('[data-testid="photo-a"]')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })); });
    await flush();
    await click($('[data-menu="archive"]'));
    expect(api.post).toHaveBeenCalledWith("/api/photos/archive", { workspace_id: "ws_1", file_ids: ["a"] });
    expect($('[data-testid="archived-badge-a"]')).not.toBeNull();
  });

  it.each(["album_search_not_enabled", "album_not_enabled"])("says not available on a deep link when %s", async (error) => {
    api.get.mockRejectedValue(new ApiError(error, 404, { error }));
    await mount();
    expect(document.body.textContent).toContain("Album is not available in this workspace");
    expect($("[data-album-body-error]")).toBeNull();
  });

  it("a failed load-more keeps the photos and says so in a toast", async () => {
    toast.error.mockReset();
    api.get
      .mockResolvedValueOnce(page({ items: [item("a")], next_cursor: "n2" }))
      .mockRejectedValueOnce(new ApiError("Too many requests", 429, {}));
    await mount();
    await click(loadMoreButton()!);
    expect($('[data-search-tile="a"]')).not.toBeNull();
    expect(toast.error).toHaveBeenCalledWith("We couldn't search right now. Try again.");
  });

  it("any other failure offers Try again", async () => {
    api.get.mockRejectedValueOnce(new ApiError("Too many requests", 429, {})).mockResolvedValueOnce(page({ items: [item("a")] }));
    await mount();
    expect($("[data-album-body-error]")?.textContent).toContain("We couldn't search right now.");
    await click($("[data-album-body-error] button"));
    expect($('[data-search-tile="a"]')).not.toBeNull();
  });

  it("the back link returns to Photos with the search that opened the page", async () => {
    api.get.mockResolvedValue(page({ items: [item("a")] }));
    await mount({ pathname: "/album/search/place/123", state: { q: "kas 2025" } });
    await click($('[data-testid="back-to-photos"]'));
    expect(loc).toBe("/album/photos?q=kas+2025");
  });

  it("without a search behind it the back link is plain Photos", async () => {
    api.get.mockResolvedValue(page({ items: [] }));
    await mount();
    expect(document.body.textContent).toContain("No photos match “Kaş”");
    expect($('[data-testid="back-to-photos"]')?.getAttribute("href")).toBe("/album/photos");
  });

  it("monthGroupsOf groups consecutive items of a month", () => {
    const g = monthGroupsOf([item("a"), item("b"), item("c", { taken_at: JUN })] as never);
    expect(g.map((x) => [x.key, x.files.map((f) => f.id)])).toEqual([["2025-07", ["a", "b"]], ["2025-06", ["c"]]]);
  });
});
