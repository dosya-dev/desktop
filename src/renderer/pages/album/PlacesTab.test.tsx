import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ active: { id: "ws_1" }, workspaces: [], setActive: () => {}, isLoading: false, isError: false, refetch: () => {} }),
}));
vi.mock("@/components/files/FilePreviewImage", () => ({
  FilePreviewImage: ({ fileId }: { fileId: string }) => <img data-cover={fileId} alt="" />,
}));
vi.mock("@/components/album/TripMiniMap", () => ({
  TripMiniMap: ({ stops }: { stops: { name: string }[] }) => <div data-testid="mini-map">{stops.map((s) => s.name).join(">")}</div>,
}));
const api = vi.hoisted(() => ({ listPlaceTrips: vi.fn() }));
vi.mock("@/lib/album-api", async (orig) => ({ ...(await orig<object>()), listPlaceTrips: api.listPlaceTrips }));

const { PlacesTab } = await import("./PlacesTab");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

const trip = (id: string, from: string, to: string, over: Record<string, unknown> = {}) => ({
  id, from: 1, to: 2, from_day: from, to_day: to, count: 12, title_places: ["Kaş", "Kalkan", "Fethiye"], extra_places: 2,
  cover_file_ids: ["c1", "c2"], places: [{ key: "kas", name: "Kaş" }],
  stops: [{ key: "kas", name: "Kaş", count: 5, latitude: 36.2, longitude: 29.6 }, { key: "fe", name: "Fethiye", count: 7, latitude: 36.6, longitude: 29.1 }],
  ...over,
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let loc = "";
function Where() { const l = useLocation(); loc = l.pathname; return null; }

beforeEach(() => {
  api.listPlaceTrips.mockResolvedValue({
    trips: [trip("300-400", "2025-07-12", "2025-07-20"), trip("100-200", "2025-01-02", "2025-01-03", { title_places: ["unknown-name"], extra_places: 0, places: [{ key: "unknown", name: "unknown-name" }], cover_file_ids: [], stops: [] })],
    truncated: false,
  });
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null; vi.clearAllMocks();
});
const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
async function mount() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={["/album/places"]}><Where /><Routes><Route path="/album/places" element={<PlacesTab />} /><Route path="/album/places/:tripId" element={<div data-testid="trip-page" />} /></Routes></MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
}
const all = (s: string) => [...container!.querySelectorAll<HTMLElement>(s)];

describe("PlacesTab", () => {
  it("draws one card per trip in the order the server sends (newest first) with title, range, count and corner map", async () => {
    await mount();
    const cards = all("[data-trip]");
    expect(cards.map((c) => c.dataset.trip)).toEqual(["300-400", "100-200"]);
    expect(cards[0].textContent).toContain("Kaş · Kalkan · Fethiye +2");
    expect(cards[0].textContent!.replace(/\s/g, " ")).toContain("Jul 12 – 20, 2025");
    expect(cards[0].textContent).toContain("12");
    expect(cards[0].querySelector("[data-testid=mini-map]")?.textContent).toBe("Kaş>Fethiye");
    expect(cards[0].querySelectorAll("[data-cover]").length).toBe(2);
    expect(container!.textContent).toContain("2 trips");
  });

  it("names the unnamed place in the app language", async () => {
    await mount();
    expect(all("[data-trip]")[1].textContent).toContain("Unnamed place");
    expect(all("[data-trip]")[1].textContent).not.toContain("unknown-name");
  });

  it("a card opens its trip", async () => {
    await mount();
    act(() => all("[data-trip]")[0].click());
    await flush();
    expect(loc).toBe("/album/places/300-400");
  });

  it("shows the newest-20,000 line only when truncated", async () => {
    await mount();
    expect(container!.querySelector("[data-places-truncated]")).toBeNull();
    act(() => root!.unmount()); container!.remove();
    api.listPlaceTrips.mockResolvedValue({ trips: [trip("1-2", "2025-07-12", "2025-07-20")], truncated: true });
    await mount();
    expect(container!.querySelector("[data-places-truncated]")?.textContent).toContain("20,000");
  });

  it("shows the empty state, and an error with Try again", async () => {
    api.listPlaceTrips.mockResolvedValue({ trips: [], truncated: false });
    await mount();
    expect(container!.textContent).toContain("No trips yet");
    expect(container!.textContent).toContain("Photos and videos with a location show up here");
    act(() => root!.unmount()); container!.remove();
    api.listPlaceTrips.mockRejectedValue(new Error("boom"));
    await mount();
    expect(container!.querySelector("[role=alert]")).not.toBeNull();
    expect(container!.textContent).toContain("Try again");
  });
});
