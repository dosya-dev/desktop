import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AlbumLink } from "@/lib/album-api";

vi.mock("@/lib/workspace-context", () => ({ useWorkspace: () => ({ active: { id: "ws_1" } }) }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
// The api itself, so the tests read the real paths the dialog's calls send.
const apiMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api-client", async (orig) => {
  const actual = await orig<typeof import("@/lib/api-client")>();
  const verb = (method: string) => (path: string, body?: unknown) => apiMock(path, method, body);
  return { ...actual, api: { get: (path: string) => apiMock(path, "GET"), post: verb("POST"), put: verb("PUT"), patch: verb("PATCH"), delete: verb("DELETE") } };
});

const { ApiError } = await import("@/lib/api-client");
const { AlbumLinkDialog } = await import("./AlbumLinkDialog");
beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

const link = (over: Partial<AlbumLink> = {}): AlbumLink => ({
  id: "sl_1", token: "tok", url: "https://dosya.dev/s/tok", created_by: "u1", created_at: 1, live: true, revoked: false,
  expires_at: null, password_protected: false, max_downloads: null, lock_mode: "none", strip_metadata: true, title: null, message: null,
  comments_on: true, reactions_on: true, show_places: false, notify_owner: true, counts: { views: 3, downloads: 0, comments: 2, hearts: 1 },
  can: { edit: true, revoke: true, moderate: true, see_token: true },
  ...over,
});

let links: AlbumLink[] = [];
let root: Root; let box: HTMLDivElement;
const onClose = vi.fn();
const writeText = vi.fn();
const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
async function mount() {
  box = document.createElement("div"); document.body.appendChild(box); root = createRoot(box);
  await act(async () => {
    root.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AlbumLinkDialog albumId="alb_1" onClose={onClose} /></QueryClientProvider>);
  });
  await flush();
}
const $ = (s: string) => document.querySelector(s) as HTMLElement | null;
const field = (name: string) => $(`[data-field=${name}]`) as HTMLInputElement;
const click = async (s: string) => { await act(async () => { $(s)!.click(); }); await flush(); };
const calls = (method: string) => apiMock.mock.calls.filter((c) => c[1] === method) as Array<[string, string, Record<string, unknown>]>;
async function type(el: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  links = [];
  apiMock.mockImplementation(async (path: string, method: string) => {
    if (method === "GET") return { ok: true, links };
    if (method === "POST" && path === "/api/albums/alb_1/links") return { ok: true, link: link() };
    if (method === "PATCH") return { ok: true, link: link() };
    return { ok: true };
  });
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  writeText.mockResolvedValue(undefined);
});
afterEach(() => { act(() => root.unmount()); box.remove(); document.body.innerHTML = ""; vi.clearAllMocks(); });

describe("AlbumLinkDialog", () => {
  it("a failed link read is not 'no links': no create form, the error state, and Try again asks again", async () => {
    let fail = true;
    links = [link()];
    apiMock.mockImplementation(async (_path: string, method: string) => {
      if (method === "GET") { if (fail) throw new ApiError("Internal error", 500); return { ok: true, links }; }
      return { ok: true };
    });
    await mount();
    expect($('[data-testid="album-links-error"]')).not.toBeNull();
    expect(field("expires")).toBeNull();
    fail = false;
    await click('[data-testid="album-links-error"] [data-error-retry]');
    expect($('[data-testid="album-links-error"]')).toBeNull();
    expect($('[data-action="new-link"]')).not.toBeNull();
  });
  it("opens on the form when the album has no link, Remove photo metadata ticked and Show places disabled", async () => {
    await mount();
    expect($("[data-link-form=create]")).not.toBeNull();
    expect(field("strip").checked).toBe(true);
    expect(field("places").disabled).toBe(true);
    expect(field("places").checked).toBe(false);
    expect(document.body.textContent).toContain("Turn off Remove photo metadata first.");
  });

  it("creates with strip_metadata true by default and the album defaults", async () => {
    await mount();
    await click("[data-action=submit-link]");
    const [path, , body] = calls("POST")[0];
    expect(path).toBe("/api/albums/alb_1/links");
    expect(body).toEqual({
      workspace_id: "ws_1", lock_mode: "none", strip_metadata: true, show_places: false,
      comments_on: true, reactions_on: true, notify_owner: true,
    });
  });

  it("enables Show places only once metadata removal is off, and turns it off again with it", async () => {
    await mount();
    await click("[data-field=strip]");
    expect(field("places").disabled).toBe(false);
    await click("[data-field=places]");
    expect(field("places").checked).toBe(true);
    await click("[data-field=strip]");
    expect(field("places").disabled).toBe(true);
    expect(field("places").checked).toBe(false);
    await click("[data-field=strip]");
    await click("[data-field=places]");
    await click("[data-access=view-only]");
    await type(field("title"), " Summer ");
    await click("[data-action=submit-link]");
    expect(calls("POST")[0][2]).toMatchObject({ strip_metadata: false, show_places: true, lock_mode: "view_only", title: "Summer" });
  });

  it("says when the album has reached its link limit", async () => {
    apiMock.mockImplementation(async (_p: string, method: string) => {
      if (method === "GET") return { ok: true, links };
      throw new ApiError("This album has reached its limit of 20 links.", 409, { error: "This album has reached its limit of 20 links." });
    });
    await mount();
    await click("[data-action=submit-link]");
    expect($("[data-link-error]")?.textContent).toBe("This album has reached its limit of 20 links.");
  });

  it("copies the link's URL", async () => {
    links = [link()];
    await mount();
    expect($("[data-link-card=sl_1]")).not.toBeNull();
    await click("[data-action=copy-link]");
    expect(writeText).toHaveBeenCalledWith("https://dosya.dev/s/tok");
    expect(toast.success).toHaveBeenCalledWith("Link copied");
  });

  it("draws the QR code on demand", async () => {
    links = [link()];
    await mount();
    expect($("[data-link-qr]")).toBeNull();
    await click("[data-action=qr]");
    await flush();
    expect(($("[data-link-qr] img") as HTMLImageElement | null)?.src).toMatch(/^data:image\/svg\+xml/);
  });

  it("leaves out Copy and QR when the caller may not see the URL", async () => {
    links = [link({ url: null, token: null, can: { edit: true, revoke: true, moderate: true, see_token: false } })];
    await mount();
    expect($("[data-action=copy-link]")).toBeNull();
    expect($("[data-action=qr]")).toBeNull();
  });

  it("asks Are you sure? before revoking, then posts to the share revoke route", async () => {
    links = [link()];
    await mount();
    await click("[data-action=revoke-link]");
    expect($("[data-revoke-confirm]")?.textContent).toContain("Are you sure?");
    expect(calls("POST")).toHaveLength(0);
    await click("[data-action=confirm-revoke]");
    expect(calls("POST")[0][0]).toBe("/api/shares/sl_1/revoke");
    expect($("[data-revoke-confirm]")).toBeNull();
  });

  it("cancel on the confirmation revokes nothing", async () => {
    links = [link()];
    await mount();
    await click("[data-action=revoke-link]");
    await act(async () => { ($("[data-revoke-confirm] [data-autofocus]") as HTMLElement).click(); });
    await flush();
    expect(calls("POST")).toHaveLength(0);
  });

  it("editing sends only what changed", async () => {
    links = [link({ strip_metadata: false, show_places: true })];
    await mount();
    await click("[data-action=edit-link]");
    expect(field("places").checked).toBe(true);
    await click("[data-field=comments]");
    await click("[data-action=submit-link]");
    const [path, , body] = calls("PATCH")[0];
    expect(path).toBe("/api/albums/alb_1/links/sl_1");
    expect(body).toEqual({ workspace_id: "ws_1", comments_on: false });
  });

  it("turning metadata removal on while editing turns places off in the same change", async () => {
    links = [link({ strip_metadata: false, show_places: true })];
    await mount();
    await click("[data-action=edit-link]");
    await click("[data-field=strip]");
    await click("[data-action=submit-link]");
    expect(calls("PATCH")[0][2]).toEqual({ workspace_id: "ws_1", strip_metadata: true, show_places: false });
  });

  it("shows Settings and Revoke only where the link's can block allows them", async () => {
    links = [
      link({ id: "sl_editor", can: { edit: true, revoke: false, moderate: true, see_token: true } }),
      link({ id: "sl_revoker", can: { edit: false, revoke: true, moderate: false, see_token: false }, url: null, token: null }),
    ];
    await mount();
    expect($("[data-link-card=sl_editor] [data-action=edit-link]")).not.toBeNull();
    expect($("[data-link-card=sl_editor] [data-action=revoke-link]")).toBeNull();
    expect($("[data-link-card=sl_revoker] [data-action=edit-link]")).toBeNull();
    expect($("[data-link-card=sl_revoker] [data-action=revoke-link]")).not.toBeNull();
    expect($("[data-link-card=sl_revoker] [data-action=copy-link]")).toBeNull();
  });

  it("removes a link's password (password: null)", async () => {
    links = [link({ password_protected: true })];
    await mount();
    await click("[data-action=edit-link]");
    await click("[data-field=remove-password]");
    expect(field("password").disabled).toBe(true);
    await click("[data-action=submit-link]");
    expect(calls("PATCH")[0][2]).toEqual({ workspace_id: "ws_1", password: null });
  });

  it("offers no Remove password on a link without one", async () => {
    links = [link()];
    await mount();
    await click("[data-action=edit-link]");
    expect($("[data-field=remove-password]")).toBeNull();
  });

  it("shows the server's own sentence for a refused setting", async () => {
    apiMock.mockImplementation(async (_p: string, method: string) => {
      if (method === "GET") return { ok: true, links };
      throw new ApiError("Password must be at least 8 characters", 400, { error: "Password must be at least 8 characters", code: "share_password_too_short" });
    });
    await mount();
    await click("[data-action=submit-link]");
    expect($("[data-link-error]")?.textContent).toBe("Password must be at least 8 characters");
  });

  it("hides revoked links and offers a new link beside the live ones", async () => {
    links = [link(), link({ id: "sl_old", live: false, revoked: true })];
    await mount();
    expect($("[data-link-card=sl_old]")).toBeNull();
    await click("[data-action=new-link]");
    expect($("[data-link-form=create]")).not.toBeNull();
  });
});
