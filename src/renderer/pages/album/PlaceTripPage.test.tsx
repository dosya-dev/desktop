import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiError } from "@/lib/api-client";

vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ active: { id: "ws_1" }, workspaces: [], setActive: () => {}, isLoading: false, isError: false, refetch: () => {} }),
}));
vi.mock("@/lib/use-permissions", () => ({
  usePermissions: () => ({ permissions: {}, roleId: "role_member", can: () => true, userId: "u1" }),
}));
vi.mock("@/components/files/VideoPoster", () => ({ VideoPoster: () => null }));
vi.mock("@/components/files/FilePreviewImage", () => ({
  FilePreviewImage: ({ fileId }: { fileId: string }) => <img data-cover={fileId} alt="" />,
}));
vi.mock("@/components/files/FileViewer", () => ({
  FileViewer: ({ file, files }: { file: { id: string }; files: { id: string }[] }) => <div data-testid="viewer">{file.id}|{files.map((f) => f.id).join(",")}</div>,
}));
vi.mock("@/components/album/TripRouteMap", () => ({
  TripRouteMap: (p: { stops: { name: string }[] }) => <div data-testid="route-map">{p.stops.map((s) => s.name).join(" > ")}</div>,
}));
const api = vi.hoisted(() => ({ getPlaceTrip: vi.fn() }));
vi.mock("@/lib/album-api", async (orig) => ({ ...(await orig<object>()), getPlaceTrip: api.getPlaceTrip }));

const { PlaceTripPage } = await import("./PlaceTripPage");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

const utc = (s: string) => Math.floor(Date.parse(`${s}T12:00:00Z`) / 1000);
const photo = (id: string, day: string, lock: string | null = null) => ({
  id, name: `${id}.jpg`, size_bytes: 1000, mime_type: "image/jpeg", folder_id: "fo_1", created_at: utc(day), updated_at: utc(day),
  current_version: 1, lock_mode: lock, taken_at: utc(day), taken_is_wall_clock: true,
});
const section = (key: string, name: string, lat: number, lon: number, from: string, to: string, items: unknown[]) => ({
  key, name, country_code: "TR", country: "Turkey", latitude: lat, longitude: lon, from: 1, to: 2, from_day: from, to_day: to, count: items.length, items,
});
const detail = (sections: unknown[]) => ({
  trip: { id: "300-400", from: 1, to: 2, from_day: "2025-07-12", to_day: "2025-07-20", count: 3, title_places: ["Kaş", "Fethiye"], extra_places: 0, cover_file_ids: [], places: [], stops: [] },
  sections,
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
beforeEach(() => {
  api.getPlaceTrip.mockResolvedValue(detail([
    section("kas", "Kaş", 36.2, 29.6, "2025-07-12", "2025-07-15", [photo("a", "2025-07-12"), photo("b", "2025-07-15")]),
    section("fe", "Fethiye", 36.6, 29.1, "2025-07-20", "2025-07-20", [photo("c", "2025-07-20")]),
  ]));
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null; vi.clearAllMocks(); document.body.innerHTML = "";
});
const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
async function mount(id = "300-400") {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={[`/album/places/${id}`]}><Routes><Route path="/album/places/:tripId" element={<PlaceTripPage />} /></Routes></MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
}
const q = (s: string) => container!.querySelector<HTMLElement>(s);

describe("PlaceTripPage", () => {
  it("shows title, dates, the route map and numbered sections", async () => {
    await mount();
    expect(q("h1")?.textContent).toBe("Kaş · Fethiye");
    expect(container!.textContent!.replace(/\s/g, " ")).toContain("Jul 12 – 20, 2025");
    expect(q("[data-testid=route-map]")?.textContent).toBe("Kaş > Fethiye");
    const heads = [...container!.querySelectorAll("[data-place-section] h2")].map((h) => ({ m: h.querySelector("[data-marker]")?.textContent, t: h.textContent }));
    expect(heads.map((h) => h.m)).toEqual(["1", "2"]);
    expect(heads[0].t).toContain("Kaş");
    expect(heads[0].t!.replace(/\s/g, " ")).toContain("Jul 12 – 15");
  });

  it("opens the viewer walking the whole trip, but not a locked photo", async () => {
    api.getPlaceTrip.mockResolvedValue(detail([
      section("kas", "Kaş", 36.2, 29.6, "2025-07-12", "2025-07-15", [photo("a", "2025-07-12"), photo("l", "2025-07-13", "full_lock")]),
      section("fe", "Fethiye", 36.6, 29.1, "2025-07-20", "2025-07-20", [photo("c", "2025-07-20")]),
    ]));
    await mount();
    act(() => q("[data-testid='photo-l']")?.click());
    expect(q("[data-testid=viewer]")).toBeNull();
    const tile = q("[data-testid='photo-c']");
    expect(tile).not.toBeNull();
    act(() => tile!.click());
    await flush();
    expect(q("[data-testid=viewer]")?.textContent).toBe("c|a,c");
  });

  it("says this trip is no longer here for an unknown trip id (404)", async () => {
    api.getPlaceTrip.mockRejectedValue(new ApiError("not found", 404, { error: "not_found" }));
    await mount("999-999");
    expect(container!.textContent).toContain("This trip is no longer here");
    expect(q("[role=alert]")).toBeNull();
  });

  it("says so when the trip has no sections left", async () => {
    api.getPlaceTrip.mockResolvedValue(detail([]));
    await mount();
    expect(container!.textContent).toContain("This trip is no longer here");
  });

  it("says Album is not available on album_not_enabled", async () => {
    api.getPlaceTrip.mockRejectedValue(new ApiError("off", 404, { error: "album_not_enabled" }));
    await mount();
    expect(container!.textContent).toContain("Album is not available in this workspace");
    expect(container!.textContent).not.toContain("no longer here");
  });

  it("shows an error with Try again on other failures", async () => {
    api.getPlaceTrip.mockRejectedValue(new ApiError("boom", 500, {}));
    await mount();
    expect(q("[role=alert]")).not.toBeNull();
    expect(container!.textContent).toContain("Try again");
  });
});
