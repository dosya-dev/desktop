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
import { UploadPage } from "./UploadPage";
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
const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
let draw: (el: React.ReactNode) => void;
const rerender = async (el: React.ReactNode) => { await act(async () => draw(el)); await wait(20); };
async function mount(el: React.ReactNode, at: string) {
  container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
  draw = (node) => root!.render(<QueryClientProvider client={qc}><MemoryRouter initialEntries={[at]}>{node}</MemoryRouter></QueryClientProvider>);
  await act(async () => draw(el));
  await wait(20);
}
const files = (n: number) => Array.from({ length: n }, (_, i) => new File(["x"], `f${i + 1}.txt`, { type: "text/plain" }));
const leave = () => { act(() => root!.unmount()); container?.remove(); root = null; };
const finishAll = async (end: (c: Call) => void = (c) => c.finish()) => {
  for (let i = 0; i < 12; i++) { for (const c of calls) if (!c.signal?.aborted && !done.includes(c.name)) end(c); await wait(5); }
};

describe("leaving the Upload page during an upload", () => {
  const pick = async (n: number) => {
    const input = [...container!.querySelectorAll<HTMLInputElement>('input[type="file"]')].find((i) => !i.hasAttribute("webkitdirectory"))!;
    Object.defineProperty(input, "files", { configurable: true, value: files(n) });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    await wait(80);
  };

  it("goes on, starts every file once, and says once how it ended", async () => {
    await mount(<UploadPage />, "/upload");
    await pick(6);
    leave();
    await finishAll();
    expect(calls.map((c) => c.name)).toEqual(["f1.txt", "f2.txt", "f3.txt", "f4.txt", "f5.txt", "f6.txt"].slice(0, calls.length));
    expect(done).toHaveLength(6);
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(toast.success.mock.calls)).toContain("6");
    expect(finished).toHaveBeenCalledTimes(1);
    expect(finished.mock.calls[0][0]).toMatchObject({ workspaceId: "ws1", fileIds: expect.arrayContaining(["id-f1.txt", "id-f6.txt"]) });
    expect(running.mock.calls).toEqual([[true], [false]]);
  });

  it("shows the queue again to who comes back", async () => {
    await mount(<UploadPage />, "/upload");
    await pick(6);
    leave();
    await mount(<UploadPage />, "/upload");
    expect(container!.textContent).toContain("f6.txt");
    await finishAll();
    await wait(300);
    expect(done).toHaveLength(6);
    expect(finished).toHaveBeenCalledTimes(1);
    // The page shows it: no second message.
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("says which failed when nobody is on the page", async () => {
    await mount(<UploadPage />, "/upload");
    await pick(3);
    leave();
    await finishAll((c) => (c.name === "f2.txt" ? c.fail() : c.finish()));
    expect(JSON.stringify(toast.success.mock.calls)).toContain("2");
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("stops at sign-out and shows nothing of it to the next person", async () => {
    await mount(<UploadPage />, "/upload");
    await pick(6);
    const before = calls.length;
    leave();
    window.dispatchEvent(new Event(SESSION_RESET_EVENT));
    await wait(80);
    expect(calls).toHaveLength(before);
    expect(calls.every((c) => c.signal?.aborted)).toBe(true);
    expect(running.mock.calls).toEqual([[true], [false]]);
    await mount(<UploadPage />, "/upload");
    expect(container!.textContent).not.toContain("f1.txt");
    for (const say of Object.values(toast)) expect(say).not.toHaveBeenCalled();
  });

  it("switching the workspace forgets the folder chosen in the other one", async () => {
    get.mockImplementation(async (p: string) => (p.startsWith("/api/folders/tree") ? { ok: true, folders: p.includes("ws1") ? [{ id: "d1", name: "Invoices", parent_id: null, file_count: 0 }] : [] } : { ok: true }));
    const tree = () => <UploadPage />;
    await mount(tree(), "/upload");
    const button = (text: string) => [...document.querySelectorAll("button")].filter((b) => b.textContent!.includes(text)).at(-1)!;
    await act(async () => { button("Root").click(); });
    await act(async () => { button("Invoices").click(); });
    await act(async () => { button("Select folder").click(); });
    expect(container!.querySelector("h1")!.parentElement!.textContent).toContain("Invoices");
    ws.id = "ws2";
    await rerender(tree());
    expect(container!.textContent).not.toContain("Invoices");
    await pick(1);
    expect(calls.map((c) => [c.ws, c.folder])).toEqual([["ws2", null]]);
  });
});
