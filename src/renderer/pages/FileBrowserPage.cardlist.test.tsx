// The windowed card view (a folder with WINDOW_THRESHOLD or more items) is one
// list across every strip, with each card's place in the whole set.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { get, put, post } = vi.hoisted(() => ({
  get: vi.fn(),
  put: vi.fn(async () => ({ ok: true })),
  post: vi.fn(async () => ({ ok: true })),
}));
vi.mock("@/lib/api-client", () => ({
  api: { get, put, post, delete: vi.fn(async () => ({ ok: true })) },
  apiBase: () => "https://api.example.com",
  apiRequest: vi.fn(),
  ApiError: class ApiError extends Error {},
}));
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ active: { id: "ws1", name: "Team" }, workspaces: [], setActive: () => {} }),
}));
// ShareModal (always mounted by the page) reads the plan from useAuth.
vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ user: { id: "u1", name: "Sam", email: "sam@dosya.dev" }, isAuthenticated: true, isLoading: false, logout: vi.fn() }),
}));
vi.mock("@/lib/use-permissions", () => ({
  usePermissions: () => ({ can: () => true, userId: "u1" }),
}));
vi.mock("@/components/files/FilePreviewImage", () => ({
  FilePreviewImage: ({ fallback }: { fallback?: React.ReactNode }) => fallback ?? null,
}));
vi.mock("@tanstack/react-virtual", () => ({
  defaultRangeExtractor: (r: { startIndex: number; endIndex: number }) =>
    Array.from({ length: r.endIndex - r.startIndex + 1 }, (_, i) => r.startIndex + i),
  useVirtualizer: (opts: { count: number }) => ({
    getTotalSize: () => opts.count * 36,
    getVirtualItems: () => Array.from({ length: Math.min(opts.count, 6) }, (_, i) => ({ key: i, index: i, start: i * 36, end: i * 36 + 36, size: 36 })),
    scrollToIndex: () => {},
    measure: () => {},
    measureElement: () => {},
    options: { scrollMargin: 0 },
  }),
}));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }),
}));

import { FileBrowserPage } from "./FileBrowserPage";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as { electronAPI: unknown }).electronAPI = new Proxy({}, {
    get: () => vi.fn(async () => undefined),
  });
  class RO { observe() {} unobserve() {} disconnect() {} }
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= RO;
});

const fileRow = (id: string, name: string) => ({
  id, name, size: 10, mime_type: "text/plain", created_at: 1, updated_at: 1, uploaded_by: "u1",
  lock_mode: "none", share_count: 0, current_version: 1, is_hidden: 0, folder_id: null,
});
const folderRow = (id: string, name: string) => ({
  id, name, file_count: 1, created_at: 1, updated_at: 1, lock_mode: "none", is_hidden: 0, origin: null,
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  localStorage.clear();
  get.mockReset();
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("the windowed card view", () => {
  it("is one list across the strips, each card placed in the whole set", async () => {
    localStorage.setItem("dosya_files_view", "card");
    const folders = Array.from({ length: 3 }, (_, i) => folderRow(`d${i}`, `Folder ${i}`));
    const files = Array.from({ length: 160 }, (_, i) => fileRow(`f${i}`, `file-${i}.txt`));
    get.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/files?")) {
        return {
          ok: true, folders, files, breadcrumbs: [],
          pagination: { page: 1, per_page: 500, total_files: files.length, total_pages: 1 },
          can_lock: true, can_hide: true, folder_view_only: false,
        };
      }
      return { ok: true, files: [], folders: [] };
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root!.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={["/files"]}>
            <FileBrowserPage />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

    const lists = container.querySelectorAll('[role="list"]');
    const items = [...container.querySelectorAll('[role="listitem"]')];
    expect(items.length).toBeGreaterThan(0);
    // Every mounted card belongs to the one list.
    const owners = new Set(items.map((li) => li.closest('[role="list"]')));
    expect(owners.size).toBe(1);
    expect(lists.length).toBe(1);
    for (const li of items) expect(li.getAttribute("aria-setsize")).toBe(String(folders.length + files.length));
    const pos = items.map((li) => Number(li.getAttribute("aria-posinset")));
    expect(new Set(pos).size).toBe(pos.length);
    expect(pos[0]).toBe(1);
  });
});
