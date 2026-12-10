// A failed read inside an album dialog is never the dialog's empty copy:
// Add photos shows the grid's own error (not "No photos yet") and the share
// dialog's member list says it could not load, with Try again - while a 403
// (a role that may not list members) keeps its by-design line.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/workspace-context", () => ({ useWorkspace: () => ({ active: { id: "ws_1" } }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const apiGet = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  api: { get: (p: string) => apiGet(p), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));
const lib = vi.hoisted(() => ({ error: null as string | null, refresh: vi.fn() }));
vi.mock("@/lib/use-library", async (orig) => ({
  ...(await orig<object>()),
  useLibrary: () => ({
    months: [], files: [], total: 0, loaded: 0, hasMore: false, canLock: false, canHide: false,
    isLoading: false, isPlaceholder: false, isLoadingMore: false, error: lib.error,
    loadMore: () => {}, hasPrevious: false, isLoadingPrevious: false, loadPrevious: () => {}, refresh: lib.refresh, viewKey: "k",
  }),
}));

const { ApiError } = await import("@/lib/api-client");
const { AddPhotosDialog } = await import("./AddPhotosDialog");
const { AlbumMembersDialog } = await import("./AlbumMembersDialog");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

let root: Root | null = null;
let box: HTMLDivElement | null = null;
const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
async function mount(node: React.ReactNode) {
  box = document.createElement("div"); document.body.appendChild(box); root = createRoot(box);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { gcTime: 0 } } });
  await act(async () => { root!.render(<QueryClientProvider client={qc}>{node}</QueryClientProvider>); });
  await flush();
}
const $ = (s: string) => document.querySelector(s) as HTMLElement | null;

beforeEach(() => { apiGet.mockReset(); lib.error = null; lib.refresh.mockReset(); });
afterEach(() => { if (root) act(() => root!.unmount()); box?.remove(); document.body.innerHTML = ""; root = null; box = null; });

describe("AddPhotosDialog", () => {
  it("a failed timeline shows the grid's error with Try again, not 'No photos yet'", async () => {
    lib.error = "Your library could not be loaded.";
    await mount(<AddPhotosDialog albumId="al1" albumTitle="Summer" onClose={() => {}} />);
    expect(document.body.textContent).not.toContain("No photos yet");
    const retry = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Try again"));
    expect(retry).toBeTruthy();
    await act(async () => { retry!.click(); });
    expect(lib.refresh).toHaveBeenCalledTimes(1);
  });

  it("an empty timeline that loaded still says 'No photos yet'", async () => {
    await mount(<AddPhotosDialog albumId="al1" albumTitle="Summer" onClose={() => {}} />);
    expect(document.body.textContent).toContain("No photos yet");
  });
});

describe("AlbumMembersDialog", () => {
  it("a failed member list (not a 403) shows the error state, and Try again asks again", async () => {
    let fail = true;
    apiGet.mockImplementation(async (p: string) => {
      if (p.startsWith("/api/team")) {
        if (fail) throw new ApiError("Internal error", 500);
        return { ok: true, members: [{ user_id: "u2", name: "Ada Lovelace", email: "ada@example.com" }] };
      }
      throw new Error(`unexpected ${p}`);
    });
    await mount(<AlbumMembersDialog albumId="al1" ownerId="u1" members={[]} onClose={() => {}} />);
    expect($('[data-testid="album-roster-error"]')).not.toBeNull();
    fail = false;
    await act(async () => { $('[data-testid="album-roster-error"] [data-error-retry]')!.click(); });
    await flush();
    expect(apiGet.mock.calls.filter((c) => (c[0] as string).startsWith("/api/team"))).toHaveLength(2);
    expect($('[data-testid="album-roster-error"]')).toBeNull();
    expect(document.body.textContent).toContain("Ada Lovelace");
  });

  it("a 403 keeps the by-design 'member list unavailable' line, without Try again", async () => {
    apiGet.mockRejectedValue(new ApiError("Forbidden", 403));
    await mount(<AlbumMembersDialog albumId="al1" ownerId="u1" members={[]} onClose={() => {}} />);
    expect($('[data-testid="album-roster-error"]')).toBeNull();
    expect($("[data-error-retry]")).toBeNull();
  });
});
