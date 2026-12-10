// A failed folder listing must never read as an empty folder: it shows the
// error state with Try again, which refetches. Same harness as the New-file
// suite (real page, mocked API).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useParams } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { get, post, uploadFileInParts, toast, perms } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(async () => ({ ok: true })),
  uploadFileInParts: vi.fn(async (_req: { file: File; fileName: string; mimeType: string; folderId?: string | null }) => ({ fileId: "new1" as string | null })),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  perms: { denied: new Set<string>() },
}));
vi.mock("@/lib/api-client", () => ({
  api: { get, post, put: vi.fn(async () => ({ ok: true })), delete: vi.fn(async () => ({ ok: true })) },
  apiBase: () => "https://api.example.com",
  apiRequest: vi.fn(),
  ApiError: class ApiError extends Error {},
  NetworkError: class NetworkError extends Error {},
}));
vi.mock("@/lib/upload-in-parts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/upload-in-parts")>()),
  uploadFileInParts,
}));
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ active: { id: "ws1", name: "Team" }, workspaces: [], setActive: () => {} }),
}));
// ShareModal (always mounted by the page) reads the plan from useAuth.
vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ user: { id: "u1", name: "Sam", email: "sam@dosya.dev" }, isAuthenticated: true, isLoading: false, logout: vi.fn() }),
}));
vi.mock("@/lib/use-permissions", () => ({
  usePermissions: () => ({ can: (p: string) => !perms.denied.has(p), userId: "u1" }),
}));
vi.mock("@/components/files/FilePreviewImage", () => ({
  FilePreviewImage: ({ fallback }: { fallback?: React.ReactNode }) => fallback ?? null,
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), toast) }));

import { FileBrowserPage } from "./FileBrowserPage";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as { electronAPI: unknown }).electronAPI = new Proxy({}, {
    get: () => vi.fn(async () => undefined),
  });
});

const fileRow = (id: string, name: string) => ({
  id, name, size: 10, size_bytes: 10, mime_type: "text/plain", created_at: 1, updated_at: 1, uploaded_by: "u1",
  lock_mode: "none", share_count: 0, current_version: 1, is_hidden: 0, folder_id: "d9",
});
const folderRow = (id: string, name: string) => ({
  id, name, file_count: 1, created_at: 1, updated_at: 1, lock_mode: "none", is_hidden: 0, origin: null,
});

/** What the conflict lookup (`q=`) answers; the plain listing is fixed. */
let searchHits: { files: { name: string }[]; folders: { name: string }[] } = { files: [], folders: [] };

/** The listing answers an empty folder. */
let emptyListing = false;

function listing() {
  return {
    ok: true,
    folders: emptyListing ? [] : [folderRow("d1", "Docs")],
    files: emptyListing ? [] : [fileRow("f1", "a.txt")],
    breadcrumbs: [{ id: "d9", name: "Work" }],
    pagination: { page: 1, per_page: 100, total_files: 1, total_pages: 1 },
    can_lock: true, can_hide: true, folder_view_only: false,
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  localStorage.clear();
  get.mockReset();
  uploadFileInParts.mockClear();
  uploadFileInParts.mockImplementation(async () => ({ fileId: "new1" }));
  toast.success.mockClear();
  toast.error.mockClear();
  perms.denied = new Set();
  emptyListing = false;
  searchHits = { files: [], folders: [] };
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

let failListing = false;

async function renderPage(url = "/files?folder=d9") {
  get.mockImplementation(async (path: string) => {
    if (path.startsWith("/api/files?")) {
      if (failListing) throw new Error("boom");
      return listing();
    }
    return { ok: true, files: [], folders: [] };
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
const listingCalls = () => get.mock.calls.filter(([p]) => String(p).startsWith("/api/files?")).length;
const retry = () => document.querySelector<HTMLButtonElement>('[data-testid="files-listing-error"] [data-error-retry]');

describe("FileBrowserPage: a failed listing", () => {
  beforeEach(() => { failListing = true; });

  for (const [label, url] of [
    ["a folder", "/files?folder=d9"],
    ["Trash", "/files?deleted=1"],
    ["Favourites", "/files?filter=favourites"],
    ["Shared", "/files?filter=shared"],
    ["a search in a folder", "/files?folder=d9&q=report"],
  ] as const) {
    it(`shows the error state, not the empty copy, in ${label}`, async () => {
      await renderPage(url);
      expect(document.querySelector('[data-testid="files-listing-error"]')).not.toBeNull();
      expect(text()).toContain("We couldn't load your files");
      expect(text()).not.toContain("This folder is empty");
      expect(text()).not.toContain("Trash is empty");
      expect(text()).not.toContain("No favourites yet");
      expect(text()).not.toContain("No files match your search");
      expect(text()).not.toContain("No shared files here yet");
    });
  }

  it("Try again refetches and shows the files", async () => {
    await renderPage();
    const before = listingCalls();
    failListing = false;
    await act(async () => { retry()!.click(); });
    await flush();
    expect(listingCalls()).toBeGreaterThan(before);
    expect(document.querySelector('[data-testid="files-listing-error"]')).toBeNull();
    expect(text()).toContain("a.txt");
  });
});

describe("FileBrowserPage: the Shared chip's empty copy", () => {
  beforeEach(() => { failListing = false; });

  it("says no shared files, not that the folder is empty", async () => {
    await renderPage("/files?folder=d9&filter=shared");
    expect(text()).toContain("No shared files here yet");
    expect(text()).not.toContain("This folder is empty");
  });
});

describe("FileBrowserPage: an empty folder", () => {
  beforeEach(() => { failListing = false; emptyListing = true; });

  it("offers Upload files and New folder, and New folder opens the dialog", async () => {
    await renderPage();
    const empty = document.querySelector('[data-testid="files-empty"]')!;
    expect(empty.querySelector("h2")!.textContent).toBe("This folder is empty");
    expect(empty.querySelector('[data-testid="files-empty-upload"]')!.textContent).toBe("Upload files");
    expect(empty.querySelector("[data-empty-badge]")).toBeNull();
    await act(async () => { empty.querySelector<HTMLButtonElement>('[data-testid="files-empty-new-folder"]')!.click(); });
    expect(text()).toContain("Create folder");
  });

  it("drops the buttons the member may not use", async () => {
    perms.denied = new Set(["upload_files", "create_folders"]);
    await renderPage();
    const empty = document.querySelector('[data-testid="files-empty"]')!;
    expect(empty.querySelector("h2")!.textContent).toBe("This folder is empty");
    expect(empty.querySelectorAll("button")).toHaveLength(0);
  });

  it("the top level says Add your first files", async () => {
    await renderPage("/files");
    expect(document.querySelector('[data-testid="files-empty"] h2')!.textContent).toBe("Add your first files");
  });

  it("Trash and Favourites have their own words and no upload", async () => {
    await renderPage("/files?deleted=1");
    expect(document.querySelector('[data-testid="files-empty"] h2')!.textContent).toBe("Trash is empty");
    expect(document.querySelector('[data-testid="files-empty-upload"]')).toBeNull();
    act(() => root!.unmount()); container!.remove(); root = null;
    await renderPage("/files?filter=favourites");
    expect(document.querySelector('[data-testid="files-empty"] h2')!.textContent).toBe("No favourites yet");
  });
});
