// The upload destination picker listed only "Root" when the folder tree
// failed to load, which reads as a workspace with no folders. It now shows the
// error state with Try again.
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api-client", () => ({
  api: { get, post: vi.fn(), put: vi.fn(), delete: vi.fn() },
  apiBase: () => "https://api.example.com",
  apiRequest: vi.fn(),
  ApiError: class ApiError extends Error {},
  NetworkError: class NetworkError extends Error {},
}));
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ active: { id: "ws1", name: "Team" }, workspaces: [], setActive: () => {} }),
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn() }) }));

import { UploadPage } from "./UploadPage";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as { electronAPI: unknown }).electronAPI = new Proxy({}, { get: () => vi.fn(async () => undefined) });
});

let treeFails = true;
let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  treeFails = true;
  get.mockReset();
  get.mockImplementation(async (path: string) => {
    if (path.startsWith("/api/folders/tree")) {
      if (treeFails) throw new Error("offline");
      return { ok: true, folders: [{ id: "d1", name: "Invoices", parent_id: null, file_count: 1 }] };
    }
    return { ok: true };
  });
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
});

async function flush() {
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

const click = async (el: Element | null | undefined) => {
  expect(el).toBeTruthy();
  await act(async () => { (el as HTMLElement).click(); });
  await flush();
};

it("a failed folder tree shows the error in the picker, and Try again refetches", async () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { gcTime: 0 } } });
  await act(async () => {
    root!.render(<QueryClientProvider client={qc}><MemoryRouter><UploadPage /></MemoryRouter></QueryClientProvider>);
  });
  await flush();
  const opener = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.includes("Root (top level)"));
  await click(opener);
  const box = document.querySelector('[data-testid="upload-folder-picker-error"]');
  expect(box).not.toBeNull();
  treeFails = false;
  await click(box!.querySelector("[data-error-retry]"));
  expect(document.querySelector('[data-testid="upload-folder-picker-error"]')).toBeNull();
  expect(document.body.textContent).toContain("Invoices");
});

