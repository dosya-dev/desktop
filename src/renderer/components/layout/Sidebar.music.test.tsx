// apps/desktop/src/renderer/components/layout/Sidebar.music.test.tsx
//
// The Music section of the sidebar: after Shared, hidden until Music is on in
// the active workspace (useMusicState() === "on"), with six children (Listen
// now, Playlists, Albums, Artists, Songs, On this Mac) behind a chevron whose
// open state is remembered in dosya_sidebar_music_open, like Files.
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
const WS1 = { id: "ws_1", name: "Studio", slug: "studio", icon_initials: "S", icon_color: "#0e7490", icon_image_url: null, owner_id: "u1" };
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ workspaces: [WS1], active: WS1, setActive: () => {}, isLoading: false, isError: false, refetch: () => {} }),
  onWorkspaceChange: () => () => {},
  getActiveWorkspaceId: () => "ws_1",
}));
vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ user: { id: "u1", name: "Alex Walker", email: "alex@example.com", avatar_url: null }, logout: () => {} }),
}));
vi.mock("@/lib/use-permissions", () => ({
  usePermissions: () => ({
    permissions: { access_files: true, access_shared: true },
    can: () => true,
    userId: "u1", roleId: "r1", roleName: null, rootFolderId: null, rootFolderName: null,
  }),
}));
const music = vi.hoisted(() => ({ state: "off" as "loading" | "on" | "off" }));
vi.mock("@/lib/use-music-enabled", () => ({
  useMusicState: () => music.state,
  useMusicEnabled: () => music.state === "on",
}));
vi.mock("@/lib/use-narrow-window", () => ({ useNarrowWindow: () => false }));
vi.mock("@/lib/support-chat/store", () => ({ useSupportChat: (sel: (s: { unread: number }) => unknown) => sel({ unread: 0 }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { Sidebar } = await import("./Sidebar");

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    getPlatform: async () => "darwin",
    getApiBase: async () => "https://api.test",
  };
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  localStorage.clear();
  music.state = "off";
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
});

const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

async function mount(at = "/dashboard") {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root!.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[at]}>
          <Sidebar />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
}
async function unmount() {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
}

const q = (sel: string) => container!.querySelector<HTMLElement>(sel);
const musicRow = () => q('[data-testid="nav-music"]');
const toggle = () => q('[data-testid="nav-music-toggle"]') as HTMLButtonElement | null;
const childIds = () =>
  [...container!.querySelectorAll<HTMLElement>('nav [data-testid^="nav-music-"]')]
    .map((b) => b.dataset.testid!)
    .filter((id) => id !== "nav-music-toggle");

describe("Sidebar Music section", () => {
  it("music section hidden until enabled, then lists six children", async () => {
    localStorage.setItem("dosya_sidebar_music_open", "1");
    for (const state of ["off", "loading"] as const) {
      music.state = state;
      await mount();
      expect(musicRow(), state).toBeNull();
      expect(childIds(), state).toEqual([]);
      await unmount();
    }

    music.state = "on";
    await mount();
    expect(musicRow()).not.toBeNull();
    expect(childIds()).toEqual([
      "nav-music-listen",
      "nav-music-playlists",
      "nav-music-albums",
      "nav-music-artists",
      "nav-music-songs",
      "nav-music-offline",
    ]);
    const labels = childIds().map((id) => q(`[data-testid="${id}"]`)!.textContent?.trim());
    expect(labels).toEqual(["Listen now", "Playlists", "Albums", "Artists", "Songs", "On this Mac"]);

    // Music sits right after Shared in the main group.
    const order = [...container!.querySelectorAll<HTMLElement>('nav [data-testid="nav-shared"], nav [data-testid="nav-music"], nav [data-testid="nav-vault"]')]
      .map((el) => el.dataset.testid);
    expect(order).toEqual(["nav-shared", "nav-music", "nav-vault"]);
  });

  it("open state persists in dosya_sidebar_music_open", async () => {
    music.state = "on";
    await mount();
    // Shut on first run.
    expect(toggle()!.getAttribute("aria-expanded")).toBe("false");
    expect(childIds()).toEqual([]);

    await act(async () => { toggle()!.click(); });
    expect(toggle()!.getAttribute("aria-expanded")).toBe("true");
    expect(localStorage.getItem("dosya_sidebar_music_open")).toBe("1");
    expect(childIds()).toHaveLength(6);

    // A fresh sidebar (a reload) opens the way it was left.
    await unmount();
    await mount();
    expect(toggle()!.getAttribute("aria-expanded")).toBe("true");
    expect(childIds()).toHaveLength(6);

    await act(async () => { toggle()!.click(); });
    expect(localStorage.getItem("dosya_sidebar_music_open")).toBe("0");
    expect(childIds()).toEqual([]);
  });

  it("lights the child for the page on screen, and the parent once the tree is shut", async () => {
    music.state = "on";
    localStorage.setItem("dosya_sidebar_music_open", "1");
    await mount("/music/lists/l1");
    expect(q('[data-testid="nav-music-playlists"]')!.hasAttribute("data-active")).toBe(true);
    await act(async () => { toggle()!.click(); });
    expect(musicRow()!.parentElement!.hasAttribute("data-active")).toBe(true);
  });
});
