import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  libraryRequestPath, mergeLibraryPages, formatItemDate, kindForFilter, sortOptionsFor, plural,
  defaultLayoutFor, loadLibraryLayouts, saveLibraryLayout, LIBRARY_LAYOUT_KEY,
  LIBRARY_PAGE_SIZE, cursorDepth, libraryQueryKey, copyKind, isVideoItem, takenIsWallClockOf, type LibraryPage, type LibraryItem,
} from "./library-request.ts";
import { setTranslator } from "./locale-state.ts";
import { makeT } from "../../i18n/translator.ts";

// The labels are catalog messages: translate them in English, as the app does.
const enMessages = JSON.parse(readFileSync(new URL("../../i18n/messages/en.json", import.meta.url), "utf8"));
setTranslator(makeT("en", enMessages, enMessages));

function item(id: string, taken_at = 0): LibraryItem {
  return {
    id, name: `${id}.jpg`, size_bytes: 1, mime_type: "image/jpeg", extension: ".jpg", region: "eu",
    created_at: taken_at, updated_at: taken_at, current_version: 1, lock_mode: "none", is_hidden: 0,
    hidden_mode: "none", uploaded_by: "u1", uploader_name: "Me", share_count: 0, comment_count: 0,
    is_synced: 0, origin: null, folder_id: null, taken_at,
  };
}

test("kindForFilter maps the sidebar's type filters to a library kind", () => {
  assert.equal(kindForFilter("images"), "photos");
  assert.equal(kindForFilter("videos"), "videos");
  assert.equal(kindForFilter("documents"), "documents");
  assert.equal(kindForFilter("starred"), null);
});

test("sortOptionsFor labels the primary date per kind", () => {
  assert.equal(sortOptionsFor("videos")[0].label, "Date created · newest");
  assert.equal(sortOptionsFor("photos")[1].label, "Date taken · oldest");
});

test("plural formats the noun for the kind and count", () => {
  assert.equal(plural("documents", 1), "1 document");
  assert.equal(plural("videos", 23), "23 videos");
});

test("libraryRequestPath builds the first page and adds kind/q/cursor only when present", () => {
  assert.equal(
    libraryRequestPath({ workspaceId: "ws_1", kind: "photos", sort: "taken_desc", q: "" }, null),
    `/api/library?workspace_id=ws_1&kind=photos&limit=${LIBRARY_PAGE_SIZE}&sort=taken_desc`,
  );
  assert.equal(
    libraryRequestPath({ workspaceId: "ws_1", kind: "documents", sort: "taken_asc", q: "ice" }, "abc"),
    `/api/library?workspace_id=ws_1&kind=documents&limit=${LIBRARY_PAGE_SIZE}&sort=taken_asc&q=ice&cursor=abc`,
  );
});

test("mergeLibraryPages continues a month across pages and keeps first-page counts", () => {
  const p1: LibraryPage = {
    ok: true, kind: "photos", total: 5, counts: { "2024-07": 2, "2024-06": 3 }, can_lock: true,
    months: [
      { key: "2024-07", label: "July 2024", files: [item("a", 7), item("b", 6)] },
      { key: "2024-06", label: "June 2024", files: [item("c", 5)] },
    ],
    next_cursor: "cur1",
  };
  const p2: LibraryPage = { ok: true, kind: "photos", months: [{ key: "2024-06", label: "June 2024", files: [item("d", 4), item("e", 3)] }], next_cursor: null };
  const lib = mergeLibraryPages([p1, p2]);
  assert.deepEqual(lib.months.map((m) => m.key), ["2024-07", "2024-06"]);
  assert.deepEqual(lib.months[1].files.map((f) => f.id), ["c", "d", "e"]);
  assert.equal(lib.months[1].count, 3);
  assert.equal(lib.total, 5);
  assert.equal(lib.loaded, 5);
  assert.equal(lib.hasMore, false);
  assert.equal(lib.canLock, true);
  // The page cap dropped the head page: its totals come from the saved meta.
  const tail = mergeLibraryPages([p2], { total: 5, counts: p1.counts, can_lock: true });
  assert.equal(tail.total, 5);
  assert.equal(tail.canLock, true);
  assert.equal(tail.months[0].count, 3);
  const partial = mergeLibraryPages([p1]);
  assert.equal(partial.hasMore, true);
  assert.equal(partial.months[1].count, 3);
  assert.equal(partial.months[1].files.length, 1);
  assert.deepEqual(mergeLibraryPages([]).months, []);
});

test("mergeLibraryPages deduplicates files across pages", () => {
  const p1: LibraryPage = {
    ok: true, kind: "photos", total: 4, counts: { "2024-07": 2, "2024-06": 2 },
    months: [
      { key: "2024-07", label: "July 2024", files: [item("a", 7), item("b", 6)] },
      { key: "2024-06", label: "June 2024", files: [item("c", 5)] },
    ],
    next_cursor: "cur1",
  };
  const p2: LibraryPage = { ok: true, kind: "photos", months: [{ key: "2024-06", label: "June 2024", files: [item("c", 5), item("d", 4)] }], next_cursor: null };
  const lib = mergeLibraryPages([p1, p2]);
  assert.deepEqual(lib.files.map((f) => f.id), ["a", "b", "c", "d"]);
});

test("formatItemDate renders a short date", () => {
  assert.equal(formatItemDate(1718445600), "Jun 15, 2024");
});

// ── Per-kind layout preference ─────────────────────────────
// `node --test` has no DOM, so the helpers get the smallest localStorage that
// satisfies them: getItem/setItem/removeItem/clear over a Map. Installed once
// on globalThis and cleared before each layout test, so one test's saved
// preference never leaks into the next.

interface StorageStub {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  clear(): void;
}

function installStorage(): { store: Map<string, string>; fail: (on: boolean) => void } {
  const store = new Map<string, string>();
  let failing = false;
  const stub: StorageStub = {
    getItem: (key) => (store.has(key) ? store.get(key)! : null),
    setItem: (key, value) => {
      if (failing) throw new Error("QuotaExceededError");
      store.set(key, value);
    },
    removeItem: (key) => { store.delete(key); },
    clear: () => { store.clear(); },
  };
  (globalThis as unknown as { localStorage: StorageStub }).localStorage = stub;
  return { store, fail: (on: boolean) => { failing = on; } };
}

const storage = installStorage();

function resetStorage() {
  storage.fail(false);
  globalThis.localStorage.clear();
}

test("defaultLayoutFor puts documents in a list and photos/videos in a grid", () => {
  resetStorage();
  assert.equal(defaultLayoutFor("documents"), "list");
  assert.equal(defaultLayoutFor("photos"), "grid");
  assert.equal(defaultLayoutFor("videos"), "grid");
});

test("loadLibraryLayouts falls back to the per-kind defaults with nothing saved", () => {
  resetStorage();
  assert.deepEqual(loadLibraryLayouts(), { photos: "grid", videos: "grid", documents: "list" });
});

test("saveLibraryLayout round-trips through loadLibraryLayouts", () => {
  resetStorage();
  saveLibraryLayout("photos", "list");
  assert.deepEqual(loadLibraryLayouts(), { photos: "list", videos: "grid", documents: "list" });
});

test("saveLibraryLayout read-merge-writes: setting one kind never disturbs another", () => {
  resetStorage();
  saveLibraryLayout("photos", "list");
  saveLibraryLayout("videos", "list");
  saveLibraryLayout("documents", "grid");
  assert.deepEqual(loadLibraryLayouts(), { photos: "list", videos: "list", documents: "grid" });
});

test("loadLibraryLayouts falls back to the defaults on garbage JSON without throwing", () => {
  resetStorage();
  globalThis.localStorage.setItem(LIBRARY_LAYOUT_KEY, "{not json");
  assert.deepEqual(loadLibraryLayouts(), { photos: "grid", videos: "grid", documents: "list" });
});

test("loadLibraryLayouts ignores an unknown kind and an invalid layout value", () => {
  resetStorage();
  globalThis.localStorage.setItem(LIBRARY_LAYOUT_KEY, JSON.stringify({ photos: "list", bogus_kind: "grid", videos: "sideways" }));
  assert.deepEqual(loadLibraryLayouts(), { photos: "list", videos: "grid", documents: "list" });
});

test("loadLibraryLayouts falls back to the defaults when the saved JSON is null or an array", () => {
  resetStorage();
  globalThis.localStorage.setItem(LIBRARY_LAYOUT_KEY, "null");
  assert.deepEqual(loadLibraryLayouts(), { photos: "grid", videos: "grid", documents: "list" });
  globalThis.localStorage.setItem(LIBRARY_LAYOUT_KEY, "[]");
  assert.deepEqual(loadLibraryLayouts(), { photos: "grid", videos: "grid", documents: "list" });
});

test("saveLibraryLayout swallows a storage write failure instead of throwing", () => {
  resetStorage();
  storage.fail(true);
  assert.doesNotThrow(() => saveLibraryLayout("photos", "list"));
  storage.fail(false);
});

test("past the page cap, loaded still counts the pages dropped from the front", () => {
  // The window holds only the last page; two full pages were dropped before it.
  const tail: LibraryPage = { ok: true, kind: "photos", months: [{ key: "2024-06", label: "June 2024", files: [item("x", 1), item("y", 0)] }], next_cursor: null };
  const lib = mergeLibraryPages([tail], { total: 2 * LIBRARY_PAGE_SIZE + 2, counts: {}, can_lock: false }, 2 * LIBRARY_PAGE_SIZE);
  assert.equal(lib.loaded, 2 * LIBRARY_PAGE_SIZE + 2);
  assert.equal(lib.loaded, lib.total);
  assert.equal(lib.files.length, 2);
});

test("cursorDepth counts the pages before a cursor", () => {
  assert.equal(cursorDepth({ prev: null }), 0);
  assert.equal(cursorDepth({ prev: { prev: { prev: null } } }), 2);
  assert.equal(cursorDepth(undefined), 0);
});

test("mergeLibraryPages places a window that starts mid-month inside the whole month", () => {
  const item = (id: string) => ({ id } as LibraryItem);
  const counts = { "2024-07": 50, "2024-06": 100, "2024-05": 10 };
  // 60 skipped: 50 in July, 10 into June. The window ends inside June.
  const mid: LibraryPage = { ok: true, months: [{ key: "2024-06", label: "June", files: ["a", "b"].map(item) }], next_cursor: "x" };
  assert.equal(mergeLibraryPages([mid], { counts }, 60, "desc").months[0].offset, 10);
  // The window holds June's end and May: June's start is its count minus what is loaded.
  const end: LibraryPage = {
    ok: true, next_cursor: null,
    months: [{ key: "2024-06", label: "June", files: ["a", "b"].map(item) }, { key: "2024-05", label: "May", files: ["c"].map(item) }],
  };
  assert.equal(mergeLibraryPages([end], { counts }, 148, "desc").months[0].offset, 98);
  // Ascending feed: May then June come before July.
  const asc: LibraryPage = { ok: true, months: [{ key: "2024-07", label: "July", files: ["a"].map(item) }], next_cursor: "x" };
  assert.equal(mergeLibraryPages([asc], { counts }, 120, "asc").months[0].offset, 10);
  // Nothing skipped: no offset at all.
  assert.equal(mergeLibraryPages([mid], { counts }, 0).months[0].offset, undefined);
});

// ── Album options: opt-in, Files feeds keep their request and key ──

test("Files feeds keep their exact request path and query key", () => {
  const view = { workspaceId: "ws1", kind: "photos", sort: "taken_desc", q: "" } as const;
  assert.equal(libraryRequestPath(view, null), "/api/library?workspace_id=ws1&kind=photos&limit=60&sort=taken_desc");
  assert.deepEqual(libraryQueryKey(view), ["library", "ws1", "photos", "taken_desc", ""]);
});

test("media kind with archived and filter go on the library request with the viewer's zone", () => {
  const view = { workspaceId: "ws1", kind: "media", sort: "taken_desc", q: "", archived: "exclude", filter: "favourites" } as const;
  const path = libraryRequestPath(view, "c1", 180);
  const url = new URL(path, "https://x.test");
  assert.equal(url.pathname, "/api/library");
  assert.equal(url.searchParams.get("kind"), "media");
  assert.equal(url.searchParams.get("archived"), "exclude");
  assert.equal(url.searchParams.get("filter"), "favourites");
  assert.equal(url.searchParams.get("tz_offset"), "180");
  assert.equal(url.searchParams.get("cursor"), "c1");
});

test("archived only", () => {
  const view = { workspaceId: "ws1", kind: "media", sort: "uploaded_desc", q: "", archived: "only" } as const;
  assert.equal(new URL(libraryRequestPath(view, null, 0), "https://x.test").searchParams.get("archived"), "only");
});

test("an album feed reads the album's items route, paged and sorted, without kind or search", () => {
  const view = { workspaceId: "ws 1", kind: "media", sort: "uploaded_desc", q: "ignored", albumId: "alb/1" } as const;
  const url = new URL(libraryRequestPath(view, "cur", -60), "https://x.test");
  assert.equal(url.pathname, "/api/albums/alb%2F1/items");
  assert.equal(url.searchParams.get("workspace_id"), "ws 1");
  assert.equal(url.searchParams.get("sort"), "uploaded_desc");
  assert.equal(url.searchParams.get("limit"), "60");
  assert.equal(url.searchParams.get("cursor"), "cur");
  assert.equal(url.searchParams.get("tz_offset"), "-60");
  assert.equal(url.searchParams.has("kind"), false);
  assert.equal(url.searchParams.has("q"), false);
});

test("the query key gains one trailing object only with an album option, so index 2 stays the kind", () => {
  const view = { workspaceId: "ws1", kind: "media", sort: "taken_desc", q: "", archived: "only", albumId: "a1" } as const;
  const key = libraryQueryKey(view);
  assert.equal(key[2], "media");
  assert.deepEqual(key[5], { archived: "only", filter: null, albumId: "a1" });
  assert.notDeepEqual(libraryQueryKey({ ...view, archived: "exclude" }), key);
});

test("copyKind lets a mixed feed borrow the photos words; isVideoItem tells videos apart", () => {
  assert.equal(copyKind("media"), "photos");
  assert.equal(copyKind("documents"), "documents");
  assert.equal(isVideoItem({ name: "a.jpg", mime_type: "video/mp4" }), true);
  assert.equal(isVideoItem({ name: "a.MOV" }), true);
  assert.equal(isVideoItem({ name: "a.jpg" }), false);
  assert.equal(isVideoItem({ name: "noext" }), false);
});

test("a row's wall-clock flag follows the server, else the kind", () => {
  const base = item("a");
  assert.equal(takenIsWallClockOf({ ...base, taken_is_wall_clock: false }, "photos"), false);
  assert.equal(takenIsWallClockOf({ ...base, taken_is_wall_clock: true }, "videos"), true);
  assert.equal(takenIsWallClockOf(base, "media"), true);
  assert.equal(takenIsWallClockOf({ ...base, name: "a.mp4", mime_type: "video/mp4" }, "media"), false);
});
