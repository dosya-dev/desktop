import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

const { get, del, post, put, toast, ApiErr } = vi.hoisted(() => {
  class ApiErr extends Error { status: number; data: Record<string, unknown>; constructor(m: string, s: number, d: Record<string, unknown> = {}) { super(m); this.status = s; this.data = d; } }
  return { get: vi.fn(), del: vi.fn(), post: vi.fn(), put: vi.fn(), ApiErr, toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } };
});
vi.mock("@/lib/api-client", () => ({
  api: { get, post, put, delete: del },
  apiBase: () => "https://api.example.com", apiRequest: vi.fn(), ApiError: ApiErr, NetworkError: class extends Error {},
}));
vi.mock("@/lib/workspace-context", () => ({ useWorkspace: () => ({ active: { id: "ws1", name: "Team" }, workspaces: [], setActive: () => {} }) }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { id: "u1", name: "Sam", email: "s@x" }, isAuthenticated: true, isLoading: false, logout: vi.fn() }) }));
vi.mock("@/lib/use-permissions", () => ({ usePermissions: () => ({ can: () => true, userId: "u1" }) }));
vi.mock("@/components/files/FilePreviewImage", () => ({ FilePreviewImage: ({ fallback }: { fallback?: React.ReactNode }) => fallback ?? null }));
vi.mock("@/components/files/FileViewer", () => ({ FileViewer: () => null, downloadViaDialog: vi.fn() }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), toast) }));
import { FileBrowserPage } from "./FileBrowserPage";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as { electronAPI: unknown }).electronAPI = new Proxy({}, { get: () => vi.fn(async () => undefined) });
});
/** What the server holds: a delete moves a live item to the trash, and erases one that is there already unless it says trash_only. */
const server = new Map<string, "live" | "trashed" | "purged">();
/** What the open view lists: the files, or the trash. */
let shown: "live" | "trashed" = "live";
let rows: { id: string; name: string; live_video_id?: string; live_photo_id?: string }[] = [];
const erase = async (path: string) => {
  const url = new URL(path, "https://api.example.com");
  const id = url.pathname.split("/").pop()!;
  if (server.get(id) === "trashed" && url.searchParams.get("trash_only") === "1") return { ok: true, already_trashed: true };
  if (server.get(id) === "live" && url.searchParams.get("if_trashed") === "1") throw new ApiErr("This file was restored", 409, { code: "not_in_trash" });
  server.set(id, server.get(id) === "live" ? "trashed" : "purged");
  return { ok: true };
};
const fileRow = ({ id, name, ...pair }: (typeof rows)[number]) => ({ ...pair, id, name, size: 10, size_bytes: 10, mime_type: "text/plain", created_at: 1, updated_at: 1, uploaded_by: "u1", lock_mode: "none", share_count: 0, comment_count: 0, current_version: 1, is_hidden: 0, folder_id: null });
const folderRow = (id: string, name: string) => ({ id, name, file_count: 1, created_at: 1, updated_at: 1, lock_mode: "none", is_hidden: 0, origin: null });
let root: Root | null = null; let container: HTMLDivElement | null = null;
beforeEach(() => {
  localStorage.clear(); server.clear(); shown = "live"; rows = [{ id: "f1", name: "a.txt" }];
  server.set("f1", "live"); server.set("d1", "live");
  for (const f of [get, del, post, put, toast.success, toast.error, toast.info, toast.warning]) f.mockReset();
  onlineManager.setOnline(true);
  del.mockImplementation(erase);
  put.mockImplementation(async () => ({ ok: true }));
  get.mockImplementation(async (p: string) => p.startsWith("/api/files?") ? {
    ok: true, folders: server.get("d1") === shown ? [folderRow("d1", "Docs")] : [], files: rows.filter((r) => (server.get(r.id) ?? "live") === shown).map(fileRow),
    breadcrumbs: [], pagination: { page: 1, per_page: 100, total_files: 2, total_pages: 1 }, can_lock: true, can_hide: true, folder_view_only: false,
  } : { ok: true, files: [], folders: [] });
});
afterEach(() => { if (root) act(() => root!.unmount()); container?.remove(); root = null; container = null; onlineManager.setOnline(true); });
let qc: QueryClient;
async function mount(url = "/files") {
  container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
  qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  await act(async () => { root!.render(<QueryClientProvider client={qc}><MemoryRouter initialEntries={[url]}><FileBrowserPage /></MemoryRouter></QueryClientProvider>); });
  await settle();
}
const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const opener = (n: string) => container!.querySelector<HTMLButtonElement>(`button[data-open][aria-label="${n}"]`);
const pressDelete = async (n: string) => {
  const o = opener(n)!; o.focus();
  await act(async () => { o.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true })); });
  const btn = [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find((b) => b.textContent === "Delete")!;
  await act(async () => { btn.click(); });
  await settle();
};
const dialog = () => document.querySelector('[role="alertdialog"]');
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find((b) => b.textContent === name)!;
const askDelete = async (n: string) => {
  const o = opener(n)!; o.focus();
  await act(async () => { o.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true })); });
};
const select = async (...names: string[]) => {
  for (const n of names) await act(async () => { container!.querySelector<HTMLInputElement>(`input[aria-label="Select ${n}"]`)!.click(); });
};
const paths = () => del.mock.calls.map(([p]) => p);

describe("deleting one item", () => {
  it("moves it to the trash and says so once the server has answered", async () => {
    let answer!: () => void;
    del.mockImplementation(async (p: string) => { await new Promise<void>((r) => { answer = r; }); return erase(p); });
    await mount(); await askDelete("a.txt");
    await act(async () => { button("Delete").click(); });
    expect(toast.success).not.toHaveBeenCalled();
    // No second request, and no way out that would look like a cancelled delete.
    expect(button("Delete").disabled).toBe(true);
    expect(button("Cancel").disabled).toBe(true);
    await act(async () => { dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(dialog()).not.toBeNull();
    await act(async () => { answer(); });
    await settle();
    expect(paths()).toEqual(["/api/files/f1?trash_only=1"]);
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
    expect(opener("a.txt")).toBeNull();
  });

  it.each([["a.txt", "This file is locked and cannot be deleted"], ["Docs", "You don't have permission to delete this folder"]])("keeps %s, and gives the server's reason", async (name, reason) => {
    del.mockImplementation(async () => { throw new ApiErr(reason, 403); });
    await mount(); await pressDelete(name);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(toast.error.mock.calls)).toContain(reason);
    expect(opener(name)).not.toBeNull();
    expect(dialog()).not.toBeNull();
    expect(button("Delete").disabled).toBe(false);
  });

  it("offline fails at once, and nothing is sent later", async () => {
    del.mockImplementation(async (p: string) => { if (!onlineManager.isOnline()) throw new TypeError("Failed to fetch"); return erase(p); });
    await mount();
    onlineManager.setOnline(false);
    await pressDelete("a.txt");
    await act(async () => { button("Delete").click(); });
    await settle();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledTimes(2);
    del.mockClear();
    await act(async () => { onlineManager.setOnline(true); });
    await settle();
    expect(del).not.toHaveBeenCalled();
    expect(server.get("f1")).toBe("live");
  });

  it.each([["a.txt", "f1"], ["Docs", "d1"]])("never erases %s that somebody moved to the trash meanwhile", async (name, id) => {
    await mount();
    server.set(id, "trashed");
    await pressDelete(name);
    expect(server.get(id)).toBe("trashed");
    expect(opener(name)).toBeNull();
  });

  it("closes when the item is gone for good", async () => {
    del.mockImplementation(async () => { server.set("f1", "purged"); throw new ApiErr("File not found", 404); });
    await mount(); await pressDelete("a.txt");
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
    expect(opener("a.txt")).toBeNull();
  });
});

describe("deleting permanently, in the trash", () => {
  const eraseItem = async (name: string) => { await askDelete(name); await act(async () => { button("Delete permanently").click(); }); await settle(); };
  const openTrash = async () => { shown = "trashed"; server.set("f1", "trashed"); server.set("d1", "trashed"); await mount("/files?deleted=1"); };

  it.each([["a.txt", "f1"], ["Docs", "d1"]])("erases %s", async (name, id) => {
    await openTrash(); await eraseItem(name);
    expect(server.get(id)).toBe("purged");
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
  });

  it.each([["a.txt", "f1"], ["Docs", "d1"]])("leaves %s alone when somebody restored it meanwhile, and says so", async (name, id) => {
    await openTrash();
    server.set(id, "live");
    await eraseItem(name);
    expect(server.get(id)).toBe("live");
    expect(toast.success).not.toHaveBeenCalled();
    expect(JSON.stringify(toast.error.mock.calls)).toContain("was restored");
    expect(dialog()).toBeNull();
    expect(opener(name)).toBeNull();
  });

  it("counts only what was erased in a selection", async () => {
    await openTrash(); await select("a.txt", "Docs");
    server.set("f1", "live");
    await act(async () => { [...container!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Delete permanently")!.click(); });
    await act(async () => { button("Delete permanently").click(); });
    await settle();
    expect([server.get("f1"), server.get("d1")]).toEqual(["live", "purged"]);
    expect(JSON.stringify(toast.error.mock.calls)).toContain("1 item permanently deleted");
  });
});

describe("deleting a photo with its video", () => {
  beforeEach(() => { rows = [{ id: "p1", name: "p.heic", live_video_id: "v1" }, { id: "v1", name: "p.mov", live_photo_id: "p1" }]; server.set("p1", "live"); server.set("v1", "live"); });

  it("takes the video along, to the trash and no further", async () => {
    await mount();
    server.set("v1", "trashed");
    await pressDelete("p.heic");
    expect(paths()).toEqual(["/api/files/p1?trash_only=1", "/api/files/v1?trash_only=1"]);
    expect(server.get("v1")).toBe("trashed");
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it("says when only the video stayed", async () => {
    del.mockImplementation(async (p: string) => { if (p.includes("v1")) throw new ApiErr("no", 403); return erase(p); });
    await mount(); await pressDelete("p.heic");
    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it("leaves the video alone when the photo was refused", async () => {
    del.mockImplementation(async () => { throw new ApiErr("locked", 403); });
    await mount(); await pressDelete("p.heic");
    expect(paths()).toEqual(["/api/files/p1?trash_only=1"]);
    expect(server.get("v1")).toBe("live");
  });
});

describe("deleting a selection", () => {
  const trash = async (_p: string, body: { file_ids?: string[]; folder_ids?: string[] }) => {
    for (const id of [...(body.file_ids ?? []), ...(body.folder_ids ?? [])]) server.set(id, "trashed");
    return { ok: true, deleted: body.file_ids?.length ?? 0, deleted_ids: body.file_ids ?? [], folders_deleted: body.folder_ids?.length ?? 0 };
  };

  it("counts files and folders that went", async () => {
    post.mockImplementation(trash);
    await mount(); await select("a.txt", "Docs"); await pressDelete("a.txt");
    expect(toast.error).not.toHaveBeenCalled();
    expect(JSON.stringify(toast.success.mock.calls)).toContain("2 items deleted");
  });

  it("does not call a refused folder deleted", async () => {
    post.mockImplementation(async (p: string, body: { file_ids?: string[]; folder_ids?: string[] }) => {
      if (!body.folder_ids?.length) return trash(p, body);
      return { ...(await trash(p, { file_ids: body.file_ids })), failed_folder_ids: body.folder_ids };
    });
    await mount(); await select("a.txt", "Docs"); await pressDelete("a.txt");
    expect(toast.success).not.toHaveBeenCalled();
    expect(JSON.stringify(toast.error.mock.calls)).toContain("1 item deleted");
    expect(opener("Docs")).not.toBeNull();
    expect(dialog()).toBeNull();
  });

  it("keeps the selection when nothing went", async () => {
    post.mockImplementation(async () => { throw new ApiErr("This file is locked and cannot be deleted", 403); });
    await mount(); await select("a.txt", "Docs"); await pressDelete("a.txt");
    expect(toast.success).not.toHaveBeenCalled();
    expect(JSON.stringify(toast.error.mock.calls)).toContain("This file is locked");
    expect(dialog()).not.toBeNull();
    expect(container!.querySelector<HTMLInputElement>('input[aria-label="Select a.txt"]')!.checked).toBe(true);
  });

  it("sends more than 500 files in parts, and one refused part does not stop the rest", async () => {
    rows = Array.from({ length: 600 }, (_, i) => ({ id: `n${i}`, name: `n${i}.txt` }));
    server.delete("d1");
    let n = 0;
    post.mockImplementation(async (p: string, body: { file_ids?: string[] }) => {
      if (body.file_ids!.length > 500) throw new ApiErr("Max 500 files per request", 400);
      if (n++ === 0) throw new ApiErr("Try again", 503);
      return trash(p, body);
    });
    await mount();
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "a", ctrlKey: true, bubbles: true, cancelable: true })); });
    // A list this long draws only the rows in view, and there is no view here: the bar's button.
    await act(async () => { [...container!.querySelectorAll("button")].find((b) => b.textContent!.trim() === "Delete")!.click(); });
    await act(async () => { button("Delete").click(); });
    await settle();
    expect(post.mock.calls.map(([, b]) => b.file_ids.length)).toEqual([500, 100]);
    expect(JSON.stringify(toast.error.mock.calls)).toContain("100 items deleted");
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe("moving a selection", () => {
  // The cards accept a drop of the selection; the confirm runs the move.
  const drop = async () => {
    const data = new Map<string, string>();
    const dt = { setData: (k: string, v: string) => { data.set(k, v); }, getData: (k: string) => data.get(k) ?? "", get types() { return [...data.keys()]; }, setDragImage: () => {}, clearData: () => { data.clear(); }, effectAllowed: "", dropEffect: "none", files: [], items: [] };
    const fire = async (el: Element, type: string) => { const e = new Event(type, { bubbles: true, cancelable: true }); Object.defineProperty(e, "dataTransfer", { value: dt }); await act(async () => { el.dispatchEvent(e); }); };
    const row = (n: string) => opener(n)!.closest("tr")!;
    await fire(row("a.txt"), "dragstart"); await fire(row("Docs"), "dragenter"); await fire(row("Docs"), "dragover"); await fire(row("Docs"), "drop");
    const go = [...container!.querySelectorAll("button")].find((b) => b.textContent === "Move" && b.closest(".anim-modal-panel"))!;
    await act(async () => { go.click(); });
    await settle();
  };
  beforeEach(() => { rows = ["a", "b", "c"].map((n, i) => ({ id: `f${i + 1}`, name: `${n}.txt` })); });

  it("says how many really moved", async () => {
    put.mockImplementation(async (p: string) => { if (p.includes("f2")) throw new ApiErr("locked", 403); return { ok: true }; });
    await mount(); await select("a.txt", "b.txt", "c.txt"); await drop();
    expect(put).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(toast.success.mock.calls)).toContain("2 items moved");
  });

  it("says nothing of a success when all were refused", async () => {
    put.mockImplementation(async () => { throw new ApiErr("locked", 403); });
    await mount(); await select("a.txt", "b.txt"); await drop();
    expect(put).toHaveBeenCalledTimes(2);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalled();
  });
});
