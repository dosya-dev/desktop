import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ active: { id: "ws_1" }, workspaces: [], setActive: () => {}, isLoading: false, isError: false, refetch: () => {} }),
}));
const perms = vi.hoisted(() => ({ create: true, role: "role_member" as string | null }));
vi.mock("@/lib/use-permissions", () => ({
  usePermissions: () => ({ permissions: {}, roleId: perms.role, can: (p: string) => (p === "create_folders" ? perms.create : true) }),
}));
vi.mock("@/components/files/FilePreviewImage", () => ({
  FilePreviewImage: ({ fileId }: { fileId: string }) => <img data-cover={fileId} alt="" />,
}));
const api = vi.hoisted(() => ({ listAlbums: vi.fn(), createAlbum: vi.fn(), listFormerMemberAlbums: vi.fn(), takeoverAlbum: vi.fn() }));
vi.mock("@/lib/album-api", async (orig) => ({ ...(await orig<object>()), listAlbums: api.listAlbums, createAlbum: api.createAlbum, listFormerMemberAlbums: api.listFormerMemberAlbums, takeoverAlbum: api.takeoverAlbum }));

const { AlbumsTab } = await import("./AlbumsTab");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

const mk = (id: string, title: string, layout?: string, extra: Record<string, unknown> = {}) => ({
  id, title, description: null, access: "owner", created_by: "u1", owner_name: null,
  cover: { file_id: `f_${id}` }, count: 3, member_count: 0, is_shared: false, ...extra, from: null, to: null, home_folder_id: null, ...(layout ? { layout } : {}),
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let loc = "";
function Where() { const l = useLocation(); loc = l.pathname + l.search; return null; }

beforeEach(() => {
  perms.create = true; perms.role = "role_member";
  api.listFormerMemberAlbums.mockResolvedValue([{ id: "g1", title: "Orphan", owner_name: "Sam" }]);
  api.takeoverAlbum.mockResolvedValue(undefined);
  api.listAlbums.mockResolvedValue([mk("a1", "Family"), mk("a2", "Greece", "trip"), mk("a3", "Odd", "mystery"), mk("a4", "Year", "story")]);
  api.createAlbum.mockResolvedValue({ id: "new1", title: "x" });
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null; vi.clearAllMocks();
});
const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
async function mount(at = "/album") {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={[at]}><Where /><Routes><Route path="/album" element={<AlbumsTab />} /><Route path="/album/:id" element={<div data-testid="album-page" />} /></Routes></MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
}
const $ = (s: string) => container!.querySelector(s) as HTMLElement | null;
const click = async (el: Element | null) => { await act(async () => { (el as HTMLElement).click(); }); await flush(); };
const chips = () => [...container!.querySelectorAll("[data-kind-chip]")].map((c) => c.textContent);
const cards = () => [...container!.querySelectorAll("[data-album]")].map((c) => c.getAttribute("data-album"));

describe("AlbumsTab", () => {
  it("lists albums with a kind badge, a missing or unknown layout reading as Gallery", async () => {
    await mount();
    expect(container!.textContent).toContain("4 albums");
    expect($('[data-album="a1"] [data-kind-badge]')?.getAttribute("data-kind-badge")).toBe("gallery");
    expect($('[data-album="a2"] [data-kind-badge]')?.textContent).toBe("Trip");
    expect($('[data-album="a3"] [data-kind-badge]')?.getAttribute("data-kind-badge")).toBe("gallery");
    expect($('[data-album="a1"]')?.getAttribute("href")).toBe("/album/a1");
  });

  it("has All, Galleries, Trips, Stories, Boards chips with counts", async () => {
    await mount();
    expect(chips()).toEqual(["All4", "Galleries2", "Trips1", "Stories1", "Boards0"]);
  });

  it("filters by chip and keeps ?kind= in the URL; opens with it set", async () => {
    await mount();
    await click($('[data-kind-chip="trip"]'));
    expect(loc).toBe("/album?kind=trip");
    expect(cards()).toEqual(["a2"]);
    await click($('[data-kind-chip="all"]'));
    expect(loc).toBe("/album");
    expect(cards()).toHaveLength(4);
    act(() => root!.unmount()); container!.remove(); root = null;
    await mount("/album?kind=story");
    expect(cards()).toEqual(["a4"]);
    expect($('[data-kind-chip="story"]')?.getAttribute("aria-pressed")).toBe("true");
  });

  it("an empty kind chip says no albums of that kind, with New album for creators only", async () => {
    await mount("/album?kind=board");
    expect(cards()).toEqual([]);
    expect(document.body.textContent).toContain("No boards yet");
    expect(document.body.textContent).not.toContain("No albums yet");
    expect($("[data-empty-new-album]")).not.toBeNull();
    // One New album: the header's steps aside for the empty state's.
    expect($("[data-new-album]")).toBeNull();
    act(() => root!.unmount()); container!.remove(); root = null;
    perms.create = false;
    await mount("/album?kind=board");
    expect(document.body.textContent).toContain("No boards yet");
    expect($("[data-empty-new-album]")).toBeNull();
  });

  it("a kind with albums keeps the header New album and no empty-state one", async () => {
    await mount("/album?kind=story");
    expect($("[data-new-album]")).not.toBeNull();
    expect($("[data-empty-new-album]")).toBeNull();
  });

  it("hides New album without create_folders", async () => {
    perms.create = false;
    await mount();
    expect($("[data-new-album]")).toBeNull();
  });
});

describe("tabs, Made for you, former members, errors", () => {
  beforeEach(() => {
    api.listAlbums.mockResolvedValue([
      mk("a1", "Mine private"), mk("a2", "Trip shared", "trip", { is_shared: true }),
      mk("a3", "From Sam", "trip", { access: "viewer", owner_name: "Sam" }),
    ]);
  });
  it("All / Shared with me / Only me change the list and the chip counts", async () => {
    await mount();
    expect([...container!.querySelectorAll("[data-album-tab]")].map((c) => c.textContent)).toEqual(["All", "Shared with me", "Only me"]);
    expect(cards()).toEqual(["a1", "a2", "a3"]);
    await click($('[data-album-tab="shared"]'));
    expect(cards()).toEqual(["a3"]);
    expect(chips()).toEqual(["All1", "Galleries0", "Trips1", "Stories0", "Boards0"]);
    await click($('[data-album-tab="mine"]'));
    expect(cards()).toEqual(["a1"]);
    expect(chips()).toEqual(["All1", "Galleries1", "Trips0", "Stories0", "Boards0"]);
  });
  it("Made for you links to the Photos filters", async () => {
    await mount();
    const hrefs = [...container!.querySelectorAll("[data-smart]")].map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual(["/album/photos?filter=favourites", "/album/photos?filter=videos", "/album/photos?filter=live", "/album/photos?filter=screenshots"]);
  });
  it("former members: hidden for a member, shown for an admin, Take over calls the API", async () => {
    await mount();
    expect($("[data-former-members]")).toBeNull();
    act(() => root!.unmount()); container!.remove(); root = null;
    perms.role = "role_admin";
    await mount();
    expect($("[data-former-members]")?.textContent).toContain("Orphan");
    await click($('[data-takeover="g1"]'));
    expect(api.takeoverAlbum).toHaveBeenCalledWith("ws_1", "g1");
  });
  it("shows an error, not 'No albums yet', when the list fails", async () => {
    api.listAlbums.mockRejectedValue(new Error("boom"));
    await mount();
    expect($('[data-testid="albums-error"]')).not.toBeNull();
    expect(container!.textContent).not.toContain("No albums yet");
    // Try again asks again, and a list that comes back replaces the error.
    api.listAlbums.mockResolvedValue([mk("a1", "Family")]);
    const before = api.listAlbums.mock.calls.length;
    await click($("[data-error-retry]"));
    expect(api.listAlbums.mock.calls.length).toBe(before + 1);
    expect($('[data-testid="albums-error"]')).toBeNull();
    expect(cards()).toEqual(["a1"]);
  });
});

describe("New album", () => {
  const open = async () => { await mount(); await click($("[data-new-album]")); };
  const submit = async () => click(document.querySelector("[data-create-album]"));

  it("opens on Gallery", async () => {
    await open();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.querySelector('[role="radio"][aria-checked="true"]')?.getAttribute("data-kind")).toBe("gallery");
    expect(document.querySelector("[data-create-album]")?.textContent).toBe("Create gallery");
    expect((document.querySelector("#new-album-name") as HTMLInputElement).placeholder).toBe("Family 2026");
  });

  it("picking Trip changes the button, placeholder and explanation", async () => {
    await open();
    await click(document.querySelector('[role="radio"][data-kind="trip"]'));
    expect(document.querySelector("[data-create-album]")?.textContent).toBe("Create trip");
    expect((document.querySelector("#new-album-name") as HTMLInputElement).placeholder).toBe("Aegean road trip");
    expect(document.querySelector("[data-kind-more]")?.textContent).toContain("map of where you went");
  });

  it("Create sends the layout and opens the new album", async () => {
    await open();
    await click(document.querySelector('[role="radio"][data-kind="trip"]'));
    const input = document.querySelector("#new-album-name") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, " Crete ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await submit();
    expect(api.createAlbum).toHaveBeenCalledWith("ws_1", { title: "Crete", layout: "trip" });
    expect(loc).toBe("/album/new1");
  });

  it("name + Create untouched sends gallery", async () => {
    await open();
    const input = document.querySelector("#new-album-name") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Holidays");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await submit();
    expect(api.createAlbum).toHaveBeenCalledWith("ws_1", { title: "Holidays", layout: "gallery" });
  });

  it("sends the description only when filled", async () => {
    const type = async (sel: string, v: string) => {
      const el = document.querySelector(sel) as HTMLInputElement | HTMLTextAreaElement;
      await act(async () => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, v);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    await open();
    await type("#new-album-name", "A");
    await type("#new-album-description", " About it ");
    await submit();
    expect(api.createAlbum).toHaveBeenLastCalledWith("ws_1", { title: "A", description: "About it", layout: "gallery" });
    api.createAlbum.mockClear();
    act(() => root!.unmount()); container!.remove(); root = null;
    await open();
    await type("#new-album-name", "B");
    await type("#new-album-description", "   ");
    await submit();
    expect(api.createAlbum).toHaveBeenLastCalledWith("ws_1", { title: "B", layout: "gallery" });
  });

  it("Create is disabled without a name", async () => {
    await open();
    expect((document.querySelector("[data-create-album]") as HTMLButtonElement).disabled).toBe(true);
  });
});
