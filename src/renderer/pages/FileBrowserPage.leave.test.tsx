import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { get, post, toast, upload, ApiErr, ws } = vi.hoisted(() => {
  class ApiErr extends Error { status: number; constructor(m: string, s: number) { super(m); this.status = s; } }
  return { ws: { id: "ws1" }, get: vi.fn(), post: vi.fn(), upload: vi.fn(), ApiErr, toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } };
});
vi.mock("@/lib/api-client", () => ({
  api: { get, post, put: vi.fn(async () => ({ ok: true })), delete: vi.fn(async () => ({ ok: true })) },
  apiBase: () => "https://api.example.com", apiRequest: vi.fn(async () => ({ ok: true })), ApiError: ApiErr, NetworkError: class extends Error {},
}));
vi.mock("@/lib/workspace-context", () => ({ useWorkspace: () => ({ active: { id: ws.id, name: "Team" }, workspaces: [], setActive: () => {} }) }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { id: "u1", name: "Sam", email: "s@x" }, isAuthenticated: true, isLoading: false, logout: vi.fn() }) }));
vi.mock("@/lib/use-permissions", () => ({ usePermissions: () => ({ can: () => true, userId: "u1" }) }));
vi.mock("@/components/files/FilePreviewImage", () => ({ FilePreviewImage: ({ fallback }: { fallback?: React.ReactNode }) => fallback ?? null }));
vi.mock("@/components/files/FileViewer", () => ({ FileViewer: () => null, downloadViaDialog: vi.fn() }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), toast) }));
vi.mock("@/lib/upload-in-parts", async (orig) => ({ ...(await orig<typeof import("@/lib/upload-in-parts")>()), uploadFileInParts: upload }));
import { FileBrowserPage } from "./FileBrowserPage";
import { SESSION_RESET_EVENT } from "@/lib/session-reset";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as { electronAPI: unknown }).electronAPI = new Proxy({}, { get: (_t, k) => (k === "setUploadsRunning" ? running : k === "reportUploadFinished" ? finished : vi.fn(async () => undefined)) });
});
const running = vi.fn();
const finished = vi.fn();
type Call = { name: string; ws: string; folder: string | null; signal?: AbortSignal; finish: () => void; fail: () => void };
let calls: Call[] = [];
let done: string[] = [];
let root: Root | null = null; let container: HTMLDivElement | null = null;
beforeEach(() => {
  localStorage.clear(); ws.id = "ws1"; calls = []; done = [];
  for (const f of [running, finished, get, post, upload, toast.success, toast.error, toast.info, toast.warning]) f.mockReset();
  get.mockImplementation(async (p: string) => p.startsWith("/api/files?") ? {
    ok: true, folders: [], files: [], breadcrumbs: [], pagination: { page: 1, per_page: 100, total_files: 0, total_pages: 1 }, can_lock: true, can_hide: true, folder_view_only: false,
  } : { ok: true, files: [], folders: [] });
  // What the real helper does with its signal: "Cancelled" when aborted.
  upload.mockImplementation((req: { fileName: string; workspaceId: string; folderId: string | null; signal?: AbortSignal }) => new Promise((resolve, reject) => {
    const cancelled = () => { const e = new Error("Cancelled"); e.name = "Cancelled"; reject(e); };
    if (req.signal?.aborted) { cancelled(); return; }
    req.signal?.addEventListener("abort", cancelled, { once: true });
    calls.push({ name: req.fileName, ws: req.workspaceId, folder: req.folderId, signal: req.signal, fail: () => { done.push(req.fileName); reject(new Error("Not enough space")); }, finish: () => { done.push(req.fileName); resolve({ fileId: `id-${req.fileName}` }); } });
  }));
});
afterEach(() => { window.dispatchEvent(new Event(SESSION_RESET_EVENT)); if (root) act(() => root!.unmount()); container?.remove(); root = null; container = null; });
const wait = async (ms: number) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); };
async function mount(el: React.ReactNode, at: string) {
  container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  await act(async () => { root!.render(<QueryClientProvider client={qc}><MemoryRouter initialEntries={[at]}>{el}</MemoryRouter></QueryClientProvider>); });
  await wait(20);
}
const files = (n: number) => Array.from({ length: n }, (_, i) => new File(["x"], `f${i + 1}.txt`, { type: "text/plain" }));
const leave = () => { act(() => root!.unmount()); container?.remove(); root = null; };
const finishAll = async (end: (c: Call) => void = (c) => c.finish()) => {
  for (let i = 0; i < 12; i++) { for (const c of calls) if (!c.signal?.aborted && !done.includes(c.name)) end(c); await wait(5); }
};

describe("leaving the Files page during an upload", () => {
  const drop = async (list: File[], broken: string[] = []) => {
    const entries = [...list.map((f) => ({ isFile: true, isDirectory: false, name: f.name, file: (ok: (x: File) => void) => ok(f) })),
      ...broken.map((name) => ({ isFile: true, isDirectory: false, name, file: (_ok: unknown, no: (e: Error) => void) => no(new Error("unreadable")) }))];
    const dt = { items: entries.map((e) => ({ kind: "file", webkitGetAsEntry: () => e })), files: list, types: ["Files"], getData: () => "", dropEffect: "copy" };
    const e = new Event("drop", { bubbles: true, cancelable: true }); Object.defineProperty(e, "dataTransfer", { value: dt });
    await act(async () => { container!.firstElementChild!.dispatchEvent(e); });
    await wait(30);
  };

  it("goes on, and says how it ended", async () => {
    await mount(<FileBrowserPage />, "/files");
    await drop(files(6));
    calls[0].finish(); await wait(10);
    leave();
    ws.id = "ws2";
    await finishAll();
    expect(done).toEqual(["f1.txt", "f2.txt", "f3.txt", "f4.txt", "f5.txt", "f6.txt"]);
    expect(calls.map((c) => c.ws)).toEqual(Array(6).fill("ws1"));
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(toast.success.mock.calls)).toContain("6");
    // The hidden window is held while it runs, and given back afterwards.
    expect(running.mock.calls).toEqual([[true], [false]]);
  });

  it("stops at sign-out, and says nothing to the next person", async () => {
    await mount(<FileBrowserPage />, "/files");
    await drop(files(6));
    leave();
    window.dispatchEvent(new Event(SESSION_RESET_EVENT));
    await finishAll();
    expect(done).toEqual([]);
    expect(calls).toHaveLength(1);
    for (const say of Object.values(toast)) expect(say).not.toHaveBeenCalled();
    expect(running.mock.calls).toEqual([[true], [false]]);
    // The next session can upload again.
    await mount(<FileBrowserPage />, "/files");
    await drop(files(1));
    expect(calls).toHaveLength(2);
    expect(calls[1].signal?.aborted).toBe(false);
  });

  it("gives the window back when every file failed", async () => {
    await mount(<FileBrowserPage />, "/files");
    await drop(files(2));
    await finishAll((c) => c.fail());
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(running.mock.calls).toEqual([[true], [false]]);
  });

  it("names a file that could not be read", async () => {
    await mount(<FileBrowserPage />, "/files");
    await drop(files(1), ["gone.txt"]);
    expect(JSON.stringify(toast.error.mock.calls)).toContain("gone.txt");
    await finishAll();
    toast.error.mockClear();
    await drop([], ["gone.txt"]);
    expect(JSON.stringify(toast.error.mock.calls)).toContain("gone.txt");
  });
});
