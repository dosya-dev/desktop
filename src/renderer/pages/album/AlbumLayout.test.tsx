import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const BASE = { id: "ws_1", name: "Family", slug: "f", icon_initials: "F", icon_color: "#000", owner_id: "u1" };
const wsState = vi.hoisted(() => ({ active: null as unknown as Record<string, unknown> }));
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ workspaces: [wsState.active], active: wsState.active, setActive: () => {}, isLoading: false, isError: false, refetch: () => {} }),
}));
const perms = vi.hoisted(() => ({ value: { access_album: true } as Record<string, boolean> | undefined }));
vi.mock("@/lib/use-permissions", () => ({
  usePermissions: () => ({
    permissions: perms.value,
    can: (p: string) => (perms.value ? perms.value[p] ?? false : true),
  }),
}));
vi.mock("@/pages/PersonasPage", () => ({ PersonasPage: () => <div data-testid="personas-body" /> }));

const { AlbumRoutes } = await import("./AlbumLayout");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let loc = "";
function Where() { loc = useLocation().pathname; return null; }

beforeEach(() => {
  wsState.active = { ...BASE, album_enabled: 1, e2ee_mode: 0 };
  perms.value = { access_album: true };
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
});

const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const tree = (at: string) => (
  <QueryClientProvider client={new QueryClient()}>
    <MemoryRouter initialEntries={[at]}><Where /><Routes><Route path="/album/*" element={<AlbumRoutes />} /></Routes></MemoryRouter>
  </QueryClientProvider>
);
async function mount(at: string) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(tree(at)); });
  await flush();
  return at;
}
const current = () => container!.querySelector('nav[data-album-tabs] a[aria-current="page"]')?.textContent;
const tabNames = () => [...container!.querySelectorAll("nav[data-album-tabs] a")].map((a) => a.textContent);

describe("AlbumLayout", () => {
  it("shows the five tabs in order", async () => {
    await mount("/album");
    expect(tabNames()).toEqual(["Albums", "Photos", "People", "Places", "Archive"]);
  });
  it.each([
    ["/album", "Albums"], ["/album/a1", "Albums"], ["/album/photos", "Photos"], ["/album/people", "People"],
    ["/album/places", "Places"], ["/album/places/t1", "Places"], ["/album/archive", "Archive"],
    ["/album/search/place/123", "Photos"], ["/album/photos/memories", "Photos"],
  ])("lights the right tab on %s", async (at, label) => {
    await mount(at);
    expect(current()).toBe(label);
  });
  it("/album/photos/memories is the Memories settings page, and goes back to Photos while Memories are off", async () => {
    wsState.active = { ...BASE, album_enabled: 1, album_memories_enabled: 1, e2ee_mode: 0 };
    await mount("/album/photos/memories");
    expect(container!.querySelector("h1")?.textContent).toBe("Memories settings");
    act(() => root!.unmount()); root = null; container?.remove();
    wsState.active = { ...BASE, album_enabled: 1, album_memories_enabled: 0, e2ee_mode: 0 };
    await mount("/album/photos/memories");
    expect(loc).toBe("/album/photos");
  });
  it("renders Personas in the People tab", async () => {
    await mount("/album/people");
    expect(container!.querySelector('[data-testid="personas-body"]')).not.toBeNull();
  });
  it("switches tabs by clicking", async () => {
    await mount("/album");
    await act(async () => { [...container!.querySelectorAll<HTMLAnchorElement>("nav[data-album-tabs] a")][1].click(); });
    await flush();
    expect(loc).toBe("/album/photos");
    expect(current()).toBe("Photos");
  });
  it("says Album is not available when it is off", async () => {
    wsState.active = { ...BASE, album_enabled: 0 };
    await mount("/album");
    expect(container!.textContent).toContain("Album is not available in this workspace");
    expect(tabNames()).toEqual([]);
  });
  it("says so without access_album, on a deep link too", async () => {
    perms.value = { access_album: false };
    await mount("/album/a1");
    expect(container!.textContent).toContain("Album is not available in this workspace");
  });
  it("leaves a search place page for Photos when the workspace switches", async () => {
    await mount("/album/search/place/123");
    wsState.active = { ...BASE, id: "ws_2", album_enabled: 1, e2ee_mode: 0 };
    await act(async () => { root!.render(tree("/album/search/place/123")); });
    await flush();
    expect(loc).toBe("/album/photos");
  });
  it("leaves /album/:id for /album when the workspace switches", async () => {
    await mount("/album/a1");
    wsState.active = { ...BASE, id: "ws_2", album_enabled: 1, e2ee_mode: 0 };
    await act(async () => { root!.render(tree("/album/a1")); });
    await flush();
    expect(loc).toBe("/album");
  });
});
