// The trash leaves out what was deleted from a locked folder, and says so:
// otherwise a person whose unlock has run out would think the file is gone.
// Same harness as the failed-listing suite (real page, mocked API).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api-client", () => ({
  api: { get, post: vi.fn(async () => ({ ok: true })), put: vi.fn(async () => ({ ok: true })), delete: vi.fn(async () => ({ ok: true })) },
  apiBase: () => "https://api.example.com",
  apiRequest: vi.fn(),
  ApiError: class ApiError extends Error {},
  NetworkError: class NetworkError extends Error {},
}));
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ active: { id: "ws1", name: "Team" }, workspaces: [], setActive: () => {} }),
}));
// ShareModal (always mounted by the page) reads the plan from useAuth.
vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ user: { id: "u1", name: "Sam", email: "sam@example.com" }, isAuthenticated: true, isLoading: false, logout: vi.fn() }),
}));
vi.mock("@/lib/use-permissions", () => ({
  usePermissions: () => ({ can: () => true, userId: "u1" }),
}));
vi.mock("@/components/files/FilePreviewImage", () => ({
  FilePreviewImage: ({ fallback }: { fallback?: React.ReactNode }) => fallback ?? null,
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }) }));

import { FileBrowserPage } from "./FileBrowserPage";

const NOTE = "Some items are not shown because they were deleted from a locked folder. Unlock the folder in the web app to see them.";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as { electronAPI: unknown }).electronAPI = new Proxy({}, {
    get: () => vi.fn(async () => undefined),
  });
});

const fileRow = (id: string, name: string) => ({
  id, name, size: 10, size_bytes: 10, mime_type: "text/plain", created_at: 1, updated_at: 1, uploaded_by: "u1",
  lock_mode: "none", share_count: 0, current_version: 1, is_hidden: 0, folder_id: null,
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

async function flush() {
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

/** Opens the page while the server answers the listing with these rows. */
async function renderPage(url: string, answer: { files: ReturnType<typeof fileRow>[]; locked_items_hidden?: boolean; total_pages?: number }) {
  get.mockImplementation(async (path: string) => {
    if (!path.startsWith("/api/files?")) return { ok: true, files: [], folders: [] };
    return {
      ok: true,
      folders: [],
      files: answer.files,
      breadcrumbs: [],
      pagination: { page: 1, per_page: 100, total_files: answer.files.length, total_pages: answer.total_pages ?? 1 },
      can_lock: true, can_hide: true, folder_view_only: false,
      ...(answer.locked_items_hidden ? { locked_items_hidden: true } : {}),
    };
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { gcTime: 0 } } });
  await act(async () => {
    root!.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[url]}>
          <Routes>
            <Route path="/files" element={<FileBrowserPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
}

const text = () => document.body.textContent ?? "";
const timesSaid = () => text().split(NOTE).length - 1;
const emptyHeading = () => document.querySelector('[data-testid="files-empty"] h2')?.textContent;

describe("FileBrowserPage: the trash leaves out what lay in a locked folder", () => {
  it("says so above the rows it does show", async () => {
    await renderPage("/files?deleted=1", { files: [fileRow("f1", "a.txt")], locked_items_hidden: true });
    expect(text()).toContain("a.txt");
    expect(timesSaid()).toBe(1);
  });

  it("does not call the trash empty when all of it was left out", async () => {
    await renderPage("/files?deleted=1", { files: [], locked_items_hidden: true });
    // The name this view has in the sidebar.
    expect(emptyHeading()).toBe("Deleted");
    expect(timesSaid()).toBe(1);
    expect(text()).not.toContain("Trash is empty");
  });

  it("does not call the trash empty when a search finds nothing", async () => {
    await renderPage("/files?deleted=1&q=report", { files: [] });
    expect(emptyHeading()).toBe("No files match your search");
    expect(text()).not.toContain("Trash is empty");
  });

  it("still calls an empty trash empty, and says nothing when nothing was left out", async () => {
    await renderPage("/files?deleted=1", { files: [] });
    expect(emptyHeading()).toBe("Trash is empty");
    expect(timesSaid()).toBe(0);
    act(() => root!.unmount()); container!.remove(); root = null;
    await renderPage("/files?deleted=1", { files: [fileRow("f1", "a.txt")] });
    expect(text()).toContain("a.txt");
    expect(timesSaid()).toBe(0);
  });
});
