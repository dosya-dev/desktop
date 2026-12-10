import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/workspace-context", () => ({ useWorkspace: () => ({ active: { id: "ws_1" } }) }));
const perms = { create: true };
vi.mock("@/lib/use-permissions", () => ({ usePermissions: () => ({ can: (p: string) => (p === "create_folders" ? perms.create : true) }) }));
vi.mock("@/components/files/FilePreviewImage", () => ({ FilePreviewImage: () => null }));
const api = { listAlbums: vi.fn(), createAlbum: vi.fn(), addAlbumItems: vi.fn() };
vi.mock("@/lib/album-api", async (orig) => ({ ...(await orig<object>()), listAlbums: api.listAlbums, createAlbum: api.createAlbum, addAlbumItems: api.addAlbumItems }));

const { AddToAlbumDialog } = await import("./AddToAlbumDialog");
beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

let root: Root; let box: HTMLDivElement;
const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const onClose = vi.fn(); const onDone = vi.fn();
async function mount() {
  box = document.createElement("div"); document.body.appendChild(box); root = createRoot(box);
  await act(async () => {
    root.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AddToAlbumDialog fileIds={["a", "b"]} onClose={onClose} onDone={onDone} /></QueryClientProvider>);
  });
  await flush();
}
const $ = (s: string) => document.querySelector(s) as HTMLElement | null;
beforeEach(() => {
  perms.create = true;
  api.listAlbums.mockResolvedValue([
    { id: "o", title: "Mine", access: "owner", cover: null, count: 1 },
    { id: "e", title: "Edit", access: "editor", cover: null, count: 1 },
    { id: "c", title: "Contrib", access: "contributor", cover: null, count: 1 },
    { id: "v", title: "View", access: "viewer", cover: null, count: 1 },
  ]);
  api.addAlbumItems.mockResolvedValue(2); api.createAlbum.mockResolvedValue({ id: "n", title: "New" });
});
afterEach(() => { act(() => root.unmount()); box.remove(); document.body.innerHTML = ""; vi.clearAllMocks(); });

describe("AddToAlbumDialog", () => {
  it("a failed album list shows the error state (the targets are not just missing), and Try again asks again", async () => {
    api.listAlbums.mockRejectedValueOnce(new Error("boom"));
    await mount();
    expect($('[data-testid="add-to-album-error"]')).not.toBeNull();
    expect(document.querySelectorAll("[data-add-target]")).toHaveLength(0);
    await act(async () => { $('[data-testid="add-to-album-error"] [data-error-retry]')!.click(); });
    await flush();
    expect(api.listAlbums).toHaveBeenCalledTimes(2);
    expect($('[data-testid="add-to-album-error"]')).toBeNull();
    expect(document.querySelectorAll("[data-add-target]")).toHaveLength(3);
  });
  it("offers owner, editor and contributor albums, never viewer", async () => {
    await mount();
    expect([...document.querySelectorAll("[data-add-target]")].map((x) => x.getAttribute("data-add-target"))).toEqual(["o", "e", "c"]);
  });
  it("creates a new album holding exactly these photos", async () => {
    await mount();
    const input = $("#album-new-title") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, " Trip ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { $("[data-create-new-album]")!.click(); });
    await flush();
    expect(api.createAlbum).toHaveBeenCalledWith("ws_1", { title: "Trip", fileIds: ["a", "b"] });
    expect(onDone).toHaveBeenCalled(); expect(onClose).toHaveBeenCalled();
  });
  it("hides New album without create_folders", async () => {
    perms.create = false;
    await mount();
    expect($("#album-new-title")).toBeNull();
  });
});
