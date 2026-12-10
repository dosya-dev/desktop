// apps/desktop/src/renderer/components/layout/Sidebar.music.test.tsx
//
// Music in the sidebar: one row in the Files group, right after Album, shown
// only while Music is on in the active workspace (useMusicState() === "on").
// It lands on Listen now and stays lit on every /music page; the pages under
// it are reached through MusicLayout's tab bar. No top-level Music section,
// and in the collapsed rail it is in the Files flyout, with no flyout of its own.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const get = vi.fn();
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  api: { get: (p: string) => get(p), put: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
  apiBase: () => "https://api.test",
}));
const WS1 = { id: "ws_1", name: "Studio", slug: "studio", icon_initials: "S", icon_color: "#0e7490", icon_image_url: null, owner_id: "u1", album_enabled: 1, e2ee_mode: 0 };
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
const narrow = vi.hoisted(() => ({ value: false }));
vi.mock("@/lib/use-narrow-window", () => ({ useNarrowWindow: () => narrow.value }));
vi.mock("@/lib/support-chat/store", () => ({ useSupportChat: (sel: (s: { unread: number }) => unknown) => sel({ unread: 0 }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { Sidebar } = await import("./Sidebar");
const { useMusicPlayer } = await import("@/stores/music-player");

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    getPlatform: async () => "darwin",
    getApiBase: async () => "https://api.test",
  };
});

let root: Root | null = null;
let sidebarRenders = 0;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("dosya_sidebar_files_open", "1");
  music.state = "off";
  narrow.value = false;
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

function Where() {
  return <output data-testid="where">{useLocation().pathname}</output>;
}

async function mount(at = "/dashboard") {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root!.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[at]}>
          <Profiler id="sidebar" onRender={() => { sidebarRenders += 1; }}>
            <Sidebar />
          </Profiler>
          <Where />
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
const musicRow = () => q('[data-testid="nav-files-music"]') as HTMLButtonElement | null;
const filesRowLabels = () =>
  [...container!.querySelectorAll<HTMLButtonElement>('nav button[data-testid^="nav-files-"]')]
    .filter((b) => b.dataset.testid !== "nav-files-toggle")
    .map((b) => b.querySelector("span.truncate")?.textContent?.trim());

describe("Sidebar Music row", () => {
  it("is absent until Music is on, then sits in Files right after Album", async () => {
    for (const state of ["off", "loading"] as const) {
      music.state = state;
      await mount();
      expect(musicRow(), state).toBeNull();
      await unmount();
    }

    music.state = "on";
    await mount();
    expect(musicRow()).not.toBeNull();
    expect(musicRow()!.textContent?.trim()).toBe("Music");
    // Inside the Files tree, not a section of its own.
    expect(musicRow()!.closest(".border-s")).not.toBeNull();
    const labels = filesRowLabels();
    expect(labels).toContain("Album");
    expect(labels[labels.indexOf("Album") + 1]).toBe("Music");
  });

  it("has no top-level Music section, chevron or flyout", async () => {
    music.state = "on";
    await mount();
    expect(q('[data-testid="nav-music"]')).toBeNull();
    expect(q('[data-testid="nav-music-toggle"]')).toBeNull();
    expect(container!.querySelectorAll('[data-testid^="nav-music-"]')).toHaveLength(0);
    // Shared is followed straight by Vault in the main group now.
    const order = [...container!.querySelectorAll<HTMLElement>('nav [data-testid="nav-shared"], nav [data-testid="nav-vault"]')]
      .map((el) => el.dataset.testid);
    expect(order).toEqual(["nav-shared", "nav-vault"]);
  });

  it("goes to Listen now", async () => {
    music.state = "on";
    await mount();
    await act(async () => { musicRow()!.click(); });
    expect(q('[data-testid="where"]')!.textContent).toBe("/music/listen");
  });

  it("is lit on every /music page, and lights Files once the tree is shut", async () => {
    music.state = "on";
    for (const at of ["/music/listen", "/music/albums", "/music/lists/l1", "/music/offline"]) {
      await mount(at);
      expect(musicRow()!.hasAttribute("data-active"), at).toBe(true);
      await unmount();
    }
    await mount("/music/albums");
    await act(async () => { (q('[data-testid="nav-files-toggle"]') as HTMLButtonElement).click(); });
    expect(musicRow()).toBeNull();
    expect(q('[data-testid="nav-files"]')!.parentElement!.hasAttribute("data-active")).toBe(true);
  });

  it("is in the Files flyout when the rail is collapsed", async () => {
    music.state = "on";
    narrow.value = true;
    await mount();
    await act(async () => { (q('[data-testid="nav-files"]') as HTMLButtonElement).click(); });
    const flyout = q('[data-testid="nav-files-flyout"]');
    expect(flyout).not.toBeNull();
    expect(flyout!.querySelector('[data-testid="nav-files-music"]')).not.toBeNull();
    expect(q('[data-testid="nav-music-flyout"]')).toBeNull();
  });

  // The now-playing equaliser at the inline end of the Music row, and of the
  // Files row while the tree is shut.
  describe("now playing", () => {
    const track = { fileId: "f1", name: "a.mp3", title: "Song", artist: "A", durationMs: 1000, listId: null } as never;
    afterEach(() => {
      useMusicPlayer.setState({ queue: [], index: 0, playing: false, position: 0 });
      document.documentElement.removeAttribute("dir");
    });
    const bars = (el: HTMLElement | null) => el?.querySelector<HTMLElement>('[data-testid="now-playing-bars"]') ?? null;

    it("is absent with nothing loaded, bouncing while playing, still while paused", async () => {
      music.state = "on";
      await mount();
      expect(bars(musicRow())).toBeNull();
      await act(async () => { useMusicPlayer.setState({ queue: [track], index: 0, playing: true }); });
      expect(bars(musicRow())!.dataset.state).toBe("playing");
      expect(musicRow()!.querySelector(".sr-only")!.textContent).toBe("Playing");
      await act(async () => { useMusicPlayer.setState({ playing: false }); });
      expect(bars(musicRow())!.dataset.state).toBe("paused");
      expect(musicRow()!.textContent!.trim()).toBe("Music");
      // Only one equaliser while the tree is open: Files carries none.
      expect(bars(q('[data-testid="nav-files"]'))).toBeNull();
    });

    it("sits after the label at the inline end, with logical classes only, in RTL too", async () => {
      document.documentElement.setAttribute("dir", "rtl");
      music.state = "on";
      useMusicPlayer.setState({ queue: [track], index: 0, playing: true });
      await mount();
      const row = musicRow()!;
      expect(row.lastElementChild).toBe(bars(row));
      expect(row.querySelector("span.truncate")!.className).toContain("flex-1");
      const classes = [row, ...row.querySelectorAll("*")].map((el) => el.getAttribute("class") ?? "").join(" ");
      expect(classes).not.toMatch(/(^|\s)(left|right|ml|mr|pl|pr)-/);
    });

    it("moves to the Files row while the tree is shut, and only while Music shows", async () => {
      music.state = "on";
      useMusicPlayer.setState({ queue: [track], index: 0, playing: true });
      await mount();
      await act(async () => { (q('[data-testid="nav-files-toggle"]') as HTMLButtonElement).click(); });
      const files = q('[data-testid="nav-files"]')!;
      expect(bars(files)!.dataset.state).toBe("playing");
      expect(files.lastElementChild).toBe(bars(files));
      await unmount();

      music.state = "off";
      localStorage.setItem("dosya_sidebar_files_open", "0");
      await mount();
      expect(bars(q('[data-testid="nav-files"]'))).toBeNull();
    });

    it("rides in the Files flyout when the rail is collapsed, not on the rail icon", async () => {
      music.state = "on";
      narrow.value = true;
      useMusicPlayer.setState({ queue: [track], index: 0, playing: true });
      await mount();
      expect(bars(q('[data-testid="nav-files"]'))).toBeNull();
      await act(async () => { (q('[data-testid="nav-files"]') as HTMLButtonElement).click(); });
      const flyoutMusic = q('[data-testid="nav-files-flyout"] [data-testid="nav-files-music"]');
      expect(bars(flyoutMusic)!.dataset.state).toBe("playing");
    });

    it("does not re-render the sidebar on playback time updates", async () => {
      music.state = "on";
      useMusicPlayer.setState({ queue: [track], index: 0, playing: true });
      await mount();
      const before = sidebarRenders;
      await act(async () => {
        for (let i = 1; i <= 50; i++) useMusicPlayer.setState({ position: i, duration: 100 });
      });
      expect(sidebarRenders).toBe(before);
    });
  });
});
