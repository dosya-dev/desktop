// Ported from apps/web/src/components/album/memories/memories-strip.test.tsx.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const apiMock = vi.fn();
vi.mock("@/lib/api-client", async (orig) => {
  const actual = await orig<typeof import("@/lib/api-client")>();
  const verb = (method: string) => (path: string, body?: unknown) => apiMock(path, method, body);
  return {
    ...actual,
    apiBase: () => "https://api.test",
    api: { get: (path: string) => apiMock(path, "GET", undefined), post: verb("POST"), put: verb("PUT"), patch: verb("PATCH"), delete: verb("DELETE") },
  };
});
vi.mock("@/components/files/FilePreviewImage", () => ({ FilePreviewImage: (p: { fileId: string }) => <img data-preview={p.fileId} alt="" /> }));
vi.mock("@/components/personas/PeopleChips", () => ({ PeopleChips: () => null }));

const { MemoriesStrip } = await import("./MemoriesStrip");
const { ApiError } = await import("@/lib/api-client");

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

const CARDS = [
  { key: "otd:2023-12-09", kind: "on_this_day", title_parts: { years_ago: 3, window: "day" }, from: 1, to: 2, count: 3, cover_file_id: "c1", years_ago: 3 },
  { key: "trip:1749722400-1749895200", kind: "trip_anniversary", title_parts: { years_ago: 1, places: ["Kaş"] }, from: 1, to: 2, count: 9, cover_file_id: "c2", years_ago: 1 },
];
const ITEM = {
  id: "p1", name: "p1.jpg", size_bytes: 1, mime_type: "image/jpeg", extension: "jpg", region: "eu", folder_id: null, created_at: 1, updated_at: 1,
  current_version: 1, lock_mode: "none", is_hidden: 0, uploader_name: null, share_count: 0, comment_count: 0, taken_at: 1,
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let answer: unknown;

beforeEach(() => {
  answer = { ok: true, memories_off: false, cards: CARDS };
  apiMock.mockReset();
  apiMock.mockImplementation((p: string) => {
    if (p.startsWith("/api/albums/memories/items")) return Promise.resolve({ ok: true, card: CARDS[0], items: [ITEM] });
    if (p.startsWith("/api/albums/memories")) return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    return Promise.resolve({ ok: true, versions: [] });
  });
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
});

const flush = async () => {
  for (let i = 0; i < 4; i++) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
};

async function mount() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root!.render(<QueryClientProvider client={qc}><MemoryRouter><MemoriesStrip wsId="ws_1" /></MemoryRouter></QueryClientProvider>);
  });
  await flush();
}

const strip = () => document.querySelector('[data-testid="memories-strip"]');

describe("MemoriesStrip", () => {
  it("asks for the cards with this device zone and local date", async () => {
    await mount();
    const path = apiMock.mock.calls.map((c) => c[0] as string).find((p) => p.startsWith("/api/albums/memories?"))!;
    const q = new URLSearchParams(path.split("?")[1]);
    expect(q.get("workspace_id")).toBe("ws_1");
    expect(q.get("tz_offset")).toBe(String(-new Date().getTimezoneOffset()));
    const d = new Date();
    expect(q.get("date")).toBe(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`);
  });

  it("shows one titled card per memory, labelled for screen readers, with its cover", async () => {
    await mount();
    expect(strip()).not.toBeNull();
    const buttons = [...document.querySelectorAll<HTMLButtonElement>("[data-memory-key]")];
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual(["Open memory 3 years ago", "Open memory Kaş, 1 year ago"]);
    expect(buttons[0].querySelector("[data-preview]")?.getAttribute("data-preview")).toBe("c1");
  });

  it("a failed read shows a compact 'We couldn't load memories' with Try again, which asks again", async () => {
    answer = new ApiError("Server error", 500, {});
    await mount();
    const err = document.querySelector('[data-testid="memories-error"]')!;
    expect(err).not.toBeNull();
    expect(err.textContent).toContain("We couldn't load memories");
    expect(strip()).toBeNull();
    answer = { ok: true, memories_off: false, cards: CARDS };
    const before = apiMock.mock.calls.filter((c) => (c[0] as string).startsWith("/api/albums/memories?")).length;
    await act(async () => { err.querySelector<HTMLButtonElement>("[data-error-retry]")!.click(); });
    await flush();
    expect(apiMock.mock.calls.filter((c) => (c[0] as string).startsWith("/api/albums/memories?")).length).toBe(before + 1);
    expect(document.querySelector('[data-testid="memories-error"]')).toBeNull();
    expect(strip()).not.toBeNull();
  });

  it("no cards today is one small 'No memories today' card; Memories off renders nothing; a 429 is an error card, not silence", async () => {
    answer = { ok: true, memories_off: false, cards: [] };
    await mount();
    expect(strip()).toBeNull();
    const empty = document.querySelector('[data-testid="memories-empty"]')!;
    expect(empty.getAttribute("data-empty-state")).toBe("inline");
    expect(empty.textContent).toContain("No memories today");
    expect(empty.querySelector("[data-empty-badge]")).toBeNull();
    act(() => root!.unmount()); root = null;

    answer = { ok: true, memories_off: true, cards: [] };
    await mount();
    expect(strip()).toBeNull();
    expect(document.querySelector('[data-testid="memories-empty"]')).toBeNull();
    act(() => root!.unmount()); root = null;

    answer = new ApiError("Too many requests", 429, {});
    await mount();
    expect(strip()).toBeNull();
    expect(document.querySelector('[data-testid="memories-error"]')).not.toBeNull();
  });

  it("renders nothing while the cards load", async () => {
    apiMock.mockImplementation(() => new Promise(() => {}));
    await mount();
    expect(strip()).toBeNull();
    expect(container!.textContent).toBe("");
  });

  it("a card opens its story", async () => {
    await mount();
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-memory-key="otd:2023-12-09"]')!.click(); });
    await flush();
    expect(document.querySelector('[data-testid="memory-story"]')?.getAttribute("aria-label")).toBe("3 years ago");
  });

  it("closing the story gives focus back to the card that opened it", async () => {
    await mount();
    const cardButton = document.querySelector<HTMLButtonElement>('[data-memory-key="otd:2023-12-09"]')!;
    await act(async () => { cardButton.click(); });
    await flush();
    expect(document.querySelector('[data-testid="memory-story"]')).not.toBeNull();
    expect(document.activeElement).not.toBe(cardButton);
    await act(async () => { document.querySelector<HTMLElement>('[data-testid="viewer-close"]')!.click(); await new Promise((r) => setTimeout(r, 250)); });
    await flush();
    expect(document.querySelector('[data-testid="memory-story"]')).toBeNull();
    expect(document.activeElement).toBe(cardButton);
  });
});
