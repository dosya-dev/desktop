// Shared by the Photos and Archive tab tests: stand-ins for the grid, the
// viewer and the library query so a test reads the request and drives tiles.
import { vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";

export const lib = {
  views: [] as unknown[],
  files: [] as { id: string; name: string; lock_mode: string }[],
  total: 0,
  isLoading: false,
  error: null as string | null,
};
export const api = {
  get: vi.fn(), post: vi.fn(), delete: vi.fn(), put: vi.fn(),
  archivePhotos: vi.fn(), unarchivePhotos: vi.fn(), addAlbumItems: vi.fn(), listAlbums: vi.fn(), createAlbum: vi.fn(),
};
export const perms = { create: true, share: true };

export function libraryResult() {
  const files = lib.files;
  return {
    months: files.length ? [{ key: "2026-10", label: "October 2026", count: files.length, files }] : [],
    files, total: lib.total, loaded: files.length, hasMore: false, canLock: false, canHide: false,
    isLoading: lib.isLoading, isPlaceholder: false, isLoadingMore: false, error: lib.error,
    loadMore: () => {}, hasPrevious: false, isLoadingPrevious: false, loadPrevious: () => {}, refresh: vi.fn(), viewKey: "k",
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;
export let loc = "";
function Where() { const l = useLocation(); loc = l.pathname + l.search; return null; }

export const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
export async function mount(page: ReactElement, path: string, at: string) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={[at]}><Where /><Routes><Route path={path} element={page} /></Routes></MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
}
export function unmount() {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
  document.body.innerHTML = "";
}
export const $ = (s: string) => document.querySelector(s) as HTMLElement | null;
export const $$ = (s: string) => [...document.querySelectorAll(s)] as HTMLElement[];
export const click = async (el: Element | null) => { await act(async () => { (el as HTMLElement).click(); }); await flush(); };
export const rightClick = async (el: Element | null) => {
  await act(async () => { el!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 })); });
  await flush();
};
export const lastView = () => lib.views[lib.views.length - 1] as Record<string, unknown> | undefined;
