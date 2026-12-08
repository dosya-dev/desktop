import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { renderInLocale, type RenderResult } from "../../test-utils/rtl";

vi.mock("@/lib/api-client", () => ({
  api: { get: vi.fn(), post: vi.fn(), delete: vi.fn(), put: vi.fn(), patch: vi.fn() },
  apiBase: () => "https://api.test",
  ApiError: class ApiError extends Error {},
}));
vi.mock("@tanstack/react-virtual", () => ({
  defaultRangeExtractor: (r: { startIndex: number; endIndex: number }) =>
    Array.from({ length: r.endIndex - r.startIndex + 1 }, (_, i) => r.startIndex + i),
  useVirtualizer: (opts: { count: number }) => ({
    getTotalSize: () => opts.count * 36,
    getVirtualItems: () => Array.from({ length: opts.count }, (_, i) => ({ key: i, index: i, start: i * 36, size: 36 })),
    scrollToIndex: () => {},
    measure: () => {},
    scrollOffset: 0,
    options: { scrollMargin: 0 },
  }),
}));

import { LibraryGrid, type LibraryGridProps } from "./LibraryGrid";
import { libraryColumnsFor } from "@/lib/file-columns";
import type { LibraryItem } from "@/lib/library-request";

class RO { observe() {} unobserve() {} disconnect() {} }
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= RO;

/** IntersectionObserver stand-in: every live observer, fired by hand. */
const observers: { cb: IntersectionObserverCallback; live: boolean }[] = [];
class IO {
  entry: { cb: IntersectionObserverCallback; live: boolean };
  constructor(cb: IntersectionObserverCallback) { this.entry = { cb, live: true }; observers.push(this.entry); }
  observe() {}
  unobserve() {}
  disconnect() { this.entry.live = false; }
}
const fireAll = () => act(async () => {
  for (const o of observers.filter((x) => x.live)) o.cb([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
});

const item = (id: string, lock: string = "none"): LibraryItem => ({
  id, name: `${id}.jpg`, size_bytes: 10, mime_type: "image/jpeg", extension: "jpg", region: "eu", created_at: 1, updated_at: 1,
  current_version: 1, lock_mode: lock, is_hidden: 0, uploaded_by: "u", uploader_name: null, share_count: 0, comment_count: 0,
  is_synced: 0, origin: null, folder_id: null, taken_at: 1700000000,
}) as unknown as LibraryItem;

const noop = () => {};
function props(over: Partial<LibraryGridProps> = {}): LibraryGridProps {
  const files = [item("a"), item("b")];
  return {
    kind: "photos", months: [{ key: "2026-10", label: "October 2026", count: 2, files }], total: 2, loaded: 2,
    hasMore: false, isLoading: false, isLoadingMore: false, error: null, search: "",
    selected: new Set(), favourites: new Set(), unlockedFiles: new Map(), activeId: null,
    tileSize: "small", layout: "grid", columns: libraryColumnsFor("photos"),
    onLoadMore: noop, onRetry: noop, onUploadClick: noop, onOpen: noop, onToggleSelect: noop,
    onSelectMany: noop, onFavourite: noop, onContextMenu: noop,
    ...over,
  };
}

let current: RenderResult | null = null;
beforeEach(() => {
  observers.length = 0;
  vi.stubGlobal("IntersectionObserver", IO);
});
afterEach(() => {
  current?.unmount();
  current = null;
  vi.unstubAllGlobals();
});

describe("LibraryGrid auto-load gate", () => {
  it("starts fresh when the feed changes", async () => {
    const onLoadMore = vi.fn();
    current = await renderInLocale(<LibraryGrid {...props({ hasMore: true, total: 500, onLoadMore, viewKey: "a" })} />, "en");
    for (let i = 0; i < 4; i++) await fireAll();
    // The free fills, then nothing more without user input.
    expect(onLoadMore).toHaveBeenCalledTimes(2);
    await current.rerender(<LibraryGrid {...props({ hasMore: true, total: 500, onLoadMore, viewKey: "b" })} />);
    await fireAll();
    expect(onLoadMore).toHaveBeenCalledTimes(3);
  });
});

describe("LibraryGrid accessibility", () => {
  for (const layout of ["grid", "list"] as const) {
    for (const kind of ["photos", "videos", "documents"] as const) {
      it(`${kind} ${layout}: no interactive control nests inside another`, async () => {
        current = await renderInLocale(<LibraryGrid {...props({ kind, layout, columns: libraryColumnsFor(kind) })} />, "en");
        const interactive = "button, input, a[href], [role=button], [tabindex]";
        for (const el of current.container.querySelectorAll(interactive)) {
          expect(el.parentElement?.closest(interactive), el.outerHTML.slice(0, 80)).toBeNull();
        }
        expect(current.container.querySelectorAll('button[aria-label="a.jpg"]').length).toBe(1);
      });
    }
  }

  it("keeps the keys and the click: Enter opens, Space selects, a click opens", async () => {
    const onOpen = vi.fn();
    const onToggleSelect = vi.fn();
    current = await renderInLocale(<LibraryGrid {...props({ onOpen, onToggleSelect })} />, "en");
    const open = current.container.querySelector<HTMLButtonElement>('button[aria-label="a.jpg"]')!;
    await act(async () => { open.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(onOpen).toHaveBeenCalledTimes(1);
    await act(async () => { open.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true })); });
    expect(onToggleSelect).toHaveBeenCalledWith("a");
    await act(async () => { open.click(); });
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it("counts aria-rowindex from the feed's start when head pages were dropped", async () => {
    // 2 files in the window, 120 before it, 1 column in the list layout.
    current = await renderInLocale(<LibraryGrid {...props({ layout: "list", loaded: 122, total: 500, hasPrevious: true, onLoadPrevious: noop })} />, "en");
    const first = current.container.querySelector('[data-testid="library-rows"] [role=row]');
    expect(first?.getAttribute("aria-rowindex")).toBe("121");
  });
});

describe("LibraryGrid selectable={false} (an album viewer)", () => {
  for (const layout of ["grid", "list"] as const) {
    it(`${layout}: no checkboxes, no Select all, and Space or Ctrl-click select nothing`, async () => {
      const onToggleSelect = vi.fn();
      const onOpen = vi.fn();
      current = await renderInLocale(<LibraryGrid {...props({ layout, selectable: false, onToggleSelect, onOpen })} />, "en");
      expect(current.container.querySelectorAll('input[type="checkbox"]').length).toBe(0);
      expect(current.container.textContent).not.toContain("Select all");
      const open = current.container.querySelector<HTMLButtonElement>('button[aria-label="a.jpg"]')!;
      await act(async () => { open.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true })); });
      await act(async () => { open.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true })); });
      expect(onToggleSelect).not.toHaveBeenCalled();
      await act(async () => { open.click(); });
      expect(onOpen).toHaveBeenCalledTimes(1);
    });
  }
});
