import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { AlbumLink, AlbumRow } from "@/lib/album-api";
import { AlbumHeader, type AlbumHeaderProps } from "./AlbumHeader";

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

const album: AlbumRow = {
  id: "alb_1", created_by: "u1", title: "Trip", description: null, cover_file_id: null, home_folder_id: "fo_1",
  kind: "manual", sort_mode: "taken_desc", created_at: 1, updated_at: 1,
};
const link = (over: Partial<AlbumLink> = {}): AlbumLink => ({
  id: "sl_1", token: "tok", url: "https://dosya.dev/s/tok", created_by: "u1", created_at: 1, live: true, revoked: false,
  expires_at: null, password_protected: false, max_downloads: null, lock_mode: "none", strip_metadata: true, title: null, message: null,
  comments_on: true, reactions_on: true, show_places: false, notify_owner: true, counts: { views: 0, downloads: 0, comments: 0, hearts: 0 },
  can: { edit: true, revoke: true, moderate: true, see_token: true },
  ...over,
});

let root: Root | null = null; let box: HTMLDivElement;
const cleanup = () => { if (root) { const r = root; act(() => r.unmount()); root = null; box.remove(); } };
const onShareLink = vi.fn(); const onLinkActivity = vi.fn();
function mount(over: Partial<AlbumHeaderProps> = {}) {
  const props: AlbumHeaderProps = {
    album, layout: "gallery", members: [], names: new Map(), meta: "", folderTrashed: false,
    canManage: true, canAdd: true, isOwner: true,
    onRename: vi.fn(), onShare: vi.fn(), onChangeKind: vi.fn(), onAddPhotos: vi.fn(), onDelete: vi.fn(),
    linksOn: true, canCreateShareLinks: true, links: [], onShareLink, onLinkActivity,
    ...over,
  };
  cleanup();
  box = document.createElement("div"); document.body.appendChild(box);
  const r = createRoot(box); root = r;
  act(() => { r.render(<MemoryRouter><AlbumHeader {...props} /></MemoryRouter>); });
}
const $ = (s: string) => document.querySelector(s) as HTMLElement | null;
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("AlbumHeader share links", () => {
  it("shows Share link… to an owner or editor with create_share_links while links are on", () => {
    mount();
    expect($("[data-action=share-link]")?.textContent).toContain("Share link…");
    act(() => { $("[data-action=share-link]")!.click(); });
    expect(onShareLink).toHaveBeenCalled();
  });

  it("hides Share link… when the flag is off", () => {
    mount({ linksOn: false, links: [link()] });
    expect($("[data-action=share-link]")).toBeNull();
    expect($("[data-action=link-activity]")).toBeNull();
    expect($("[data-album-link-badge]")).toBeNull();
  });

  it("hides Share link… for a contributor or viewer", () => {
    mount({ canManage: false, isOwner: false });
    expect($("[data-action=share-link]")).toBeNull();
  });

  it("hides Share link… without create_share_links", () => {
    mount({ canCreateShareLinks: false });
    expect($("[data-action=share-link]")).toBeNull();
  });

  it("shows Link activity once a link exists, to any album role", () => {
    mount({ links: [] });
    expect($("[data-action=link-activity]")).toBeNull();
    mount({ canManage: false, isOwner: false, canCreateShareLinks: false, links: [link({ live: false, revoked: true })] });
    expect($("[data-action=link-activity]")?.textContent).toContain("Link activity");
    act(() => { $("[data-action=link-activity]")!.click(); });
    expect(onLinkActivity).toHaveBeenCalled();
  });

  it("shows the badge only while a link is live, counting live links", () => {
    mount({ links: [link({ live: false }), link({ id: "sl_2", live: false, revoked: true })] });
    expect($("[data-album-link-badge]")).toBeNull();
    mount({ links: [link(), link({ id: "sl_2" }), link({ id: "sl_3", live: false })] });
    expect($("[data-album-link-badge]")?.textContent).toBe("Shared by 2 links");
    mount({ links: [link()] });
    expect($("[data-album-link-badge]")?.textContent).toBe("Shared by link");
  });

  it("says a link is paused while the album's folder is in Trash", () => {
    mount({ folderTrashed: true, links: [link({ live: false })] });
    expect($("[data-album-link-paused]")).not.toBeNull();
    mount({ folderTrashed: true, links: [link({ live: false, revoked: true })] });
    expect($("[data-album-link-paused]")).toBeNull();
    // An expired link would not serve again once the folder is back: not paused.
    mount({ folderTrashed: true, links: [link({ live: false, expires_at: Math.floor(Date.now() / 1000) - 60 })] });
    expect($("[data-album-link-paused]")).toBeNull();
  });
});
