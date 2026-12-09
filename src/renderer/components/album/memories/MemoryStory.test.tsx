// Ported from apps/web/src/components/album/memories/memory-story.test.tsx,
// with the desktop's shape: the story is the FileViewer plus an overlay, the
// viewer's own document keys step and close, and toasts are sonner's.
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
const toastMock = vi.hoisted(() => ({ success: vi.fn(), info: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toastMock }));
vi.mock("@/components/files/FilePreviewImage", () => ({ FilePreviewImage: (p: { fileId: string }) => <img data-preview={p.fileId} alt="" /> }));
vi.mock("@/components/personas/PeopleChips", () => ({ PeopleChips: () => null }));
// The vendored player is out of scope here: a bare <video> stands in for it.
vi.mock("@/components/files/VideoPlayer", () => ({ VideoPlayer: (p: { file: { id: string } }) => <video data-video={p.file.id} /> }));

const { MemoryStory, MEMORY_PHOTO_MS } = await import("./MemoryStory");
const { ApiError } = await import("@/lib/api-client");
const { I18nProvider, loadMessages } = await import("@/lib/i18n");
const en = (await import("../../../../i18n/messages/en.json")).default;
type Card = import("@/lib/album-api").MemoryCard;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

// 2023-12-09 10:00 / 11:00 / 12:00 camera wall clock (read in UTC).
const T0 = Date.UTC(2023, 11, 9, 10) / 1000;
const photo = (id: string, taken: number) => ({
  id, name: `${id}.jpg`, size_bytes: 1000, mime_type: "image/jpeg", extension: "jpg", region: "eu", folder_id: null, created_at: taken, updated_at: taken,
  current_version: 1, lock_mode: "none", is_hidden: 0, uploader_name: null, share_count: 0, comment_count: 0, taken_at: taken, taken_is_wall_clock: true,
});
const CARD: Card = {
  key: "otd:2023-12-09", kind: "on_this_day", title_parts: { years_ago: 3, window: "day" }, from: T0, to: T0 + 7200, count: 3, cover_file_id: "p1", years_ago: 3,
};
const ITEMS = [photo("p1", T0), photo("p2", T0 + 3600), photo("p3", T0 + 7200)];

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let qc: QueryClient;
const onClose = vi.fn();

function setReducedMotion(on: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (q: string) => ({
      matches: on && q.includes("reduce"), media: q, onchange: null,
      addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
    }),
  });
}

const defaultApi = (p: string, method: string) => {
  if (p.startsWith("/api/albums/memories/items")) return Promise.resolve({ ok: true, card: CARD, items: ITEMS });
  if (p.endsWith("/versions")) return Promise.resolve({ ok: true, current_version: 1, versions: [] });
  if (p === "/api/albums" && method === "POST") return Promise.resolve({ ok: true, album: { id: "alb_new", title: "3 years ago" } });
  return Promise.resolve({ ok: true, rev: 2 });
};

beforeEach(() => {
  vi.useFakeTimers();
  setReducedMotion(false);
  onClose.mockReset();
  toastMock.success.mockReset(); toastMock.info.mockReset(); toastMock.error.mockReset();
  apiMock.mockReset();
  apiMock.mockImplementation(defaultApi);
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
  vi.useRealTimers();
});

const flush = async () => {
  for (let i = 0; i < 6; i++) await act(async () => { await vi.advanceTimersByTimeAsync(1); });
};

async function mount(locale: "en" | "ar" = "en") {
  const messages = locale === "en" ? en : await loadMessages(locale);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root!.render(
      <I18nProvider initial={locale} initialMessages={messages}>
        <QueryClientProvider client={qc}>
          <MemoryRouter>
            <MemoryStory ws="ws_1" card={CARD} onClose={onClose} />
          </MemoryRouter>
        </QueryClientProvider>
      </I18nProvider>,
    );
  });
  await flush();
}

const story = () => document.querySelector<HTMLElement>('[data-testid="memory-story"]')!;
const index = () => Number(story().dataset.index);
const key = async (k: string, target: EventTarget = document) => {
  await act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });
  await flush();
};
const click = async (el: Element | null) => {
  expect(el).not.toBeNull();
  await act(async () => { (el as HTMLElement).click(); });
  await flush();
};
const byLabel = (l: string) => document.querySelector<HTMLElement>(`[aria-label="${l}"]`);
const menuItem = (label: string) => [...document.querySelectorAll<HTMLElement>("[role=menu] [role=menuitem]")].find((b) => b.textContent === label) ?? null;
const callsTo = (path: string, method: string) => apiMock.mock.calls.filter((c) => c[0] === path && c[1] === method).map((c) => c[2]);
const position = () => document.querySelector('[data-testid="memory-position"]')!.textContent;
const itemReads = () => apiMock.mock.calls.filter((c) => (c[0] as string).startsWith("/api/albums/memories/items")).length;

describe("MemoryStory", () => {
  it("opens the FileViewer on the first photo, named by the memory title, reading the items of its key", async () => {
    await mount();
    expect(document.querySelector('[data-testid="file-viewer"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="viewer-overlay"] [data-testid="memory-story"]')).not.toBeNull();
    expect(story().getAttribute("aria-label")).toBe("3 years ago");
    expect(document.querySelector("[data-preview]")?.getAttribute("data-preview")).toBe("p1");
    const path = apiMock.mock.calls.map((c) => c[0] as string).find((p) => p.startsWith("/api/albums/memories/items"))!;
    const q = new URLSearchParams(path.split("?")[1]);
    expect(q.get("key")).toBe("otd:2023-12-09");
    expect(q.has("tz_offset")).toBe(true);
    expect(q.get("date")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(position()).toBe("Photo 1 of 3");
  });

  it("moves on after 5 s per photo and stays on the last one", async () => {
    await mount();
    expect(index()).toBe(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(MEMORY_PHOTO_MS - 50); });
    expect(index()).toBe(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(index()).toBe(1);
    expect(document.querySelector("[data-preview]")?.getAttribute("data-preview")).toBe("p2");
    await act(async () => { await vi.advanceTimersByTimeAsync(MEMORY_PHOTO_MS); });
    expect(index()).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(MEMORY_PHOTO_MS * 3); });
    expect(index()).toBe(2);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("does not move on by itself with reduced motion; the person steps", async () => {
    setReducedMotion(true);
    await mount();
    await act(async () => { await vi.advanceTimersByTimeAsync(MEMORY_PHOTO_MS * 3); });
    expect(index()).toBe(0);
    expect(document.querySelector('[data-testid="memory-progress-current"]')).toBeNull();
    await key("ArrowRight");
    expect(index()).toBe(1);
  });

  it("ArrowRight goes to the next photo and ArrowLeft back, in a left-to-right language", async () => {
    await mount();
    await key("ArrowRight");
    expect(index()).toBe(1);
    await key("ArrowLeft");
    expect(index()).toBe(0);
  });

  it("ArrowRight goes back and ArrowLeft forward in a right-to-left language", async () => {
    await mount("ar");
    await key("ArrowLeft");
    expect(index()).toBe(1);
    await key("ArrowRight");
    expect(index()).toBe(0);
  });

  it("the end-half tap zone goes forward and the start-half zone back (logical sides)", async () => {
    await mount();
    const next = document.querySelector('[data-testid="memory-zone-next"]')!;
    const prev = document.querySelector('[data-testid="memory-zone-previous"]')!;
    expect(next.className).toContain("end-0");
    expect(prev.className).toContain("start-0");
    await click(next);
    expect(index()).toBe(1);
    await click(prev);
    expect(index()).toBe(0);
  });

  it("Space pauses and resumes, keeping the rest of the photo time", async () => {
    await mount();
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    await key(" ");
    expect(story().dataset.paused).toBe("true");
    expect(byLabel("Play")).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(MEMORY_PHOTO_MS * 2); });
    expect(index()).toBe(0);
    await key(" ");
    expect(story().dataset.paused).toBe("false");
    await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
    expect(index()).toBe(1);
  });

  it("Space on a focused button is left to the button; elsewhere it pauses", async () => {
    await mount();
    const next = document.querySelector<HTMLElement>('[data-testid="memory-next"]')!;
    next.focus();
    await key(" ", next);
    expect(story().dataset.paused).toBe("false");
    await key(" ", story());
    expect(story().dataset.paused).toBe("true");
  });

  it("opening the ⋯ menu pauses the story, and Left/Right inside it do not step", async () => {
    await mount();
    await click(byLabel("More options"));
    const menu = document.querySelector<HTMLElement>("[role=menu]");
    expect(menu).not.toBeNull();
    expect(story().dataset.paused).toBe("true");
    await key("ArrowRight", document.activeElement ?? menu!);
    expect(index()).toBe(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(MEMORY_PHOTO_MS * 2); });
    expect(index()).toBe(0);
  });

  it("Escape closes the story", async () => {
    await mount();
    await key("Escape");
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(onClose).toHaveBeenCalled();
  });

  it("Save as album creates a private Story album with the memory photos and offers to open it", async () => {
    await mount();
    await click(byLabel("More options"));
    await click(menuItem("Save as album"));
    expect(callsTo("/api/albums", "POST")).toEqual([{ workspace_id: "ws_1", title: "3 years ago", layout: "story", file_ids: ["p1", "p2", "p3"] }]);
    expect(toastMock.success).toHaveBeenCalledWith("We saved this memory as an album.", expect.objectContaining({ action: expect.objectContaining({ label: "Open album" }) }));
  });

  it("Hide this memory dismisses its key, closes, and Undo undismisses it", async () => {
    await mount();
    await click(byLabel("More options"));
    await click(menuItem("Hide this memory"));
    expect(callsTo("/api/albums/memories/dismiss", "POST")).toEqual([{ workspace_id: "ws_1", key: "otd:2023-12-09" }]);
    expect(onClose).toHaveBeenCalled();
    const [msg, opts] = toastMock.info.mock.calls[0] as [string, { action: { label: string; onClick: () => void } }];
    expect(msg).toBe("We won't show this memory again.");
    expect(opts.action.label).toBe("Undo");
    await act(async () => { opts.action.onClick(); });
    await flush();
    expect(callsTo("/api/albums/memories/dismiss", "DELETE")).toEqual([{ workspace_id: "ws_1", key: "otd:2023-12-09" }]);
  });

  it("Don't show memories from this day dismisses day:MM-DD of the current photo, closes, and offers Undo", async () => {
    await mount();
    await click(byLabel("More options"));
    await click(menuItem("Don't show memories from this day"));
    expect(callsTo("/api/albums/memories/dismiss", "POST")).toEqual([{ workspace_id: "ws_1", key: "day:12-09" }]);
    expect(onClose).toHaveBeenCalled();
    const [msg, opts] = toastMock.info.mock.calls[0] as [string, { action: { label: string } }];
    expect(msg).toBe("We won't show memories from this day.");
    expect(opts.action.label).toBe("Undo");
  });

  it("Don't show this photo in Memories hides it and drops it from the story", async () => {
    await mount();
    await key("ArrowRight");
    await click(byLabel("More options"));
    await click(menuItem("Don't show this photo in Memories"));
    expect(callsTo("/api/albums/memories/hidden-files", "POST")).toEqual([{ workspace_id: "ws_1", file_ids: ["p2"] }]);
    expect(position()).toBe("Photo 2 of 2");
    expect(onClose).not.toHaveBeenCalled();
    expect(toastMock.info).toHaveBeenCalledWith("We won't show this photo in Memories.");
  });

  it("a failed load shows a calm message with Try again, and Escape still closes", async () => {
    apiMock.mockImplementation(() => Promise.reject(new ApiError("Too many requests", 429, {})));
    await mount();
    expect(document.querySelector('[data-testid="memory-error"]')!.textContent).toContain("We couldn't load this memory. Try again.");
    expect(document.querySelector('[data-testid="file-viewer"]')).toBeNull();
    await key("Escape");
    expect(onClose).toHaveBeenCalled();
  });

  it("a failed write keeps the story open with an error toast", async () => {
    apiMock.mockImplementation((p: string, method: string) => (method === "POST" ? Promise.reject(new Error("x")) : defaultApi(p, method)));
    await mount();
    await click(byLabel("More options"));
    await click(menuItem("Hide this memory"));
    expect(onClose).not.toHaveBeenCalled();
    expect(toastMock.error).toHaveBeenCalledWith("Something went wrong");
  });
});

describe("MemoryStory after a write", () => {
  /** After the first write, the items route answers 404 (the rebuilt card fell under its minimum). */
  const goneAfterWrite = () => {
    let wrote = false;
    apiMock.mockImplementation((p: string, method: string) => {
      if (method !== "GET") { wrote = true; return Promise.resolve({ ok: true, rev: 2 }); }
      if (p.startsWith("/api/albums/memories/items") && wrote) return Promise.reject(new ApiError("Memory not found", 404, { error: "Memory not found" }));
      return defaultApi(p, method);
    });
  };

  it("hiding a photo keeps the story going even if the card is gone on the server", async () => {
    goneAfterWrite();
    await mount();
    await key("ArrowRight");
    await click(byLabel("More options"));
    await click(menuItem("Don't show this photo in Memories"));
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    expect(document.querySelector('[data-testid="memory-error"]')).toBeNull();
    expect(position()).toBe("Photo 2 of 2");
    expect(itemReads()).toBe(1);
  });

  it("hiding the memory closes without ever showing the error stage", async () => {
    goneAfterWrite();
    await mount();
    await click(byLabel("More options"));
    await click(menuItem("Hide this memory"));
    expect(onClose).toHaveBeenCalled();
    expect(document.querySelector('[data-testid="memory-error"]')).toBeNull();
    expect(itemReads()).toBe(1);
  });

  it("a failed re-read of the items keeps the story on the list it has", async () => {
    goneAfterWrite();
    await mount();
    await key("ArrowRight");
    await click(byLabel("More options"));
    await click(menuItem("Don't show this photo in Memories"));
    await act(async () => { await qc.refetchQueries(); });
    await flush();
    expect(itemReads()).toBe(2);
    expect(document.querySelector('[data-testid="memory-error"]')).toBeNull();
    expect(position()).toBe("Photo 2 of 2");
  });

  it("a photo that takes the place of a hidden one gets its full 5 s", async () => {
    await mount();
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    await click(byLabel("More options"));
    await click(menuItem("Don't show this photo in Memories"));
    expect(index()).toBe(0);
    expect(position()).toBe("Photo 1 of 2");
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    expect(index()).toBe(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(MEMORY_PHOTO_MS - 2400); });
    expect(index()).toBe(1);
  });

  it("keeps the day it opened for: crossing midnight does not re-read the items for the new day", async () => {
    vi.setSystemTime(new Date(2026, 11, 9, 23, 59, 58));
    await mount();
    vi.setSystemTime(new Date(2026, 11, 10, 0, 0, 5));
    await key("ArrowRight");
    const dates = apiMock.mock.calls.map((c) => c[0] as string).filter((p) => p.startsWith("/api/albums/memories/items")).map((p) => new URLSearchParams(p.split("?")[1]).get("date"));
    expect(dates).toEqual(["2026-12-09"]);
  });
});

describe("MemoryStory buttons", () => {
  it("shows labelled previous and next buttons on the logical sides, mirrored chevrons", async () => {
    await mount();
    const prev = document.querySelector<HTMLButtonElement>('[data-testid="memory-previous"]')!;
    const next = document.querySelector<HTMLButtonElement>('[data-testid="memory-next"]')!;
    expect(prev.getAttribute("aria-label")).toBe("Previous photo");
    expect(next.getAttribute("aria-label")).toBe("Next photo");
    expect(prev.className).toContain("start-3");
    expect(next.className).toContain("end-3");
    expect(prev.querySelector("svg")!.getAttribute("class")).toContain("rtl:-scale-x-100");
    await click(next);
    expect(index()).toBe(1);
    await click(prev);
    expect(index()).toBe(0);
  });

  it("at the ends the buttons are aria-disabled, not disabled, so keyboard focus stays on them", async () => {
    setReducedMotion(true);
    await mount();
    const prev = document.querySelector<HTMLButtonElement>('[data-testid="memory-previous"]')!;
    expect(prev.disabled).toBe(false);
    expect(prev.getAttribute("aria-disabled")).toBe("true");
    const next = document.querySelector<HTMLButtonElement>('[data-testid="memory-next"]')!;
    next.focus();
    await click(next);
    await click(next);
    expect(index()).toBe(2);
    expect(next.getAttribute("aria-disabled")).toBe("true");
    expect(next.disabled).toBe(false);
    expect(document.activeElement).toBe(next);
    await click(next);
    expect(index()).toBe(2);
  });

  it("Pause toggles from its button and shows Play while paused", async () => {
    await mount();
    await click(byLabel("Pause"));
    expect(story().dataset.paused).toBe("true");
    await act(async () => { await vi.advanceTimersByTimeAsync(MEMORY_PHOTO_MS * 2); });
    expect(index()).toBe(0);
    await click(byLabel("Play"));
    expect(story().dataset.paused).toBe("false");
  });
});

describe("MemoryStory fix round 1", () => {
  it("Space after a click on a tap zone pauses and stays on the photo, even if the zone took focus", async () => {
    await mount();
    const zone = document.querySelector<HTMLElement>('[data-testid="memory-zone-next"]')!;
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    await act(async () => { zone.dispatchEvent(down); });
    // The zone never takes focus from a click...
    expect(down.defaultPrevented).toBe(true);
    await click(zone);
    expect(index()).toBe(1);
    // ...and if it has focus anyway (Chromium focuses a clicked button), Space is still the story's.
    zone.focus();
    const space = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    await act(async () => { zone.dispatchEvent(space); });
    await flush();
    expect(space.defaultPrevented).toBe(true);
    expect(story().dataset.paused).toBe("true");
    expect(index()).toBe(1);
  });

  describe("a video", () => {
    const video = { ...photo("v1", T0), name: "v1.mp4", mime_type: "video/mp4", extension: "mp4" };
    let playedMuted: boolean[];
    beforeEach(() => {
      playedMuted = [];
      vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) { playedMuted.push(this.muted); return Promise.resolve(); });
      vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
      apiMock.mockImplementation((p: string, method: string) => (p.startsWith("/api/albums/memories/items")
        ? Promise.resolve({ ok: true, card: CARD, items: [video, ITEMS[1]] })
        : defaultApi(p, method)));
    });
    afterEach(() => vi.restoreAllMocks());

    it("plays muted, and is muted again when the player starts it", async () => {
      await mount();
      const v = document.querySelector<HTMLVideoElement>('[data-video="v1"]')!;
      expect(v).not.toBeNull();
      expect(playedMuted).toEqual([true]);
      v.muted = false;
      await act(async () => { v.dispatchEvent(new Event("play")); });
      expect(v.muted).toBe(true);
    });

    it("has no 5 s timer and moves on when it ends", async () => {
      await mount();
      await act(async () => { await vi.advanceTimersByTimeAsync(MEMORY_PHOTO_MS * 2); });
      expect(index()).toBe(0);
      await act(async () => { document.querySelector('[data-video="v1"]')!.dispatchEvent(new Event("ended")); });
      await flush();
      expect(index()).toBe(1);
    });
  });

  it("focus goes to Close in the loading and error shell", async () => {
    apiMock.mockImplementation(() => Promise.reject(new ApiError("Too many requests", 429, {})));
    await mount();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Close");
  });
});
