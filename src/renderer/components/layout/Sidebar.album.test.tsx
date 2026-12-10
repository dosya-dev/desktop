// The Album row of the Files group: after Personas, only when the active
// workspace has Album on (not end-to-end encrypted) and the role holds access_album.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const get = vi.fn();
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  api: { get: (p: string) => get(p), put: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
  apiBase: () => "https://api.test",
}));
const BASE = { id: "ws_1", name: "Family photos", slug: "family", icon_initials: "FP", icon_color: "#0e7490", icon_image_url: null, owner_id: "u1" };
const wsState = vi.hoisted(() => ({ active: null as unknown as Record<string, unknown> }));
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ workspaces: [wsState.active], active: wsState.active, setActive: () => {}, isLoading: false, isError: false, refetch: () => {} }),
  // Sidebar -> NowPlayingBars -> the music player store, which listens for workspace switches.
  onWorkspaceChange: () => () => {},
  getActiveWorkspaceId: () => "ws_1",
}));
vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ user: { id: "u1", name: "Alex", email: "a@example.com", avatar_url: null }, logout: () => {} }),
}));
const perms = vi.hoisted(() => ({ value: { access_files: true, access_album: true } as Record<string, boolean> | undefined }));
vi.mock("@/lib/use-permissions", () => ({
  usePermissions: () => ({
    permissions: perms.value,
    can: (p: string) => (perms.value ? perms.value[p] ?? false : true),
    userId: "u1", roleId: "r1", roleName: null, rootFolderId: null, rootFolderName: null,
  }),
}));
vi.mock("@/lib/use-narrow-window", () => ({ useNarrowWindow: () => false }));
vi.mock("@/lib/support-chat/store", () => ({ useSupportChat: (sel: (s: { unread: number }) => unknown) => sel({ unread: 0 }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { Sidebar } = await import("./Sidebar");
const { setPersonasUser } = await import("@/lib/personas-device/teardown");

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  (window as unknown as { electronAPI: unknown }).electronAPI = { getPlatform: async () => "darwin", getApiBase: async () => "https://api.test" };
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("dosya_sidebar_files_open", "1");
  setPersonasUser("u1");
  wsState.active = { ...BASE, album_enabled: 1, e2ee_mode: 0 };
  perms.value = { access_files: true, access_album: true };
  get.mockReset();
  get.mockImplementation(async (p: string) => {
    if (p.startsWith("/api/dashboard")) return { ok: true, stats: { total_bytes: 0, storage_cap_bytes: 1 } };
    throw new Error(`unexpected ${p}`);
  });
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
  setPersonasUser(null);
});

const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
async function mount(at = "/files") {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root!.render(<QueryClientProvider client={qc}><MemoryRouter initialEntries={[at]}><Sidebar /></MemoryRouter></QueryClientProvider>);
  });
  await flush();
}
const rowLabels = () =>
  [...container!.querySelectorAll<HTMLButtonElement>('nav button[data-testid^="nav-files-"]')]
    .filter((b) => b.dataset.testid !== "nav-files-toggle")
    .map((b) => b.querySelector("span.truncate")?.textContent?.trim());
const albumRow = () => container!.querySelector<HTMLButtonElement>('[data-testid="nav-files-album"]');

describe("Sidebar Album row", () => {
  it("shows right after Personas with Album on and access_album", async () => {
    await mount();
    const labels = rowLabels();
    expect(labels[labels.indexOf("Personas") + 1]).toBe("Album");
  });
  it("is hidden when the workspace has Album off", async () => {
    wsState.active = { ...BASE, album_enabled: 0 };
    await mount();
    expect(albumRow()).toBeNull();
  });
  it("is hidden when album_enabled is absent", async () => {
    wsState.active = { ...BASE };
    await mount();
    expect(albumRow()).toBeNull();
  });
  it("is hidden in an end-to-end encrypted workspace", async () => {
    wsState.active = { ...BASE, album_enabled: 1, e2ee_mode: 1 };
    await mount();
    expect(albumRow()).toBeNull();
  });
  it("is hidden without access_album", async () => {
    perms.value = { access_files: true, access_album: false };
    await mount();
    expect(albumRow()).toBeNull();
  });
  it("is hidden while the permissions have not answered", async () => {
    perms.value = undefined;
    await mount();
    expect(albumRow()).toBeNull();
  });
  it("is lit on every page under /album", async () => {
    for (const at of ["/album", "/album/photos", "/album/people", "/album/a1"]) {
      await mount(at);
      expect(albumRow()?.hasAttribute("data-active"), at).toBe(true);
      await act(async () => root!.unmount());
      container!.remove();
    }
  });
});
