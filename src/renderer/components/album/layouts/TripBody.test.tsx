import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() }));
vi.mock("@/lib/api-client", () => ({ api, apiBase: () => "https://api.test", ApiError: class extends Error {} }));
vi.mock("@/lib/workspace-context", () => ({ useWorkspace: () => ({ active: { id: "ws_1" } }) }));
vi.mock("@/components/files/VideoPoster", () => ({ VideoPoster: () => null }));
vi.mock("@/components/files/FilePreviewImage", () => ({ FilePreviewImage: (p: { fileId: string }) => <span data-testid={`img-${p.fileId}`} /> }));
// jsdom has no WebGL: the map is a stand-in that shows the stops it was given.
vi.mock("@/components/album/TripRouteMap", () => ({
  TripRouteMap: (p: { stops: { name: string }[] }) => <div data-testid="route-map">{p.stops.map((s) => s.name).join(" > ")}</div>,
}));

const { TripBody } = await import("./TripBody");
type Props = import("./types").AlbumBodyProps;

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

const utc = (s: string) => Math.floor(Date.parse(`${s}T12:00:00Z`) / 1000);
const photo = (id: string, day: string, lock: string | null = null) => ({
  id, name: `${id}.jpg`, size_bytes: 1000, mime_type: "image/jpeg", folder_id: "fo_1", created_at: utc(day), updated_at: utc(day),
  current_version: 1, lock_mode: lock, taken_at: utc(day), taken_is_wall_clock: true,
});
const section = (key: string, name: string, lat: number, lon: number, from: string, to: string, items: unknown[]) => ({
  key, name, country_code: "TR", country: "Turkey", latitude: lat, longitude: lon, from_day: from, to_day: to, count: items.length, items,
});
const SECTIONS = [
  section("kas", "Kaş", 36.2, 29.6, "2025-07-12", "2025-07-15", [photo("a", "2025-07-12"), photo("b", "2025-07-15")]),
  section("fethiye", "Fethiye", 36.6, 29.1, "2025-07-20", "2025-07-20", [photo("c", "2025-07-20")]),
];

let places: { sections: unknown[]; no_location: unknown[]; truncated?: boolean };
let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  places = { sections: SECTIONS, no_location: [photo("n1", "2025-06-01")] };
  api.get.mockReset();
  api.get.mockImplementation(async (p: string) => {
    if (p.startsWith("/api/albums/alb_1/places?")) return { ok: true, ...places };
    return { ok: true };
  });
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
  document.body.innerHTML = "";
});

const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

async function mount(over: Partial<Props> = {}) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const props: Props = {
    albumId: "alb_1", items: {} as Props["items"], selected: new Set(), selectable: true, favourites: new Set(), activeId: null,
    onOpen: vi.fn(), onToggleSelect: vi.fn(), onSelectMany: vi.fn(), onFavourite: vi.fn(), onContextMenu: vi.fn(), ...over,
  };
  await act(async () => {
    root!.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter><TripBody {...props} /></MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
  return props;
}

const q = (s: string) => document.body.querySelector<HTMLElement>(s);
const headings = () => [...document.body.querySelectorAll("[data-trip-section] h2")].map((h) => ({
  text: h.textContent, marker: h.querySelector("[data-marker]")?.textContent ?? null,
}));
const reported = (fn: ReturnType<typeof vi.fn>) => (fn.mock.calls.at(-1)![0] as { id: string }[]).map((f) => f.id);

describe("TripBody", () => {
  it("draws the route map with stops in route order, numbered sections, then No location last", async () => {
    const onFilesChange = vi.fn();
    await mount({ onFilesChange });
    expect(api.get.mock.calls[0][0]).toMatch(/^\/api\/albums\/alb_1\/places\?.*workspace_id=ws_1/);
    expect(q('[data-testid="route-map"]')!.textContent).toBe("Kaş > Fethiye");
    const hs = headings();
    expect(hs).toHaveLength(3);
    expect(hs[0]).toMatchObject({ marker: "1" });
    expect(hs[0].text).toContain("Kaş");
    expect(hs[0].text).toContain("Jul 12");
    expect(hs[1]).toMatchObject({ marker: "2" });
    expect(hs[1].text).toContain("Fethiye");
    expect(hs[2]).toEqual({ text: "No location1 photo", marker: null });
    expect(q('[data-trip-section="no-location"] [data-testid="photo-n1"]')).not.toBeNull();
    // What the viewer and the menu walk: places in route order, then no-location.
    expect(reported(onFilesChange)).toEqual(["a", "b", "c", "n1"]);
  });

  it("with no geotagged photo: no map, every photo under No location, nothing dropped", async () => {
    places = { sections: [], no_location: [photo("n1", "2025-06-01"), photo("n2", "2025-06-02")] };
    const onFilesChange = vi.fn();
    await mount({ onFilesChange });
    expect(q('[data-testid="route-map"]')).toBeNull();
    expect(headings()).toEqual([{ text: "No location2 photos", marker: null }]);
    expect(q('[data-testid="photo-n1"]')).not.toBeNull();
    expect(q('[data-testid="photo-n2"]')).not.toBeNull();
    expect(reported(onFilesChange)).toEqual(["n1", "n2"]);
  });

  it("numbers only when every place is on the map", async () => {
    places = { sections: [SECTIONS[0], { ...SECTIONS[1], latitude: null, longitude: null }], no_location: [] };
    await mount();
    expect(q('[data-testid="route-map"]')).toBeNull();
    expect(headings().map((h) => h.marker)).toEqual([null, null]);
  });

  it("a locked photo is never on the map: it moves to No location and its place is no stop", async () => {
    places = {
      sections: [SECTIONS[0], section("secret", "Secret cove", 36.9, 30.7, "2025-07-22", "2025-07-22", [photo("L", "2025-07-22", "full_lock")])],
      no_location: [photo("n1", "2025-06-01")],
    };
    const onFilesChange = vi.fn();
    await mount({ onFilesChange });
    expect(q('[data-testid="route-map"]')!.textContent).toBe("Kaş");
    expect(document.body.textContent).not.toContain("Secret cove");
    expect(q('[data-trip-section="no-location"] [data-testid="photo-L"]')).not.toBeNull();
    expect(reported(onFilesChange)).toEqual(["a", "b", "n1", "L"]);
  });

  it("shows no No location heading when every photo has a place", async () => {
    places = { sections: SECTIONS, no_location: [] };
    await mount();
    expect(headings().map((h) => h.marker)).toEqual(["1", "2"]);
    expect(q('[data-trip-section="no-location"]')).toBeNull();
  });

  it("tiles open, select, favourite and open the menu through the page's handlers", async () => {
    const p = await mount();
    const tile = q('[data-testid="photo-a"]')!;
    await act(async () => { tile.click(); });
    expect(p.onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "a" }));
    await act(async () => { tile.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true })); });
    expect(p.onToggleSelect).toHaveBeenCalledWith("a");
    await act(async () => { tile.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })); });
    expect(p.onContextMenu).toHaveBeenCalled();
  });

  it("a viewer gets no checkboxes", async () => {
    await mount({ selectable: false });
    expect(q('[data-testid="photo-a"] input[type="checkbox"]')).toBeNull();
  });

  it("says when only the newest photos were grouped", async () => {
    places = { ...places, truncated: true };
    await mount();
    expect(q("[data-trip-truncated]")!.textContent).toContain("20,000");
  });

  it("an empty album shows the empty state", async () => {
    places = { sections: [], no_location: [] };
    await mount();
    expect(q("[data-trip-section]")).toBeNull();
    expect(q('[data-testid="route-map"]')).toBeNull();
    expect(q("[data-album-empty]")).not.toBeNull();
  });
});
