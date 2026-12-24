// A folder name may have 255 characters. jsdom has no layout, so these assert
// the classes that keep such a name inside its row, its table or its dialog,
// on the screens where a long name would push the buttons beside it away.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const LONG = "n".repeat(255);
const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api-client", () => ({
  api: { get, post: vi.fn(), put: vi.fn(), delete: vi.fn() },
  apiBase: () => "https://api.example.com",
  apiRequest: vi.fn(),
  ApiError: class ApiError extends Error {},
  NetworkError: class NetworkError extends Error {},
}));
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ active: { id: "ws1", name: "Team" }, workspaces: [{ id: "ws1", name: "Team" }], setActive: () => {} }),
}));
vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ user: { id: "u1", name: "Sam", email: "sam@dosya.dev" }, isAuthenticated: true, isLoading: false, logout: vi.fn() }),
}));
vi.mock("@/lib/use-permissions", () => ({ usePermissions: () => ({ can: () => true, userId: "u1" }) }));
vi.mock("@/components/files/FilePreviewImage", () => ({ FilePreviewImage: ({ fallback }: { fallback?: ReactNode }) => fallback ?? null }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }) }));

import { SyncPage } from "./SyncPage";
import { ActivityPage } from "./ActivityPage";
import { FileBrowserPage } from "./FileBrowserPage";
import { MapFilterPanel } from "@/components/map/MapFilterPanel";
import { FileInfoDialog } from "@/components/files/FileInfoDialog";
import { useSyncStore } from "@/lib/sync-store";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const bridge: Record<string, unknown> = { getSyncFolderTree: async () => [{ id: "d1", name: LONG, parent_id: null }] };
  (window as unknown as { electronAPI: unknown }).electronAPI = new Proxy(bridge, {
    get: (target, key: string) => target[key] ?? vi.fn(async () => undefined),
  });
});
beforeEach(() => {
  localStorage.clear();
  get.mockReset();
  get.mockResolvedValue({ ok: true, files: [], folders: [], workspace: { default_region: "auto" } });
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
});

async function render(node: ReactNode, url = "/") {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { gcTime: 0 } } });
  await act(async () => {
    root!.render(<QueryClientProvider client={qc}><MemoryRouter initialEntries={[url]}>{node}</MemoryRouter></QueryClientProvider>);
  });
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

/** The innermost elements that show the name, in the order of the page. */
const named = (selector: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].filter((el) => el.childElementCount === 0 && el.textContent?.includes(LONG));

function pair(pairId: string, over: Record<string, unknown> = {}) {
  return {
    pairId, workspaceId: "ws1", workspaceName: "Team", remoteFolderName: LONG, localPath: "/Users/sam/Sync", syncMode: "push-safe", status: "idle",
    lastSyncedAt: null, errorMessage: null, notices: [], fileErrors: [], fileErrorCount: 0, pendingDeletion: null, filesInQueue: 0,
    totalFilesInBatch: 0, completedFilesInBatch: 0, totalBytesInBatch: 0, completedBytesInBatch: 0, batchStartedAt: 0, syncStartedAt: 0,
    phase: null, scannedFiles: 0, scannedFolders: 0, statusText: "", ...over,
  };
}
function sync(...pairs: unknown[]) {
  useSyncStore.setState({
    status: { pairs, activeTransfers: [], recentLogs: [], globalPaused: false } as never,
    isLoading: false, loadFailed: false, init: () => () => {}, refresh: async () => {},
  });
}

describe("a folder name of 255 characters on the Sync page", () => {
  it("is cut in the folder table, where a cell is as wide as its text", async () => {
    sync(pair("p1"));
    await render(<SyncPage />, "/sync");
    const [name] = named("td p");
    expect(name.className).toContain("truncate");
    expect(name.className).toContain("max-w-[260px]");
    expect(name.title).toBe(LONG);
  });

  it("is cut on every card of the Issues tab, with the whole name in a tooltip", async () => {
    sync(
      pair("p1", { status: "error", errorMessage: "Something went wrong" }),
      pair("p2", { status: "needs-permission" }),
      pair("p3", { notices: [{ kind: "conflict-copy", message: "Two versions were kept" }] }),
    );
    await render(<SyncPage />, "/sync");
    const issues = [...document.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Issues"))!;
    await act(async () => { issues.click(); });
    const names = named("p");
    expect(names).toHaveLength(3);
    for (const el of names) {
      expect(el.className).toContain("truncate");
      expect(el.title).toBe(LONG);
    }
  });

  it("is cut in the folder tree of the Add dialog", async () => {
    sync();
    await render(<SyncPage />, "/sync?add=1");
    const [name] = named("button span");
    expect(name.className).toContain("truncate");
    // A flex item is never narrower than its text unless it may be.
    expect(name.closest("button")!.className).toContain("min-w-0");
  });
});

it("cuts the names in the tags of the activity list, with the whole text in a tooltip", async () => {
  get.mockResolvedValue({
    ok: true, pagination: { page: 1, per_page: 30, total: 1, total_pages: 1 },
    activities: [{
      id: "a1", action: "folder_renamed", entity_type: "folder", entity_id: "d1", created_at: 1, user_name: "Ada", user_id: "u2",
      user_email: null, user_avatar: null, meta: { old_name: LONG, new_name: "Short" },
    }],
  });
  await render(<ActivityPage />, "/activity");
  const [tag] = named("span");
  expect(tag.className).toContain("max-w-full");
  expect(tag.className).toContain("truncate");
  expect(tag.title).toBe(`${LONG} → Short`);
});

it("does not let the folder list of the map filter grow with the longest name in it", async () => {
  get.mockResolvedValue({ ok: true, folders: [{ id: "d1", name: LONG }] });
  await render(<MapFilterPanel value={{ folderId: null, folderName: null, from: null, to: null } as never} onChange={() => {}} workspaceId="ws1" />);
  expect(named("option")).toHaveLength(1);
  expect(document.querySelector('[data-testid="map-filter-folder"]')!.className).toContain("max-w-48");
});

it("cuts the name in the overlay that says where dropped files go", async () => {
  get.mockImplementation(async (path: string) => path.startsWith("/api/files?")
    ? {
        ok: true, folders: [], files: [], breadcrumbs: [{ id: "d1", name: LONG }],
        pagination: { page: 1, per_page: 100, total_files: 0, total_pages: 1 }, can_lock: true, can_hide: true, folder_view_only: false,
      }
    : { ok: true, files: [], folders: [] });
  await render(<FileBrowserPage />, "/files?folder=d1");
  const drag = new Event("dragover", { bubbles: true, cancelable: true });
  Object.defineProperty(drag, "dataTransfer", { value: { types: ["Files"], files: [], items: [], getData: () => "", dropEffect: "none", effectAllowed: "all" } });
  act(() => { container!.firstElementChild!.dispatchEvent(drag); });
  const [line] = named("p");
  expect(line.className).toContain("truncate");
  expect(line.className).toContain("max-w-full");
  expect(line.parentElement!.className).toContain("max-w-full");
});

it("shows the whole name and path in the info dialog, and scrolls them above its button", async () => {
  const location = `Home / ${LONG} / ${LONG}`;
  const item = {
    id: "d1", name: LONG, created_at: 1, file_count: 1, lock_mode: "none", is_hidden: 0,
    total_size_bytes: 10, content_updated_at: 1, region: null,
  };
  await render(<FileInfoDialog target={{ type: "folder", item }} location={location} onClose={() => {}} />);
  const [close] = [...document.querySelectorAll("button")].filter((b) => b.textContent === "Close");
  const details = close.parentElement!.previousElementSibling!;
  expect(details.textContent).toContain(location);
  expect(details.className).toContain("max-h-[75vh]");
  expect(details.className).toContain("overflow-y-auto");
});
