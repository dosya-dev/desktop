// apps/desktop/src/renderer/components/music/KeepSwitch.test.tsx
//
// "Keep on this Mac" on a list page, over a fake of the main-process cache:
// on keeps the list, the line counts what is really on disk ("2 of 3 kept"),
// a partial keep offers Retry, off lets the list go, and a kept list re-syncs
// when its page opens.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const toastError = vi.fn();
vi.mock("sonner", () => ({ toast: { error: (...a: unknown[]) => toastError(...a) } }));

const { KeepSwitch } = await import("./KeepSwitch");
const keep = await import("@/lib/music-keep");

type Item = { fileId: string; version: number | null; ext: string | null; workspaceId?: string | null };

/** A tiny model of src/main/music-cache.ts: what is on disk, and which lists are on. */
function fakeCache() {
  const disk = new Map<string, number>();
  const lists = new Set<string>();
  let fail: (id: string) => string | null = () => null;
  let hold: Promise<void> | null = null;
  const api = {
    musicKeep: vi.fn(async (items: Item[], listId?: string) => {
      if (listId) lists.add(listId);
      if (hold) {
        const h = hold;
        hold = null;
        await h;
        // Like main: the list was turned off while this ran, so it keeps nothing for it.
        if (listId && !lists.has(listId)) return { kept: 0, failed: 0, errors: ["cancelled"] };
      }
      const errors = new Set<string>();
      let kept = 0;
      let failed = 0;
      for (const it of items) {
        const why = fail(it.fileId);
        if (why) { failed++; errors.add(why); continue; }
        disk.set(it.fileId, 1000);
        kept++;
      }
      return { kept, failed, errors: [...errors] };
    }),
    musicUnkeep: vi.fn(async (ids: string[], listId?: string) => {
      if (listId) lists.delete(listId);
      for (const id of ids) disk.delete(id);
    }),
    musicKept: vi.fn(async (ids: string[]) =>
      Object.fromEntries(ids.filter((id) => disk.has(id)).map((id) => [id, { version: 1, bytes: disk.get(id)! }]))),
    musicKeptLists: vi.fn(async () => [...lists]),
  };
  return { api, disk, lists, setFail: (f: typeof fail) => { fail = f; }, holdNext: (p: Promise<void>) => { hold = p; } };
}

const item = (id: string) => ({
  file_id: id, position: 0, added_by: "u1", added_at: 1, name: `${id}.mp3`, size_bytes: 1000, extension: "mp3",
  meta: { title: `Song ${id}`, artist: "Kaya", duration_ms: 1000 },
});
const ITEMS = [item("a"), item("b"), item("c")];

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let cache: ReturnType<typeof fakeCache>;

beforeEach(() => {
  toastError.mockReset();
  cache = fakeCache();
  (window as unknown as { electronAPI: unknown }).electronAPI = cache.api;
  keep.resetKeptCache();
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

const flush = async () => { for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

async function render(items = ITEMS) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<KeepSwitch listId="l1" ws="ws_1" items={items} ready />); });
  await flush();
}
const q = (sel: string) => container!.querySelector<HTMLElement>(sel);
const sw = () => q('[data-testid="keep-switch"]') as HTMLButtonElement;
const status = () => q('[data-testid="keep-status"]')?.textContent ?? null;
const click = async (el: Element | null) => { expect(el).not.toBeNull(); await act(async () => { (el as HTMLElement).click(); }); await flush(); };

describe("Keep on this Mac switch", () => {
  it("labels the switch for the platform: Mac, PC or computer", async () => {
    for (const [platform, label] of [["darwin", "Keep on this Mac"], ["win32", "Keep on this PC"], ["linux", "Keep on this computer"]] as const) {
      document.documentElement.dataset.platform = platform;
      await render();
      expect(q("#music-keep-label")!.textContent).toBe(label);
      act(() => root!.unmount());
      container!.remove();
      root = null;
    }
    delete document.documentElement.dataset.platform;
  });

  it("on keeps every song of the list and shows N of M kept · size", async () => {
    await render();
    expect(sw().disabled).toBe(false);
    expect(sw().getAttribute("aria-checked")).toBe("false");
    expect(status()).toBeNull();
    await click(sw());
    expect(sw().getAttribute("aria-checked")).toBe("true");
    expect(cache.api.musicKeep).toHaveBeenCalledTimes(1);
    const [items, listId] = cache.api.musicKeep.mock.calls[0];
    expect(listId).toBe("l1");
    // Music items carry no version: main reads it from the file's metadata.
    expect(items[0]).toMatchObject({ fileId: "a", version: null, ext: "mp3", workspaceId: "ws_1", title: "Song a" });
    expect(status()).toMatch(/^3 of 3 kept · /);
    expect(q('[data-action="keep-retry"]')).toBeNull();
    expect(toastError).not.toHaveBeenCalled();
  });

  it("partial keep shows the real count and Retry; Retry keeps the rest", async () => {
    cache.setFail((id) => (id === "c" ? "disk_full" : null));
    await render();
    await click(sw());
    expect(status()).toMatch(/^2 of 3 kept · /);
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(String(toastError.mock.calls[0][0])).toContain("1 song isn’t kept.");
    expect(String(toastError.mock.calls[0][0])).toContain("This Mac is out of space.");
    cache.setFail(() => null);
    await click(q('[data-action="keep-retry"]'));
    expect(status()).toMatch(/^3 of 3 kept · /);
    expect(q('[data-action="keep-retry"]')).toBeNull();
  });

  it("off then on while a keep is still running ends with the list kept", async () => {
    let release!: () => void;
    cache.holdNext(new Promise<void>((r) => { release = r; }));
    await render();
    await click(sw()); // on: the first keep hangs
    await click(sw()); // off: the list is dropped under it
    await click(sw()); // on again, while the first keep still runs
    expect(sw().getAttribute("aria-checked")).toBe("true");
    release();
    await flush();
    expect(cache.api.musicKeep).toHaveBeenCalledTimes(2);
    expect(cache.lists.has("l1")).toBe(true);
    expect(status()).toMatch(/^3 of 3 kept · /);
    expect(sw().getAttribute("aria-checked")).toBe("true");
  });

  it("off while a keep runs stays off", async () => {
    let release!: () => void;
    cache.holdNext(new Promise<void>((r) => { release = r; }));
    await render();
    await click(sw());
    await click(sw());
    release();
    await flush();
    expect(cache.api.musicKeep).toHaveBeenCalledTimes(1);
    expect(cache.lists.has("l1")).toBe(false);
    expect(sw().getAttribute("aria-checked")).toBe("false");
  });

  it("off lets the list's songs go", async () => {
    await render();
    await click(sw());
    await click(sw());
    expect(sw().getAttribute("aria-checked")).toBe("false");
    expect(cache.api.musicUnkeep).toHaveBeenCalledWith(["a", "b", "c"], "l1");
    expect(status()).toBeNull();
  });

  it("a kept list re-syncs when its page opens, quietly", async () => {
    cache.lists.add("l1");
    cache.disk.set("a", 1000);
    cache.setFail((id) => (id === "b" ? "network" : null));
    await render();
    expect(sw().getAttribute("aria-checked")).toBe("true");
    expect(cache.api.musicKeep).toHaveBeenCalledTimes(1);
    expect(status()).toMatch(/^2 of 3 kept · /);
    // A background sync does not toast; the line and Retry say it.
    expect(toastError).not.toHaveBeenCalled();
    expect(q('[data-action="keep-retry"]')).not.toBeNull();
  });

  it("disabled with no keep bridge", async () => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    await render();
    expect(sw().disabled).toBe(true);
  });
});
