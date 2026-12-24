// The folder listing by keyboard: one Tab stop, arrows, Enter opens, Space
// selects, Shift+arrows extend, Shift+F10 opens the item's menu, Delete asks.
// Drives the real page with a mocked API, in the table view.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api-client", () => ({
  api: { get, post: vi.fn(async () => ({ ok: true })), put: vi.fn(async () => ({ ok: true })), delete: vi.fn(async () => ({ ok: true })) },
  apiBase: () => "https://api.example.com",
  apiRequest: vi.fn(),
  ApiError: class ApiError extends Error {},
}));
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ active: { id: "ws1", name: "Team" }, workspaces: [], setActive: () => {} }),
}));
vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ user: { id: "u1", name: "Sam", email: "sam@dosya.dev" }, isAuthenticated: true, isLoading: false, logout: vi.fn() }),
}));
vi.mock("@/lib/use-permissions", () => ({
  usePermissions: () => ({ can: () => true, userId: "u1" }),
}));
vi.mock("@/components/files/FilePreviewImage", () => ({
  FilePreviewImage: ({ fallback }: { fallback?: React.ReactNode }) => fallback ?? null,
}));
vi.mock("@/components/files/FileViewer", () => ({
  FileViewer: ({ file }: { file: { name: string } }) => <div data-testid="viewer">{file.name}</div>,
  downloadViaDialog: vi.fn(),
}));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }),
}));

import { FileBrowserPage } from "./FileBrowserPage";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as { electronAPI: unknown }).electronAPI = new Proxy({}, {
    get: () => vi.fn(async () => undefined),
  });
});

const fileRow = (id: string, name: string) => ({
  id, name, size: 10, size_bytes: 10, mime_type: "text/plain", created_at: 1, updated_at: 1, uploaded_by: "u1",
  lock_mode: "none", share_count: 0, comment_count: 0, current_version: 1, is_hidden: 0, folder_id: null,
});
const folderRow = (id: string, name: string) => ({
  id, name, file_count: 1, created_at: 1, updated_at: 1, lock_mode: "none", is_hidden: 0, origin: null,
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  localStorage.clear();
  get.mockReset();
  get.mockImplementation(async (path: string) => {
    if (path.startsWith("/api/files?")) {
      return {
        ok: true,
        folders: [folderRow("d1", "Docs")],
        files: [fileRow("f1", "a.txt"), fileRow("f2", "b.txt")],
        breadcrumbs: [],
        pagination: { page: 1, per_page: 100, total_files: 2, total_pages: 1 },
        can_lock: true, can_hide: true, folder_view_only: false,
      };
    }
    return { ok: true, files: [], folders: [] };
  });
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
});

async function mount() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root!.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={["/files"]}>
          <FileBrowserPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

const opener = (name: string) => container!.querySelector<HTMLButtonElement>(`button[data-open][aria-label="${name}"]`)!;
const checkbox = (name: string) => container!.querySelector<HTMLInputElement>(`input[aria-label="Select ${name}"]`)!;
const active = () => document.activeElement as HTMLElement;
const key = async (el: Element, k: string, init: KeyboardEventInit = {}) => {
  await act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init })); });
};

describe("the folder listing by keyboard", () => {
  it("gives every row a named open control, and only one of them is in the Tab order", async () => {
    await mount();
    const opens = [...container!.querySelectorAll<HTMLButtonElement>("button[data-open]")];
    expect(opens.map((b) => b.getAttribute("aria-label"))).toEqual(["Docs", "a.txt", "b.txt"]);
    expect(opens.filter((b) => b.tabIndex === 0)).toEqual([opens[0]]);
    // The row's other controls are reached by keys, not by Tab.
    expect(checkbox("a.txt").tabIndex).toBe(-1);
  });

  it("moves with the arrows, Home and End, carrying the Tab stop along", async () => {
    await mount();
    opener("Docs").focus();
    await key(active(), "ArrowDown");
    expect(active()).toBe(opener("a.txt"));
    expect(opener("a.txt").tabIndex).toBe(0);
    expect(opener("Docs").tabIndex).toBe(-1);
    await key(active(), "End");
    expect(active()).toBe(opener("b.txt"));
    await key(active(), "Home");
    expect(active()).toBe(opener("Docs"));
  });

  it("selects with Space and extends with Shift+arrows", async () => {
    await mount();
    opener("a.txt").focus();
    await key(active(), " ");
    expect(checkbox("a.txt").checked).toBe(true);
    await key(active(), "ArrowDown", { shiftKey: true });
    expect(checkbox("a.txt").checked).toBe(true);
    expect(checkbox("b.txt").checked).toBe(true);
    await key(active(), "ArrowUp", { shiftKey: true });
    expect(checkbox("b.txt").checked).toBe(false);
  });

  it("opens a file with Enter", async () => {
    await mount();
    opener("b.txt").focus();
    await key(active(), "Enter");
    expect(container!.querySelector('[data-testid="viewer"]')?.textContent).toBe("b.txt");
  });

  it("opens a folder with Enter", async () => {
    await mount();
    opener("Docs").focus();
    await key(active(), "Enter");
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(get.mock.calls.some(([path]) => String(path).includes("folder_id=d1"))).toBe(true);
  });

  it("opens the item's menu with Shift+F10, focused on its first item, and Escape gives focus back", async () => {
    await mount();
    opener("a.txt").focus();
    await key(active(), "F10", { shiftKey: true });
    const menu = container!.querySelector('[role="menu"]')!;
    expect(menu.getAttribute("aria-label")).toBe("Actions for a.txt");
    expect(active().getAttribute("role")).toBe("menuitem");
    expect(menu.contains(active())).toBe(true);
    await key(active(), "Escape");
    expect(container!.querySelector('[role="menu"]')).toBeNull();
    expect(active()).toBe(opener("a.txt"));
  });

  it("in the grid, names every card's checkbox and moves with Left and Right", async () => {
    localStorage.setItem("dosya_files_view", "card");
    await mount();
    expect(checkbox("Docs")).not.toBeNull();
    expect(checkbox("a.txt")).not.toBeNull();
    opener("Docs").focus();
    await key(active(), "ArrowRight");
    expect(active()).toBe(opener("a.txt"));
    await key(active(), "ArrowLeft");
    expect(active()).toBe(opener("Docs"));
  });

  it("asks before deleting the focused file, with focus on Cancel", async () => {
    await mount();
    opener("a.txt").focus();
    await key(active(), "Delete");
    const dialog = container!.querySelector('[role="alertdialog"]')!;
    expect(dialog).not.toBeNull();
    expect(active().textContent).toBe("Cancel");
    await key(active(), "Escape");
    expect(container!.querySelector('[role="alertdialog"]')).toBeNull();
    expect(active()).toBe(opener("a.txt"));
  });

  it("keeps the keys of a dialog or menu away from the list behind it", async () => {
    await mount();
    const dialog = document.body.appendChild(document.createElement("div"));
    dialog.setAttribute("role", "dialog");
    await key(dialog, "a", { ctrlKey: true });
    expect(checkbox("a.txt").checked).toBe(false);
    dialog.remove();
    opener("a.txt").focus();
    await key(active(), "a", { ctrlKey: true });
    expect(checkbox("a.txt").checked).toBe(true);
  });
});
