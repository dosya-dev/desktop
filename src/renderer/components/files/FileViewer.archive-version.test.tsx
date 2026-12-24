// A file inside an archive is asked for by its number, and the same number is
// another file in another version. So the pane works on one version, from the
// list it shows to the last request of a save or a download, whatever happens
// to the file in the meantime. These run the real viewer against a small server
// that keeps several versions of one zip. Same cases as the web copy
// (apps/web/src/components/file-viewer.archive-version.test.tsx).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nProvider } from "@/lib/i18n";
import en from "../../../i18n/messages/en.json";

const toastFns = { loading: vi.fn(), success: vi.fn(), error: vi.fn(), dismiss: vi.fn() };
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), toastFns) }));
// The picker virtualises its rows against a scroll element jsdom cannot size.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: (opts: { count: number }) => ({
    getTotalSize: () => opts.count * 36,
    getVirtualItems: () => Array.from({ length: opts.count }, (_, i) => ({ key: i, index: i, start: i * 36 })),
  }),
}));

const { FileViewer } = await import("./FileViewer");
const { primeApiBase } = await import("@/lib/api-client");

// The whole viewer is mounted for real, several times in one test.
vi.setConfig({ testTimeout: 30_000 });

const downloadFile = vi.fn();
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as { electronAPI?: unknown }).electronAPI = { getApiBase: async () => "https://api.test", downloadFile };
  await primeApiBase();
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
function unmount() {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
}
beforeEach(() => {
  downloadFile.mockReset().mockResolvedValue({ ok: false, canceled: true });
  for (const f of Object.values(toastFns)) f.mockReset();
});
afterEach(() => { unmount(); vi.unstubAllGlobals(); });

let inFlight = 0;
/** Does something, then waits for the requests it started and all that follows from their answers. */
async function settle(action: () => void) {
  await act(async () => { action(); });
  for (let quiet = 0; quiet < 4;) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    quiet = inFlight === 0 ? quiet + 1 : 0;
  }
}

type Entry = { name: string; bytes: string };
const DRAFT: Entry[] = [
  { name: "docs/a.txt", bytes: "a of the draft" },
  { name: "docs/contract-draft.txt", bytes: "the old draft" },
  { name: "draft.pdf", bytes: "%PDF draft" },
];
const SIGNED: Entry[] = [
  { name: "docs/a.txt", bytes: "a of the signed one" },
  { name: "docs/contract-signed.txt", bytes: "the signed contract" },
  { name: "signed.pdf", bytes: "%PDF signed" },
];
type Fetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

/** One stored zip with several versions, answering like the API does. */
function fakeServer({ lockToken = null as string | null } = {}) {
  const versions: { n: number; zip: Entry[] }[] = [{ n: 1, zip: DRAFT }, { n: 2, zip: SIGNED }];
  const gone = new Set<number>();
  const log: string[] = [];
  const stored: Entry[] = [];
  // GET answers of the list carry max-age=3600: Chromium keeps them by URL.
  const httpCache = new Map<string, string>();
  const hooks = { onSave: null as null | ((count: number) => void), versionsDown: false };

  const json = { "Content-Type": "application/json" };
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: json });
  const refuse = (error: string, status: number) => answer({ ok: false, error }, status);
  const newest = () => versions[versions.length - 1]!;

  const fetchFake: Fetch = async (input, init) => {
    const u = new URL(String(input), "https://api.test");
    const path = u.pathname + u.search;
    const method = init?.method ?? "GET";
    if (method === "GET" && httpCache.has(path)) return new Response(httpCache.get(path)!, { status: 200, headers: json });
    log.push(`${method} ${path}`);
    if (u.pathname === "/api/folders/tree") {
      return answer({ ok: true, folders: [{ id: "fld_dest", name: "Dest", parent_id: null, file_count: 0 }] });
    }
    if (u.pathname === "/api/folders/batch") {
      const { folders } = JSON.parse(String(init!.body)) as { folders: { name: string; parent_id: string | null }[] };
      return answer({ ok: true, folders: folders.map((f) => ({ ...f, id: `fld_${f.name}` })) });
    }
    // The file beside the zip, with three versions of its own.
    if (u.pathname === "/api/files/f0/versions") {
      return answer({ ok: true, current_version: 3, versions: [3, 2, 1].map((n) => ({ version_number: n, size_bytes: 10, created_at: n, uploader_name: null })) });
    }
    if (!u.pathname.startsWith("/api/files/f1")) return answer({ ok: true });
    if (lockToken && u.searchParams.get("ut") !== lockToken) {
      return refuse("This file is locked. Enter the lock password to access it.", 403);
    }
    if (u.pathname.endsWith("/versions")) {
      if (hooks.versionsDown) return refuse("Something went wrong", 500);
      return answer({
        ok: true, current_version: newest().n,
        versions: [...versions].reverse().map((v) => ({ version_number: v.n, size_bytes: 10, created_at: v.n, uploader_name: null })),
      });
    }
    if (u.pathname.includes("/archive")) {
      const asked = u.searchParams.get("version");
      const from = asked ? versions.find((v) => v.n === Number(asked) && !gone.has(v.n)) : newest();
      if (!from) return refuse("Version not found", 404);
      if (u.pathname.endsWith("/archive")) {
        const body = JSON.stringify({
          kind: "zip", archiveSize: 10, totalEntries: from.zip.length, truncated: false,
          entries: from.zip.map((e, i) => ({ i, name: e.name, size: e.bytes.length, csize: e.bytes.length, method: 0, dir: false, encrypted: false, mtime: null })),
        });
        httpCache.set(path, body);
        return new Response(body, { status: 200, headers: json });
      }
      if (u.pathname.endsWith("/archive/entry")) return new Response(from.zip[Number(u.searchParams.get("i"))]!.bytes, { status: 200 });
      if (u.pathname.endsWith("/archive/save")) {
        const { i, name } = JSON.parse(String(init!.body)) as { i: number; name: string };
        const bytes = from.zip[i]!.bytes;
        stored.push({ name, bytes });
        hooks.onSave?.(stored.length);
        return answer({ ok: true, file_id: `new_${stored.length}`, name, size_bytes: bytes.length }, 201);
      }
    }
    return answer({ ok: true });
  };
  /** Somebody else, a sync client or this person on another device uploads the zip again. */
  const upload = (zip: Entry[]) => { versions.push({ n: newest().n + 1, zip }); };
  const archiveRequests = () => log.filter((l) => l.includes("/archive"));
  return { fetchFake, log, stored, versions, gone, hooks, upload, archiveRequests };
}

function row(over: Record<string, unknown> = {}) {
  return {
    id: "f1", name: "bundle.zip", size_bytes: 512, mime_type: "application/zip", extension: "zip", region: "weur",
    created_at: 1, updated_at: 1, current_version: 2, lock_mode: "none", is_hidden: 0,
    uploader_name: "User", share_count: 0, comment_count: 0, ...over,
  };
}

const viewer = (file: ReturnType<typeof row>, props: Record<string, unknown>) =>
  createElement(I18nProvider, {
    initial: "en", initialMessages: en,
    children: createElement(FileViewer, {
      file, files: [file], workspaceId: "ws_1", onClose: () => {}, onNavigate: () => {}, ...props,
    } as never),
  });

async function open(fetchFake: Fetch, file = row(), props: Record<string, unknown> = {}) {
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    inFlight++;
    try { return await fetchFake(input, init); } finally { inFlight--; }
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await settle(() => root!.render(viewer(file, props)));
}

const q = (sel: string) => document.querySelector<HTMLElement>(sel);
async function click(el: Element | null | undefined) {
  expect(el).toBeTruthy();
  await settle(() => (el as HTMLElement).click());
}
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
const shown = () => /contract-\w+\.txt/.exec(q('[aria-label="Archive contents"]')?.textContent ?? "")?.[0];
const openDocs = () => click(q('[data-testid="archive-dir-docs"]'));
/** Choose Dest in the folder picker and confirm. */
async function pickDest() {
  await click(button("Dest"));
  await click(button("Save here"));
}
/** Saves entry 1 (the contract) out of the folder that is on show. */
async function saveContract() {
  await openDocs();
  const name = shown();
  await click(q('[data-testid="archive-entry-1"]'));
  await click(q('[data-testid="archive-save-entry"]'));
  await pickDest();
  return name;
}
const bytesOf = (zip: Entry[], name: string | undefined) => zip.find((e) => e.name.endsWith(`/${name}`))?.bytes;
const GONE = "This version no longer exists. Open the file again to see the newest one.";

describe("an archive and the version it is read from", () => {
  it("opened again after a new upload, a save stores the file that is on show", async () => {
    const s = fakeServer();
    await open(s.fetchFake);
    unmount();
    s.upload(DRAFT);
    // Chromium still holds the first list. The row is from a listing made before the upload.
    await open(s.fetchFake);
    const name = await saveContract();
    expect(name).toBe("contract-draft.txt");
    expect(s.stored).toEqual([{ name, bytes: bytesOf(DRAFT, name) }]);
  });

  it("a new version that lands while the archive is open does not change what a save stores", async () => {
    const s = fakeServer();
    await open(s.fetchFake);
    s.upload(DRAFT);
    const name = await saveContract();
    expect(name).toBe("contract-signed.txt");
    expect(s.stored).toEqual([{ name, bytes: bytesOf(SIGNED, name) }]);
  });

  it("a folder save stays with one version from its first file to its last", async () => {
    const s = fakeServer();
    await open(s.fetchFake);
    s.hooks.onSave = (count) => { if (count === 1) s.upload(DRAFT); };
    await click(q('[data-testid="archive-save-all"]'));
    await pickDest();
    expect(s.stored).toEqual(SIGNED.map((e) => ({ name: e.name.split("/").pop(), bytes: e.bytes })));
  });

  // The viewer stays open while the person steps through a folder, and the
  // version list of the next file takes a moment.
  it.each([
    ["its newest version", 0],
    ["an older version", 2],
  ])("reached from another file that showed %s, it is still read at its own", async (_what, stepsBack) => {
    const s = fakeServer();
    await open(s.fetchFake, row({ id: "f0", name: "other.bin", mime_type: "application/octet-stream", extension: "bin", current_version: 3 }));
    for (let i = 0; i < stepsBack; i++) {
      await settle(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" })); });
    }
    await settle(() => root!.render(viewer(row(), {})));
    expect(s.archiveRequests()).toEqual(["GET /api/files/f1/archive?version=2"]);
    const name = await saveContract();
    expect(name).toBe("contract-signed.txt");
    expect(s.stored).toEqual([{ name, bytes: bytesOf(SIGNED, name) }]);
  });

  it("names the version in every request and download, also for the newest one", async () => {
    const s = fakeServer();
    await open(s.fetchFake);
    await openDocs();
    await click(q('[data-testid="archive-entry-1"]'));
    expect(document.body.textContent).toContain("the signed contract");
    await click(q('[data-testid="archive-save-entry"]'));
    await pickDest();
    await click(q('[data-testid="archive-save-dir-docs"]'));
    await pickDest();
    await click(q('[data-testid="archive-save-all"]'));
    await pickDest();
    await click(q('[data-testid="archive-save-entry"]')!.previousElementSibling);
    expect(downloadFile).toHaveBeenCalledWith("f1", "contract-signed.txt", 2, 1, undefined);
    await click(q('[data-testid="archive-entry-2"]'));
    expect(q("iframe")!.getAttribute("src")).toMatch(/[?&]version=2#toolbar=1$/);

    // 1 list, 1 preview, 1 single save, 2 of the folder, 3 of everything.
    expect(s.archiveRequests()).toHaveLength(8);
    expect(s.archiveRequests().filter((l) => !/[?&]version=2(&|$)/.test(l))).toEqual([]);
  });

  it("the number from the listing serves when the version list cannot be read", async () => {
    const s = fakeServer();
    s.hooks.versionsDown = true;
    await open(s.fetchFake);
    s.upload(DRAFT);
    const name = await saveContract();
    expect(name).toBe("contract-signed.txt");
    expect(s.stored).toEqual([{ name, bytes: bytesOf(SIGNED, name) }]);
  });

  it("lists nothing while no version is known, and says so with a way to try again", async () => {
    const s = fakeServer();
    s.hooks.versionsDown = true;
    // A row that came without its version: nothing says which one a list would be of.
    await open(s.fetchFake, row({ current_version: undefined }));
    expect(s.archiveRequests()).toEqual([]);
    s.hooks.versionsDown = false;
    await click(q("[data-error-retry]"));
    const name = await saveContract();
    expect(name).toBe("contract-signed.txt");
    await click(q('[data-testid="archive-save-entry"]')!.previousElementSibling);
    expect(downloadFile).toHaveBeenCalledWith("f1", "contract-signed.txt", 2, 1, undefined);
    expect(s.archiveRequests().filter((l) => !/[?&]version=2(&|$)/.test(l))).toEqual([]);
  });

  it("a version that is gone stops the folder save and says so", async () => {
    const s = fakeServer();
    await open(s.fetchFake);
    // Old versions are removed when a file has too many of them.
    s.hooks.onSave = () => { s.upload(DRAFT); s.gone.add(2); };
    await click(q('[data-testid="archive-save-all"]'));
    await pickDest();
    expect(s.stored).toEqual([{ name: "a.txt", bytes: "a of the signed one" }]);
    expect(toastFns.error).toHaveBeenCalledTimes(1);
    expect(toastFns.error.mock.calls[0]).toEqual(["Saved 1 file, 2 failed", { description: `docs/contract-signed.txt: ${GONE}` }]);
    // One refusal is the answer for all that are left.
    expect(s.log.filter((l) => l.includes("/archive/save"))).toHaveLength(2);
  });

  it("saving one file out of a version that is gone stores nothing and says why", async () => {
    const s = fakeServer();
    await open(s.fetchFake);
    s.upload(DRAFT);
    s.gone.add(2);
    await saveContract();
    expect(s.stored).toEqual([]);
    expect(toastFns.error.mock.calls).toEqual([["Could not save this file", { description: GONE }]]);
  });

  it("an older version that is gone says so in place of its list, and offers no download of it", async () => {
    const s = fakeServer();
    await open(s.fetchFake);
    s.gone.add(1);
    // Down puts the next older version on show.
    await settle(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" })); });
    expect(s.archiveRequests()).toEqual(["GET /api/files/f1/archive?version=2", "GET /api/files/f1/archive?version=1"]);
    expect(container!.textContent).toContain(GONE);
    expect(container!.textContent).not.toContain("Download the file");
  });
});

describe("a locked file opened with its password", () => {
  it("shows a picture with the unlock token", async () => {
    const s = fakeServer({ lockToken: "tok/1+2" });
    await open(s.fetchFake, row({ name: "photo.jpg", mime_type: "image/jpeg", extension: "jpg", lock_mode: "full_lock" }), { unlockToken: "tok/1+2" });
    const src = new URL(q('img[alt="photo.jpg"]')!.getAttribute("src")!);
    expect(src.pathname).toBe("/api/files/f1/thumb");
    expect(src.searchParams.get("ut")).toBe("tok/1+2");
  });

  it("downloads with the unlock token", async () => {
    const s = fakeServer({ lockToken: "tok/1+2" });
    await open(s.fetchFake, row({ name: "photo.jpg", mime_type: "image/jpeg", extension: "jpg", lock_mode: "full_lock" }), { unlockToken: "tok/1+2" });
    await click(q('button[title="Download"]'));
    expect(downloadFile).toHaveBeenCalledTimes(1);
    expect(downloadFile.mock.calls[0]!.at(-1)).toBe("tok/1+2");
  });

  it("reads a PDF with the unlock token", async () => {
    const s = fakeServer({ lockToken: "tok/1+2" });
    await open(s.fetchFake, row({ name: "contract.pdf", mime_type: "application/pdf", extension: "pdf", lock_mode: "full_lock" }), { unlockToken: "tok/1+2" });
    expect(new URL(q("iframe")!.getAttribute("src")!).searchParams.get("ut")).toBe("tok/1+2");
  });

  it("lists, previews and saves out of an archive with the unlock token", async () => {
    const s = fakeServer({ lockToken: "tok/1+2" });
    await open(s.fetchFake, row({ lock_mode: "full_lock" }), { unlockToken: "tok/1+2" });
    const name = await saveContract();
    expect(name).toBe("contract-signed.txt");
    expect(document.body.textContent).toContain("the signed contract");
    expect(s.stored).toEqual([{ name, bytes: bytesOf(SIGNED, name) }]);
    await click(q('[data-testid="archive-save-all"]'));
    await pickDest();
    expect(s.stored).toHaveLength(4);
    await click(q('[data-testid="archive-entry-2"]'));
    expect(new URL(q("iframe")!.getAttribute("src")!).searchParams.get("ut")).toBe("tok/1+2");
  });
});
