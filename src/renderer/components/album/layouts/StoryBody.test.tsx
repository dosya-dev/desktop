// The machine zone must not matter: Story days are UTC days. Forced before any Date work.
process.env.TZ = "America/Los_Angeles";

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

const { StoryBody } = await import("./StoryBody");
type Props = import("./StoryBody").StoryBodyProps;

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const photo = (id: string, iso: string, extra: Record<string, unknown> = {}) => ({
  id, name: `${id}.jpg`, size_bytes: 1000, mime_type: "image/jpeg", folder_id: "fo_1", created_at: at(iso), updated_at: at(iso),
  current_version: 1, lock_mode: null, taken_at: at(iso), taken_is_wall_clock: false, ...extra,
});
// 23:30 UTC on 14 June: still the 14th for a Story, though it is the afternoon of the 14th in LA
// and 15 June east of UTC. 02:00 UTC on 3 August is 2 August in LA: it stays on the 3rd.
const FILES = [
  photo("a", "2025-06-14T23:30:00Z"), photo("b", "2025-06-14T10:00:00Z"), photo("c", "2025-06-14T09:00:00Z"), photo("d", "2025-06-14T08:00:00Z"),
  photo("e", "2025-08-03T02:00:00Z"),
];
const ALBUM = { id: "alb_1", title: "Deniz’s first year", cover_file_id: null } as unknown as Props["album"];
const itemsOf = (files: unknown[], over: Record<string, unknown> = {}) => ({
  months: [{ key: "m", label: "June 2025", count: files.length, files }], files, total: files.length, loaded: files.length,
  hasMore: false, isLoading: false, isLoadingMore: false, isPlaceholder: false, error: null, loadMore: vi.fn(), refresh: vi.fn(), ...over,
}) as unknown as Props["items"];

let captions: { day: string; caption: string }[];
let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  captions = [{ day: "2025-06-14", caption: "First time at the beach." }];
  api.get.mockReset(); api.put.mockReset();
  api.get.mockImplementation(async (p: string) => {
    if (p.startsWith("/api/albums/alb_1/captions?")) return { ok: true, captions };
    return { ok: true };
  });
  api.put.mockResolvedValue({ ok: true });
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
    albumId: "alb_1", album: ALBUM, canEdit: false, items: itemsOf(FILES),
    selected: new Set(), selectable: true, favourites: new Set(), activeId: null,
    onOpen: vi.fn(), onToggleSelect: vi.fn(), onSelectMany: vi.fn(), onFavourite: vi.fn(), onContextMenu: vi.fn(), ...over,
  };
  await act(async () => {
    root!.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter><StoryBody {...props} /></MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
  return props;
}

const q = (s: string) => document.body.querySelector<HTMLElement>(s);
async function typeInto(el: HTMLElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const key = (el: HTMLElement, init: KeyboardEventInit) => act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init })); });
const openCaption = async (day: string) => {
  await act(async () => { q(`[data-story-day="${day}"] [data-story-caption-button]`)!.click(); });
  return q(`[data-story-day="${day}"] [data-story-caption-input]`)!;
};

describe("StoryBody", () => {
  it("groups by UTC day whatever the machine zone, first photo large, the rest two per row", async () => {
    expect(new Date(at("2025-08-03T02:00:00Z") * 1000).getDate()).toBe(2); // the zone really is LA
    await mount();
    const days = [...document.body.querySelectorAll<HTMLElement>("[data-story-day]")];
    expect(days.map((d) => d.dataset.storyDay)).toEqual(["2025-06-14", "2025-08-03"]);
    const first = days[0];
    expect(first.querySelectorAll('[data-testid^="photo-"]')).toHaveLength(4);
    expect(first.querySelector('[data-story-large] [data-testid="photo-a"]')).not.toBeNull();
    expect(first.querySelector("[data-story-rest]")!.querySelectorAll('[data-testid^="photo-"]')).toHaveLength(3);
    expect(first.querySelector("[data-story-rest]")!.className).toContain("grid-cols-2");
    expect(days[1].querySelector("h3")!.textContent).toContain("3");
  });

  it("reports the files in screen order", async () => {
    const onFilesChange = vi.fn();
    await mount({ onFilesChange });
    expect((onFilesChange.mock.calls.at(-1)![0] as { id: string }[]).map((f) => f.id)).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("shows the caption from the API under its day", async () => {
    await mount();
    expect(api.get.mock.calls.some((c) => String(c[0]).startsWith("/api/albums/alb_1/captions?") && String(c[0]).includes("workspace_id=ws_1"))).toBe(true);
    expect(q('[data-story-day="2025-06-14"]')!.textContent).toContain("First time at the beach.");
  });

  it("an editor sees Add a caption on a day without one; a viewer sees captions but no Add a caption", async () => {
    await mount({ canEdit: true });
    expect(q('[data-story-day="2025-08-03"]')!.textContent).toContain("Add a caption");
    expect(q('[data-story-day="2025-06-14"]')!.textContent).not.toContain("Add a caption");
    act(() => root!.unmount()); container!.remove(); root = null;
    await mount({ canEdit: false });
    expect(document.body.textContent).not.toContain("Add a caption");
    expect(document.body.textContent).toContain("First time at the beach.");
    expect(q("[data-story-caption-button]")).toBeNull();
  });

  it("Enter saves once, trimmed (the blur that follows does not save again)", async () => {
    await mount({ canEdit: true });
    const input = await openCaption("2025-08-03");
    expect(input.getAttribute("maxlength")).toBe("280");
    await typeInto(input, "  Picnic with both grandmothers.  ");
    await key(input, { key: "Enter" });
    await act(async () => { input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
    await flush();
    expect(api.put).toHaveBeenCalledTimes(1);
    expect(api.put).toHaveBeenCalledWith("/api/albums/alb_1/captions/2025-08-03", { workspace_id: "ws_1", caption: "Picnic with both grandmothers." });
  });

  it("Enter while an IME is composing does not save", async () => {
    await mount({ canEdit: true });
    const input = await openCaption("2025-08-03");
    await typeInto(input, "にほん");
    await key(input, { key: "Enter", isComposing: true });
    await key(input, { key: "Enter", keyCode: 229 });
    await flush();
    expect(api.put).not.toHaveBeenCalled();
    expect(q("[data-story-caption-input]")).not.toBeNull();
  });

  it("emptying a caption deletes it (saves an empty caption)", async () => {
    await mount({ canEdit: true });
    const input = await openCaption("2025-06-14");
    await typeInto(input, "   ");
    await key(input, { key: "Enter" });
    await flush();
    expect(api.put).toHaveBeenCalledWith("/api/albums/alb_1/captions/2025-06-14", { workspace_id: "ws_1", caption: "" });
  });

  it("Escape cancels without saving", async () => {
    await mount({ canEdit: true });
    const input = await openCaption("2025-08-03");
    await typeInto(input, "Nope");
    await key(input, { key: "Escape" });
    await act(async () => { input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
    await flush();
    expect(api.put).not.toHaveBeenCalled();
    expect(q("[data-story-caption-input]")).toBeNull();
  });

  it("the hero shows the Story badge, title, the date range and the count, with the album cover", async () => {
    await mount({ album: { ...ALBUM, cover_file_id: "cover1" } as Props["album"] });
    const hero = q("[data-story-hero]")!;
    expect(hero.textContent).toContain("Deniz’s first year");
    expect(hero.textContent).toContain("Story");
    expect(hero.textContent).toMatch(/June 2025.*August 2025/);
    expect(hero.textContent).toContain("5 photos");
    expect(hero.querySelector('[data-testid="img-cover1"]')).not.toBeNull();
  });

  it("with no cover the hero is the first photo, not a leading video", async () => {
    const video = photo("v", "2025-06-14T23:50:00Z", { name: "v.mp4", mime_type: "video/mp4" });
    await mount({ items: itemsOf([video, FILES[0]]) });
    expect(q('[data-story-hero] [data-testid="img-a"]')).not.toBeNull();
    expect(q('[data-story-hero] [data-testid="img-v"]')).toBeNull();
  });

  it("a locked photo is never the cover", async () => {
    const locked = photo("L", "2025-06-14T23:59:00Z", { lock_mode: "full_lock" });
    await mount({ items: itemsOf([locked, FILES[0]]) });
    expect(q('[data-story-hero] [data-testid="img-L"]')).toBeNull();
    expect(q('[data-story-hero] [data-testid="img-a"]')).not.toBeNull();
  });

  it("shows Load more when there is more", async () => {
    const loadMore = vi.fn();
    await mount({ items: itemsOf(FILES, { hasMore: true, loadMore }) });
    const btn = [...document.body.querySelectorAll("button")].find((b) => b.textContent?.includes("Load more"))!;
    await act(async () => { btn.click(); });
    expect(loadMore).toHaveBeenCalled();
  });
});
