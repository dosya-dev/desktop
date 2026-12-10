// The Dashboard on a failed load: the page sat on its skeleton forever, and
// the Sync card said "No sync folders configured" when the engine simply did
// not answer. Both now show the error state with Try again.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api-client", () => ({
  api: { get, post: vi.fn() },
  apiBase: () => "https://api.example.com",
  apiRequest: vi.fn(),
  ApiError: class ApiError extends Error {},
  NetworkError: class NetworkError extends Error {},
}));
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ active: { id: "ws1", name: "Team" }, workspaces: [], setActive: () => {} }),
}));
vi.mock("@/components/dashboard/AiSearchCard", () => ({ AiSearchCard: () => null }));

import { DashboardPage } from "./DashboardPage";
import { useSyncStore } from "@/lib/sync-store";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

const DATA = {
  ok: true,
  user_name: "Sam",
  stats: { total_files: 1, files_this_week: 0, shared_externally: 0, total_bytes: 10, trash_bytes: 0, storage_cap_bytes: 1000 },
  storage_breakdown: [],
  recent_files: [],
  activity: [],
  team_stats: [],
};

let failDashboard = false;
const refresh = vi.fn(async () => {});
let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  failDashboard = false;
  refresh.mockClear();
  get.mockReset();
  get.mockImplementation(async () => { if (failDashboard) throw new Error("boom"); return DATA; });
  useSyncStore.setState({ status: null, isLoading: false, loadFailed: false, refresh });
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
        <MemoryRouter><DashboardPage /></MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
}

const text = () => document.body.textContent ?? "";
const click = async (el: Element | null | undefined) => {
  expect(el).toBeTruthy();
  await act(async () => { (el as HTMLElement).click(); });
  await flush();
};

describe("DashboardPage load failures", () => {
  it("a failed dashboard shows the error, not a skeleton forever, and Try again refetches", async () => {
    failDashboard = true;
    await renderPage();
    const box = document.querySelector('[data-testid="dashboard-error"]');
    expect(box).not.toBeNull();
    expect(document.querySelector(".animate-pulse")).toBeNull();
    failDashboard = false;
    await click(box!.querySelector("[data-error-retry]"));
    expect(get).toHaveBeenCalledTimes(2);
    expect(document.querySelector('[data-testid="dashboard-error"]')).toBeNull();
  });

  it("the Sync card says we can't reach sync, not 'No sync folders configured', and Try again refreshes", async () => {
    useSyncStore.setState({ loadFailed: true });
    await renderPage();
    const box = document.querySelector('[data-testid="dashboard-sync-error"]');
    expect(box).not.toBeNull();
    expect(text()).toContain("We can't reach sync right now");
    expect(text()).not.toContain("No folders syncing yet");
    await click(box!.querySelector("[data-error-retry]"));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("the Sync card keeps its empty copy when the engine answered with no folders", async () => {
    await renderPage();
    expect(text()).toContain("No folders syncing yet");
    expect(document.querySelector('[data-testid="dashboard-sync-empty"]')).not.toBeNull();
  });
});
