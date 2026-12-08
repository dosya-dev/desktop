import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn(), put: vi.fn() }));
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<object>()),
  api: { get: (p: string, s?: AbortSignal) => api.get(p, s), post: api.post, delete: api.delete, put: api.put },
  apiBase: () => "https://api.test",
}));
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ active: { id: "ws_1" }, workspaces: [], setActive: () => {}, isLoading: false, isError: false, refetch: () => {} }),
}));
vi.mock("@/lib/use-permissions", () => ({
  usePermissions: () => ({ permissions: {}, roleId: "role_member", userId: "u", can: () => true }),
}));
vi.mock("@/lib/use-favourites", () => ({ useFavourites: () => ({ ids: new Set<string>(), toggle: vi.fn(async () => {}) }) }));
vi.mock("@/components/files/FileDetailPanel", () => ({ FileDetailPanel: () => null }));
vi.mock("@/components/safety/ReportDialog", () => ({ ReportDialog: () => null }));
vi.mock("@/components/files/ShareModal", () => ({ ShareModal: () => null }));
vi.mock("@/components/files/FilePreviewImage", () => ({ FilePreviewImage: () => null }));
vi.mock("@/components/files/FileViewer", () => ({
  FileViewer: (p: { file: { id: string }; files: { id: string }[] }) => <div data-viewer={p.file.id} data-list={p.files.map((f) => f.id).join(",")} />,
  downloadViaDialog: vi.fn(),
}));

// Personas on this device: Anna (per_1) appears in f1 and f3 only.
const people = vi.hoisted(() => ({
  ready: true,
  status: null as null | (() => Promise<{ state: string }>),
  rows: new Map<string, Record<string, unknown>>(),
}));
const engine = vi.hoisted(() => ({
  status: () => (people.status ? people.status() : Promise.resolve({ state: "ready" })),
  findByName: (prefix: string) => ("anna".startsWith(prefix.toLowerCase()) ? [{ id: "per_1", name: "Anna" }] : []),
  personaPhotos: () => ({ persona: { id: "per_1" }, files: [{ file_id: "f1" }, { file_id: "f3" }], next: null }),
}));
vi.mock("@/lib/personas-device/engine-host", () => ({
  personasEngine: () => {
    if (!people.ready) throw new Error("signed out");
    return engine;
  },
  personasPhotoRows: async () => people.rows,
}));

const { PhotoSearch, SEARCH_DEBOUNCE_MS } = await import("./PhotoSearch");
const { ApiError } = await import("@/lib/api-client");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

const item = (id: string, extra: Record<string, unknown> = {}) => ({
  id, name: `${id}.jpg`, size_bytes: 1, mime_type: "image/jpeg", extension: "jpg", created_at: 1, updated_at: 1,
  current_version: 1, lock_mode: "none", share_count: 0, comment_count: 0, folder_id: "d1", taken_at: 1752300000, archived: false, ...extra,
});
const content = (c: Record<string, unknown> = {}) => ({ available: true, reason: null, can_enable: false, indexing_pending: 0, ...c });
const answer = (a: Record<string, unknown> = {}) => ({ ok: true, places: [], albums: [], items: [], next_cursor: null, content: content(), ...a });

const searchCalls = () => api.get.mock.calls.filter((c) => String(c[0]).startsWith("/api/albums/search?"));
const paramsOf = (i: number) => new URLSearchParams(String(searchCalls()[i][0]).split("?")[1]);

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let loc = "";
function Where() { const l = useLocation(); loc = l.pathname + l.search; return null; }

const flush = async () => { for (let i = 0; i < 8; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0); }); };
async function mount(at = "/album/photos") {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={[at]}>
          <Where />
          <Link to="/album/photos" data-photos-tab>Photos</Link>
          <Routes>
            <Route path="/album/photos" element={<PhotoSearch wsId="ws_1"><div data-feed /></PhotoSearch>} />
            <Route path="*" element={<div data-elsewhere />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
}
const $ = (s: string) => document.querySelector(s) as HTMLElement | null;
const input = () => $("[data-album-search-input]") as HTMLInputElement;
async function type(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), text);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function settle() {
  await act(async () => { await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS); });
  await flush();
}
async function enter() {
  await act(async () => { input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await flush();
}
const click = async (el: Element | null) => { await act(async () => { (el as HTMLElement).click(); }); await flush(); };
const rightClick = async (el: Element | null) => {
  await act(async () => { el!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 })); });
  await flush();
};
const tile = (id: string) => $(`[data-search-tile="${id}"]`);

beforeEach(() => {
  vi.useFakeTimers();
  people.ready = true;
  people.status = null;
  people.rows = new Map();
  api.get.mockReset();
  api.get.mockResolvedValue(answer());
  api.post.mockReset();
  api.post.mockResolvedValue({ ok: true, changed: 1 });
  api.delete.mockReset();
  api.delete.mockResolvedValue({ ok: true, changed: 1 });
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
  document.body.innerHTML = "";
  vi.useRealTimers();
});

describe("PhotoSearch", () => {
  it("shows the feed until a search runs", async () => {
    await mount();
    expect($("[data-feed]")).not.toBeNull();
    expect(input().getAttribute("aria-label")).toBe("Search photos");
    expect(input().placeholder).toBe("Search your photos");
  });

  it("runs once after a 600 ms pause, not on every letter", async () => {
    await mount();
    await type("bea");
    await type("beach");
    await act(async () => { await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS - 1); });
    expect(searchCalls()).toHaveLength(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    await flush();
    expect(searchCalls()).toHaveLength(1);
    expect(paramsOf(0).get("q")).toBe("beach");
    expect($("[data-feed]")).toBeNull();
  });

  it("Enter runs at once and cancels the pending pause", async () => {
    await mount();
    await type("beach");
    await enter();
    expect(searchCalls()).toHaveLength(1);
    await settle();
    expect(searchCalls()).toHaveLength(1);
    expect(loc).toBe("/album/photos?q=beach");
  });

  it("an older answer never replaces a newer query's results", async () => {
    let first: (v: unknown) => void = () => {};
    api.get
      .mockImplementationOnce(() => new Promise((r) => { first = r; }))
      .mockResolvedValueOnce(answer({ items: [item("new1")] }));
    await mount();
    await type("dogs");
    await settle();
    await type("cats");
    await settle();
    expect(tile("new1")).not.toBeNull();
    await act(async () => { first(answer({ items: [item("old1")] })); });
    await flush();
    expect(tile("old1")).toBeNull();
    expect(tile("new1")).not.toBeNull();
    // The first request was aborted when the second started.
    expect((searchCalls()[0][1] as AbortSignal).aborted).toBe(true);
  });

  it("sends q, from, to, tz_offset and cc only", async () => {
    await mount();
    await type("beach 2024");
    await settle();
    expect([...paramsOf(0).keys()].sort()).toEqual(["from", "q", "to", "tz_offset", "workspace_id"]);
  });

  it("a person with other words: ids only, no persona name, id or file_ids in the request, kept on the device", async () => {
    api.get.mockResolvedValue(answer({ items: [item("f1"), item("f2"), item("f3")] }));
    await mount();
    await type("Anna beach 2024");
    await settle();
    expect(searchCalls()).toHaveLength(1);
    const url = String(searchCalls()[0][0]);
    expect(url).not.toMatch(/anna|per_1|file_ids/i);
    expect(paramsOf(0).get("q")).toBe("beach");
    expect(paramsOf(0).get("ids_only")).toBe("1");
    expect(paramsOf(0).get("from")).toBeTruthy();
    expect(tile("f1")).not.toBeNull();
    expect(tile("f3")).not.toBeNull();
    expect(tile("f2")).toBeNull();
  });

  it("a person alone shows that persona's photos, asks the server nothing, and offers no archive action", async () => {
    people.rows = new Map([
      ["f1", { id: "f1", name: "f1.jpg", mime_type: "image/jpeg", extension: "jpg", folder_id: "d1", taken_at: 100 }],
      ["f3", { id: "f3", name: "f3.jpg", mime_type: "image/jpeg", extension: "jpg", folder_id: "d1", taken_at: 200 }],
    ]);
    await mount();
    await type("Anna");
    await settle();
    expect(tile("f1")).not.toBeNull();
    expect(tile("f3")).not.toBeNull();
    expect(searchCalls()).toHaveLength(0);
    expect($('[data-testid="archived-badge-f1"]')).toBeNull();
    await rightClick($('[data-testid="photo-f1"]'));
    expect($('[data-menu="archive"]')).toBeNull();
    expect($('[data-menu="unarchive"]')).toBeNull();
    expect($('[data-menu="add-to-album"]')).not.toBeNull();
  });

  it("suggests people named on this device as the person types", async () => {
    await mount();
    await type("an");
    expect($('[data-testid="person-suggestion-per_1"]')).not.toBeNull();
  });

  describe("while Personas has not answered", () => {
    it("a typed person's name never travels as q; ids_only is asked once it answers", async () => {
      let ready: (v: { state: string }) => void = () => {};
      people.status = () => new Promise((r) => { ready = r; });
      api.get.mockResolvedValue(answer({ items: [item("f1"), item("f2")] }));
      await mount();
      await type("Anna beach");
      await settle();
      await enter();
      expect(searchCalls()).toHaveLength(0);
      await act(async () => { ready({ state: "ready" }); });
      await flush();
      expect(searchCalls()).toHaveLength(1);
      for (const c of api.get.mock.calls) expect(String(c[0])).not.toMatch(/anna/i);
      expect(paramsOf(0).get("ids_only")).toBe("1");
      expect(paramsOf(0).get("q")).toBe("beach");
      expect(tile("f1")).not.toBeNull();
      expect(tile("f2")).toBeNull();
    });

    it("a query kept on the route waits too", async () => {
      let ready: (v: { state: string }) => void = () => {};
      people.status = () => new Promise((r) => { ready = r; });
      await mount("/album/photos?q=Anna%20beach");
      expect(searchCalls()).toHaveLength(0);
      await act(async () => { ready({ state: "ready" }); });
      await flush();
      expect(searchCalls()).toHaveLength(1);
      expect(String(searchCalls()[0][0])).not.toMatch(/anna/i);
      expect(paramsOf(0).get("ids_only")).toBe("1");
    });

    it("clearing the field drops the held query", async () => {
      let ready: (v: { state: string }) => void = () => {};
      people.status = () => new Promise((r) => { ready = r; });
      await mount();
      await type("Anna beach");
      await enter();
      await click($("[data-album-search-clear]"));
      await act(async () => { ready({ state: "ready" }); });
      await flush();
      expect(searchCalls()).toHaveLength(0);
      expect($("[data-feed]")).not.toBeNull();
    });

    it("editing the field drops the held query", async () => {
      let ready: (v: { state: string }) => void = () => {};
      people.status = () => new Promise((r) => { ready = r; });
      await mount();
      await type("Anna beach");
      await enter();
      await type("be");
      await act(async () => { ready({ state: "ready" }); });
      await flush();
      expect(searchCalls()).toHaveLength(0);
      expect($("[data-feed]")).not.toBeNull();
    });

    it("with Personas off the query runs as plain text", async () => {
      people.ready = false;
      await mount();
      await type("Anna beach");
      await settle();
      expect(searchCalls()).toHaveLength(1);
      expect(paramsOf(0).get("q")).toBe("Anna beach");
      expect(paramsOf(0).get("ids_only")).toBeNull();
    });
  });

  it("pages on next_cursor, drops ids already shown, and reads one cursor once", async () => {
    let page2: (v: unknown) => void = () => {};
    api.get
      .mockResolvedValueOnce(answer({ items: [item("f1"), item("f2")], next_cursor: "c2" }))
      .mockImplementationOnce(() => new Promise((r) => { page2 = r; }));
    await mount();
    await type("beach");
    await settle();
    const more = [...document.querySelectorAll("button")].find((b) => b.textContent === "Load more")!;
    await act(async () => { more.click(); more.click(); });
    expect(searchCalls()).toHaveLength(2);
    expect(paramsOf(1).get("cursor")).toBe("c2");
    await act(async () => { page2(answer({ items: [item("f2"), item("f3")], next_cursor: null, content: undefined })); });
    await flush();
    expect(tile("f3")).not.toBeNull();
    expect(document.querySelectorAll('[data-search-tile="f2"]')).toHaveLength(1);
    expect([...document.querySelectorAll("button")].some((b) => b.textContent === "Load more")).toBe(false);
  });

  it("a place opens the place page with the query; an album opens the album", async () => {
    api.get.mockResolvedValue(answer({
      places: [{ key: "123", name: "Kaş", country_code: "TR", country: "Türkiye", count: 4, cover_file_id: "f9" }],
      albums: [{ id: "alb_1", title: "Kaş 2024", cover: null, count: 3 }],
      items: [item("f1")],
    }));
    await mount();
    await type("kas");
    await settle();
    expect($('[data-testid="search-album-alb_1"]')?.getAttribute("href")).toBe("/album/alb_1");
    expect($('[data-testid="search-place-123"]')?.textContent).toContain("Türkiye");
    await click($('[data-testid="search-place-123"]'));
    expect(loc).toBe("/album/search/place/123");
  });

  it("marks archived hits; archiving from the menu adds the badge and offers Unarchive", async () => {
    api.get.mockResolvedValue(answer({ items: [item("f1", { archived: true }), item("f2")] }));
    await mount();
    await type("beach");
    await settle();
    expect($('[data-testid="archived-badge-f1"]')?.textContent).toContain("Archived");
    expect($('[data-testid="archived-badge-f2"]')).toBeNull();
    await rightClick($('[data-testid="photo-f2"]'));
    expect($('[data-menu="unarchive"]')).toBeNull();
    await click($('[data-menu="archive"]'));
    expect(api.post).toHaveBeenCalledWith("/api/photos/archive", { workspace_id: "ws_1", file_ids: ["f2"] });
    expect($('[data-testid="archived-badge-f2"]')).not.toBeNull();
    await rightClick($('[data-testid="photo-f2"]'));
    expect($('[data-menu="archive"]')).toBeNull();
    await click($('[data-menu="unarchive"]'));
    expect(api.delete).toHaveBeenCalledWith("/api/photos/archive", { workspace_id: "ws_1", file_ids: ["f2"] });
    expect($('[data-testid="archived-badge-f2"]')).toBeNull();
  });

  it("opening a tile opens the viewer over the results", async () => {
    api.get.mockResolvedValue(answer({ items: [item("f1"), item("f2")] }));
    await mount();
    await type("beach");
    await settle();
    await click($('[data-testid="photo-f2"] [data-open]'));
    expect($("[data-viewer]")?.getAttribute("data-viewer")).toBe("f2");
    expect($("[data-viewer]")?.getAttribute("data-list")).toBe("f1,f2");
  });

  it("says we are still reading, with the count", async () => {
    api.get.mockResolvedValue(answer({ items: [item("f1")], content: content({ indexing_pending: 12 }) }));
    await mount();
    await type("beach");
    await settle();
    expect($('[data-testid="still-reading"]')?.textContent).toMatch(/12 photos/);
  });

  it("links to AI search settings only when it is off and the viewer may switch it on", async () => {
    api.get.mockResolvedValue(answer({ items: [item("f1")], content: content({ available: false, reason: "off", can_enable: true }) }));
    await mount();
    await type("beach");
    await settle();
    expect($('[data-testid="enable-content"]')?.getAttribute("href")).toBe("/settings?tab=ai-search");
  });

  it.each([
    ["off without rights", { available: false, reason: "off", can_enable: false }],
    ["not in the plan", { available: false, reason: "not_in_plan", can_enable: true }],
    ["unavailable", { available: false, reason: "unavailable", can_enable: true }],
    ["not asked", { available: false, reason: null, can_enable: true }],
  ])("shows no AI search note when %s", async (_n, c) => {
    api.get.mockResolvedValue(answer({ items: [item("f1")], content: content(c) }));
    await mount();
    await type("beach");
    await settle();
    expect(tile("f1")).not.toBeNull();
    expect($('[data-testid="enable-content"]')).toBeNull();
    expect($('[data-testid="content-busy"]')).toBeNull();
    expect($('[data-testid="still-reading"]')).toBeNull();
  });

  it("says content search is busy on reason busy", async () => {
    api.get.mockResolvedValue(answer({ items: [item("f1")], content: content({ available: false, reason: "busy" }) }));
    await mount();
    await type("beach");
    await settle();
    expect($('[data-testid="content-busy"]')?.textContent).toContain("names, places and dates");
  });

  it("a failed search (a 429 too) shows a calm error with Try again", async () => {
    api.get.mockRejectedValueOnce(new ApiError("Too many requests", 429)).mockResolvedValueOnce(answer({ items: [item("f1")] }));
    await mount();
    await type("beach");
    await settle();
    expect($("[data-album-body-error]")?.textContent).toContain("We couldn't search right now. Try again.");
    await click([...document.querySelectorAll("[data-album-body-error] button")][0]);
    expect(tile("f1")).not.toBeNull();
  });

  it("says nothing matched", async () => {
    await mount();
    await type("zebra");
    await settle();
    expect($("[data-album-search-empty]")?.textContent).toBe("No photos match “zebra”");
  });

  it("clearing returns to the feed and drops the query from the route", async () => {
    api.get.mockResolvedValue(answer({ items: [item("f1")] }));
    await mount();
    await type("beach");
    await settle();
    expect(loc).toBe("/album/photos?q=beach");
    await click($("[data-album-search-clear]"));
    expect(tile("f1")).toBeNull();
    expect($("[data-feed]")).not.toBeNull();
    expect(input().value).toBe("");
    expect(loc).toBe("/album/photos");
  });

  it("clicking the Photos tab (the route loses ?q) clears the search", async () => {
    api.get.mockResolvedValue(answer({ items: [item("f1")] }));
    await mount();
    await type("beach");
    await settle();
    expect(tile("f1")).not.toBeNull();
    await click($("[data-photos-tab]"));
    expect(loc).toBe("/album/photos");
    expect(tile("f1")).toBeNull();
    expect($("[data-feed]")).not.toBeNull();
    expect(input().value).toBe("");
  });

  it("a query kept on the route runs again when the page comes back", async () => {
    api.get.mockResolvedValue(answer({ items: [item("f1")] }));
    await mount("/album/photos?q=beach");
    expect(tile("f1")).not.toBeNull();
    expect(input().value).toBe("beach");
    expect(searchCalls()).toHaveLength(1);
  });

  it("an answer arriving after the page left sets nothing", async () => {
    let first: (v: unknown) => void = () => {};
    api.get.mockImplementationOnce(() => new Promise((r) => { first = r; }));
    await mount();
    await type("beach");
    await settle();
    const signal = searchCalls()[0][1] as AbortSignal;
    act(() => root!.unmount());
    root = null;
    expect(signal.aborted).toBe(true);
    await act(async () => { first(answer({ items: [item("f1")] })); });
  });
});
