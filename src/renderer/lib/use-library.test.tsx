import { describe, it, expect, vi, beforeEach, beforeAll, afterEach } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const get = vi.fn();
vi.mock("@/lib/api-client", () => ({
  api: { get: (path: string) => get(path) },
  ApiError: class ApiError extends Error {},
}));

import {
  useLibrary, type LibraryResult,
  refreshLibraryAfterSync, rememberLibraryHeadMeta, clearLibraryHeadMeta, libraryHeadMetaSize, libraryHeadMetaFor,
  noteLibraryVisibleFiles, resetLibrarySyncCheck,
} from "./use-library";
import { libraryQueryKey, type LibraryPage, type LibraryView } from "./library-request";

const view = { workspaceId: "ws1", kind: "photos", sort: "taken_desc", q: "" } as const;
const key = libraryQueryKey(view);

const head = (total: number): LibraryPage => ({
  ok: true, total, counts: { "2024-06": total }, next_cursor: "c1",
  months: [{ key: "2024-06", label: "June", files: [] }],
});
const tail: LibraryPage = { ok: true, next_cursor: "c3", months: [{ key: "2024-06", label: "June", files: [] }] };

/** A library query on screen whose window no longer holds the head page. */
function seed() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(key, { pages: [tail], pageParams: [{ cursor: "c2", prev: { cursor: "c1", prev: { cursor: null, prev: null } } }] });
  const query = qc.getQueryCache().find({ queryKey: key })!;
  vi.spyOn(query, "getObserversCount").mockReturnValue(1);
  const invalidate = vi.spyOn(qc, "invalidateQueries").mockResolvedValue();
  return { qc, invalidate };
}

describe("refreshLibraryAfterSync with the head page dropped", () => {
  beforeEach(() => {
    get.mockReset();
    clearLibraryHeadMeta();
  });

  it("only marks the window stale when the fresh head's totals match the remembered ones", async () => {
    rememberLibraryHeadMeta(key, { total: 500, counts: { "2024-06": 500 } });
    get.mockImplementation((path: string) => Promise.resolve(path.includes("cursor=") ? tail : head(500)));
    const { qc, invalidate } = seed();
    await refreshLibraryAfterSync(qc);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: key, exact: true, refetchType: "none" });
  });

  it("refetches when the totals moved", async () => {
    rememberLibraryHeadMeta(key, { total: 500, counts: { "2024-06": 500 } });
    get.mockResolvedValue(head(501));
    const { qc, invalidate } = seed();
    await refreshLibraryAfterSync(qc);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: key, exact: true });
  });

  it("refetches when there is nothing remembered to compare with", async () => {
    get.mockResolvedValue(head(500));
    const { qc, invalidate } = seed();
    await refreshLibraryAfterSync(qc);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: key, exact: true });
  });
});

describe("refreshLibraryAfterSync looks inside the window", () => {
  const file = (id: string, version: number, name = `${id}.jpg`) =>
    ({ id, current_version: version, name }) as LibraryPage["months"][number]["files"][number];
  const page = (files: ReturnType<typeof file>[], next: string | null, totals = false): LibraryPage => ({
    ok: true, next_cursor: next, months: [{ key: "2024-06", label: "June", files }],
    ...(totals ? { total: 3, counts: { "2024-06": 3 } } : {}),
  });

  /** On screen: the head page and page 2. */
  function seedTwo(p2: LibraryPage) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const HEAD = { cursor: null, prev: null };
    qc.setQueryData(key, { pages: [page([file("a", 1)], "c1", true), p2], pageParams: [HEAD, { cursor: "c1", prev: HEAD }] });
    vi.spyOn(qc.getQueryCache().find({ queryKey: key })!, "getObserversCount").mockReturnValue(1);
    const invalidate = vi.spyOn(qc, "invalidateQueries").mockResolvedValue();
    return { qc, invalidate };
  }

  beforeEach(() => {
    get.mockReset();
    clearLibraryHeadMeta();
  });

  const serve = (p2: LibraryPage) =>
    get.mockImplementation((path: string) => Promise.resolve(path.includes("cursor=c1") ? p2 : page([file("a", 1)], "c1", true)));

  it("marks it stale only when every page in the window is the same", async () => {
    const { qc, invalidate } = seedTwo(page([file("b", 1), file("c", 1)], null));
    serve(page([file("b", 1), file("c", 1)], null));
    await refreshLibraryAfterSync(qc);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: key, exact: true, refetchType: "none" });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("refetches on a new version on page 2 with the head unchanged", async () => {
    const { qc, invalidate } = seedTwo(page([file("b", 1), file("c", 1)], null));
    serve(page([file("b", 2), file("c", 1)], null));
    await refreshLibraryAfterSync(qc);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: key, exact: true });
  });

  it("refetches on a rename on page 2 with the head unchanged", async () => {
    const { qc, invalidate } = seedTwo(page([file("b", 1), file("c", 1)], null));
    serve(page([file("b", 1), file("c", 1, "renamed.jpg")], null));
    await refreshLibraryAfterSync(qc);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: key, exact: true });
  });

  it("refetches on a change inside a window whose head was dropped, totals unchanged", async () => {
    rememberLibraryHeadMeta(key, { total: 500, counts: { "2024-06": 500 } });
    get.mockImplementation((path: string) =>
      Promise.resolve(path.includes("cursor=") ? { ...tail, months: [{ key: "2024-06", label: "June", files: [file("z", 2)] }] } : head(500)));
    const { qc, invalidate } = seed();
    await refreshLibraryAfterSync(qc);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: key, exact: true });
  });
});

describe("refreshLibraryAfterSync cost on an unchanged 20-page window", () => {
  const pg = (i: number, totals = false): LibraryPage => ({
    ok: true, next_cursor: `c${i + 1}`,
    months: [{ key: "2024-06", label: "June", files: [{ id: `f${i}`, current_version: 1, name: `f${i}.jpg` } as LibraryPage["months"][number]["files"][number]] }],
    ...(totals ? { total: 20, counts: { "2024-06": 20 } } : {}),
  });
  const setVisibility = (v: "visible" | "hidden") =>
    Object.defineProperty(document, "visibilityState", { value: v, configurable: true });

  function seedWindow() {
    const qc = new QueryClient();
    const pages = Array.from({ length: 20 }, (_, i) => pg(i, i === 0));
    const pageParams = pages.map((_, i) => ({ cursor: i === 0 ? null : `c${i}`, prev: null }));
    qc.setQueryData(key, { pages, pageParams });
    vi.spyOn(qc.getQueryCache().find({ queryKey: key })!, "getObserversCount").mockReturnValue(1);
    const invalidate = vi.spyOn(qc, "invalidateQueries").mockResolvedValue();
    get.mockImplementation((p: string) => {
      const m = /cursor=c(\d+)/.exec(p);
      return Promise.resolve(pg(m ? Number(m[1]) : 0, !m));
    });
    return { qc, invalidate };
  }

  beforeEach(() => {
    get.mockReset();
    clearLibraryHeadMeta();
    resetLibrarySyncCheck();
  });
  afterEach(() => setVisibility("visible"));

  it("costs nothing while hidden, and one check when shown again", async () => {
    setVisibility("hidden");
    const { qc, invalidate } = seedWindow();
    await Promise.all([refreshLibraryAfterSync(qc), refreshLibraryAfterSync(qc)]);
    expect(get).toHaveBeenCalledTimes(0);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: key, exact: true, refetchType: "none" });
    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 0));
    expect(get.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it("costs at most 3 GETs per settle while visible, and overlapping settles share one check", async () => {
    const { qc, invalidate } = seedWindow();
    await Promise.all([refreshLibraryAfterSync(qc), refreshLibraryAfterSync(qc)]);
    // The second settle landed during the first check: one more round, not a parallel one.
    expect(get.mock.calls.length).toBeLessThanOrEqual(6);
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: key, exact: true });
    get.mockClear();
    await refreshLibraryAfterSync(qc);
    expect(get.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it("checks the pages holding the mounted rows", async () => {
    const { qc, invalidate } = seedWindow();
    noteLibraryVisibleFiles(JSON.stringify(key), { first: "f12", last: "f13" });
    await refreshLibraryAfterSync(qc);
    expect(get.mock.calls.map((c) => /cursor=(c\d+)/.exec(c[0])?.[1] ?? "head")).toEqual(["head", "c12", "c13"]);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: key, exact: true, refetchType: "none" });
  });

  it("refetches when a page holding mounted rows changed", async () => {
    const { qc, invalidate } = seedWindow();
    noteLibraryVisibleFiles(JSON.stringify(key), { first: "f12", last: "f12" });
    get.mockImplementation((p: string) => {
      const m = /cursor=c(\d+)/.exec(p);
      const page = pg(m ? Number(m[1]) : 0, !m);
      if (m?.[1] === "12") page.months[0].files[0] = { ...page.months[0].files[0], current_version: 2 };
      return Promise.resolve(page);
    });
    await refreshLibraryAfterSync(qc);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: key, exact: true });
  });
});

describe("remembered library heads", () => {
  it("keep only the 50 most recent keys, and clear at logout", () => {
    clearLibraryHeadMeta();
    for (let i = 0; i < 60; i++) rememberLibraryHeadMeta(["library", "ws", "photos", "taken_desc", `q${i}`], { total: i });
    expect(libraryHeadMetaSize()).toBe(50);
    expect(libraryHeadMetaFor(["library", "ws", "photos", "taken_desc", "q0"])).toBeUndefined();
    expect(libraryHeadMetaFor(["library", "ws", "photos", "taken_desc", "q59"])?.total).toBe(59);
    clearLibraryHeadMeta();
    expect(libraryHeadMetaSize()).toBe(0);
  });
});

describe("useLibrary across a workspace switch", () => {
  beforeAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  it("does not keep the old workspace's photos as placeholder data", async () => {
    get.mockReset();
    const photo = { id: "old-photo" } as LibraryPage["months"][number]["files"][number];
    let pending: (p: LibraryPage) => void = () => {};
    get.mockImplementation((path: string) =>
      path.includes("workspace_id=ws1")
        ? Promise.resolve({ ...head(1), next_cursor: null, months: [{ key: "2024-06", label: "June", files: [photo] }] })
        : new Promise<LibraryPage>((r) => { pending = r; }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let result: LibraryResult | null = null;
    function Probe({ v }: { v: LibraryView }) {
      result = useLibrary(v);
      return null;
    }
    const host = document.createElement("div");
    const root = createRoot(host);
    const render = (v: LibraryView) => act(async () => root.render(<QueryClientProvider client={qc}><Probe v={v} /></QueryClientProvider>));
    await render({ ...view });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(result!.files.map((f) => f.id)).toEqual(["old-photo"]);
    await render({ ...view, workspaceId: "ws2" });
    expect(result!.files).toEqual([]);
    expect(result!.isLoading).toBe(true);
    pending(head(0));
    await act(async () => root.unmount());
  });
});
