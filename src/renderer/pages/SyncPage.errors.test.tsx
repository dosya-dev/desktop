// The Sync screen when the background sync engine does not answer. The worst
// case this guards: the Issues tab drew a green "No issues" because a failed
// status read left an empty status behind. Unreachable is never healthy.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/api-client", () => ({
  api: { get: vi.fn(async () => ({ ok: true, workspace: { default_region: "auto" } })), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
  apiBase: () => "https://api.example.com",
  apiRequest: vi.fn(),
  ApiError: class ApiError extends Error {},
  NetworkError: class NetworkError extends Error {},
}));
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ active: { id: "ws1", name: "Team" }, workspaces: [{ id: "ws1", name: "Team" }], setActive: () => {} }),
}));
vi.mock("../lib/auth-context", () => ({
  useAuth: () => ({ user: { id: "u1", name: "Sam", email: "sam@dosya.dev" }, isAuthenticated: true, isLoading: false, logout: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn() }) }));

import { SyncPage } from "./SyncPage";
import { useSyncStore } from "@/lib/sync-store";

const refresh = vi.fn(async () => {});
const getSyncFolderTree = vi.fn();

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  refresh.mockClear();
  getSyncFolderTree.mockReset();
  (window as unknown as { electronAPI: unknown }).electronAPI = new Proxy({ getSyncFolderTree } as Record<string, unknown>, {
    get: (target, key: string) => target[key] ?? vi.fn(async () => undefined),
  });
  // The engine did not answer: the store's own failure shape.
  useSyncStore.setState({ status: null, isLoading: false, loadFailed: true, init: () => () => {}, refresh });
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

async function renderPage() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { gcTime: 0 } } });
  await act(async () => {
    root!.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={["/sync"]}>
          <SyncPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
}

const text = () => document.body.textContent ?? "";
const buttonStartingWith = (label: string) =>
  Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim().startsWith(label));
const click = async (el: Element | null | undefined) => {
  expect(el).toBeTruthy();
  await act(async () => { (el as HTMLElement).click(); });
  await flush();
};

describe("SyncPage when the sync engine is unreachable", () => {
  it("Issues tab says we can't reach sync, never 'nothing needs attention', and Try again refreshes", async () => {
    await renderPage();
    await click(buttonStartingWith("Issues"));
    const panel = document.querySelector('[data-testid="sync-issues-error"]');
    expect(panel).not.toBeNull();
    expect(text()).toContain("We can't reach sync right now");
    expect(text()).not.toContain("Nothing needs your attention");
    await click(panel!.querySelector("[data-error-retry]"));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("Issues tab's Open Overview goes to the Overview tab", async () => {
    await renderPage();
    await click(buttonStartingWith("Issues"));
    await click(document.querySelector('[data-testid="sync-issues-error-overview"]'));
    expect(document.querySelector('[data-testid="sync-issues-error"]')).toBeNull();
    expect(document.querySelector('[data-testid="sync-overview-error"]')).not.toBeNull();
  });

  it("Issues tab says nothing needs attention when the engine answered with none", async () => {
    useSyncStore.setState({ status: { pairs: [], activeTransfers: [], recentLogs: [], globalPaused: false } as never, loadFailed: false });
    await renderPage();
    await click(buttonStartingWith("Issues"));
    expect(document.querySelector('[data-testid="sync-issues-empty"]')).not.toBeNull();
    expect(text()).toContain("Nothing needs your attention");
    expect(document.querySelector('[data-testid="sync-issues-error"]')).toBeNull();
  });

  it("Activity tab shows the error, not 'No sync activity yet', and Try again refreshes", async () => {
    await renderPage();
    await click(buttonStartingWith("Activity"));
    const panel = document.querySelector('[data-testid="sync-activity-error"]');
    expect(panel).not.toBeNull();
    expect(text()).not.toContain("No sync activity yet");
    await click(panel!.querySelector("[data-error-retry]"));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("Overview shows the error with Try again", async () => {
    await renderPage();
    const panel = document.querySelector('[data-testid="sync-overview-error"]');
    expect(panel).not.toBeNull();
    expect(text()).not.toContain("No sync folders yet");
    await click(panel!.querySelector("[data-error-retry]"));
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe("The notice about a file changed in two places", () => {
  const message = 'Both versions were kept - look for a "conflict copy" beside it and delete the one you do not want.';
  const showPair = (syncMode: string) => useSyncStore.setState({
    status: {
      pairs: [{
        pairId: "p1", workspaceId: "ws1", workspaceName: "Team", remoteFolderName: "Projects", localPath: "/Users/sam/Projects", syncMode,
        status: "idle", lastSyncedAt: null, errorMessage: null, notices: [{ kind: "conflict-copy", message, since: 0 }],
        fileErrors: [], fileErrorCount: 0, pendingDeletion: null,
      }],
      activeTransfers: [], recentLogs: [], globalPaused: false,
    } as never,
    loadFailed: false,
  });

  it("opens the folder where both versions are", async () => {
    showPair("two-way");
    await renderPage();
    await click(buttonStartingWith("Issues"));
    expect(text()).toContain("Both versions were kept");
    expect(buttonStartingWith("Show both versions")).toBeTruthy();
  });

  it("does not send people to a folder that has only one of them", async () => {
    showPair("push");
    await renderPage();
    await click(buttonStartingWith("Issues"));
    expect(text()).toContain("Both versions were kept");
    expect(buttonStartingWith("Show both versions")).toBeUndefined();
  });
});

describe("Add sync folder: the remote folder picker", () => {
  it("a failed folder tree shows an error, not 'a new one will be created', and Try again refetches", async () => {
    useSyncStore.setState({ status: { pairs: [], activeTransfers: [], recentLogs: [], globalPaused: false } as never, loadFailed: false });
    getSyncFolderTree.mockRejectedValueOnce(new Error("offline")).mockResolvedValue([{ id: "f1", name: "Projects", parent_id: null }]);
    await renderPage();
    await click(buttonStartingWith("Add sync folder"));
    const panel = document.querySelector('[data-testid="sync-folder-tree-error"]');
    expect(panel).not.toBeNull();
    expect(text()).not.toContain("a new one will be created");
    await click(panel!.querySelector("[data-error-retry]"));
    expect(getSyncFolderTree).toHaveBeenCalledTimes(2);
    expect(document.querySelector('[data-testid="sync-folder-tree-error"]')).toBeNull();
    expect(text()).toContain("Projects");
  });
});
