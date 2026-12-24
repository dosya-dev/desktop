import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AlbumLink } from "@/lib/album-api";

vi.mock("@/lib/workspace-context", () => ({ useWorkspace: () => ({ active: { id: "ws_1" } }) }));
const auth = vi.hoisted(() => ({ planId: "pro" }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { id: "u1", plan: { id: auth.planId } } }) }));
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
  auth.planId = "pro";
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
      comments_on: true, reactions_on: true, notify_owner: true, expires_at: null,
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

  // What was picked is not always what the link got: the server also counts the
  // workspace's longest expiry and the plan of whoever made the link.
  it("shows on each card when the link really ends", async () => {
    const at = new Date(2027, 0, 9, 15, 0, 0).getTime() / 1000;
    links = [link({ id: "sl_ends", expires_at: at }), link({ id: "sl_stays", expires_at: null })];
    await mount();
    expect($("[data-link-card=sl_ends] [data-link-end]")?.textContent).toBe("Expires Jan 9, 2027");
    expect($("[data-link-card=sl_stays] [data-link-end]")?.textContent).toBe("Expires Never");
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

  it("marks a link that asks for a password, and only that one", async () => {
    links = [link({ id: "sl_pw", password_protected: true }), link({ id: "sl_open" })];
    await mount();
    expect($("[data-link-card=sl_pw] [aria-label=Password]")).not.toBeNull();
    expect($("[data-link-card=sl_open] [aria-label=Password]")).toBeNull();
  });

  // Left out of the request, a blank password would make a link anyone can
  // open for someone who believes they set one.
  it("creates no link with only spaces typed as the password, and says so at the field", async () => {
    await mount();
    await type(field("password"), "   ");
    ($("[data-action=submit-link]") as HTMLElement).focus();
    await click("[data-action=submit-link]");
    expect(calls("POST")).toHaveLength(0);
    expect(field("password").getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(field("password").getAttribute("aria-describedby")!)?.textContent).toBe("Password must be at least 8 characters");
    expect(document.activeElement).toBe(field("password"));

    await type(field("password"), "correct horse");
    expect(field("password").getAttribute("aria-invalid")).toBeNull();
    await click("[data-action=submit-link]");
    expect(calls("POST")[0][2]).toMatchObject({ password: "correct horse" });
  });

  it("saves nothing when only spaces are typed as an open link's new password", async () => {
    links = [link()];
    await mount();
    await click("[data-action=edit-link]");
    await click("[data-field=comments]");
    await type(field("password"), "  ");
    await click("[data-action=submit-link]");
    expect(calls("PATCH")).toHaveLength(0);
    expect(field("password").getAttribute("aria-invalid")).toBe("true");
  });

  it.each([["an empty", ""], ["a blank", "  "]])("keeps the password of a protected link with %s field", async (_what, typed) => {
    links = [link({ password_protected: true })];
    await mount();
    await click("[data-action=edit-link]");
    await click("[data-field=comments]");
    await type(field("password"), typed);
    await click("[data-action=submit-link]");
    expect(calls("PATCH")[0][2]).toEqual({ workspace_id: "ws_1", comments_on: false });
  });

  it("takes no blank error along when the password is being removed", async () => {
    links = [link({ password_protected: true })];
    await mount();
    await click("[data-action=edit-link]");
    await type(field("password"), "  ");
    await click("[data-field=remove-password]");
    await click("[data-action=submit-link]");
    expect(calls("PATCH")[0][2]).toEqual({ workspace_id: "ws_1", password: null });
  });

  it("sends the number the limit field holds, not its first digits", async () => {
    await mount();
    await type(field("max-downloads"), "1e3");
    await click("[data-action=submit-link]");
    expect(calls("POST")[0][2]).toMatchObject({ max_downloads: 1000 });
  });

  it.each(["0", "-2", "1.5"])("creates no link with a download limit of %s", async (typed) => {
    await mount();
    await type(field("max-downloads"), typed);
    await click("[data-action=submit-link]");
    expect(calls("POST")).toHaveLength(0);
  });

  // View only switches the limit off with whatever is typed in it.
  // Text that is no number ("1e") reads as an empty field.
  it.each(["0", "1e", "9"])("does not change the limit of a link through a field that is switched off, with %s in it", async (typed) => {
    links = [link({ max_downloads: 5 })];
    await mount();
    await click("[data-action=edit-link]");
    await type(field("max-downloads"), typed);
    await click("[data-access=view-only]");
    await click("[data-action=submit-link]");
    expect(calls("PATCH")[0][2]).toEqual({ workspace_id: "ws_1", lock_mode: "view_only" });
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

// A request that names no end gets the workspace's default, so the form shows
// that day from the start, and an empty day (never) has to be said, not left out.
describe("AlbumLinkDialog when a new link ends", () => {
  const SETTINGS = "/api/workspaces/ws_1/settings";
  const HINT = "Free plan links last up to 7 days.";
  const day = (n: number) => {
    const d = new Date(2026, 2, 20 + n);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  /** The last second of the day `n` days from today, as the form sends it. */
  const endOf = (n: number) => new Date(2026, 2, 20 + n, 23, 59, 59).getTime() / 1000;

  /** What the settings request answers; every other request answers as before. */
  const settingsAnswer = (answer: () => Promise<unknown>) => {
    const rest = apiMock.getMockImplementation()!;
    apiMock.mockImplementation((path: string, method: string, body?: unknown) => (path === SETTINGS ? answer() : rest(path, method, body)));
  };
  const workspaceDefault = (days: number | null, longest: number | null = null) =>
    settingsAnswer(async () => ({ ok: true, settings: { default_share_expiry_days: days, share_max_expiry_days: longest } }));
  const unreadable = () => settingsAnswer(async () => { throw new ApiError("Unavailable", 503); });
  const settingsReads = () => apiMock.mock.calls.filter((c) => c[0] === SETTINGS);
  const created = async () => {
    await click("[data-action=submit-link]");
    expect(calls("POST")).toHaveLength(1);
    return calls("POST")[0][2];
  };

  // Only the date stands still; the timers the tests wait on keep running.
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 2, 20, 10, 0, 0) }); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([1, 14, 30, 365])("starts on the workspace default of %s days and sends it", async (days) => {
    workspaceDefault(days);
    await mount();
    expect(field("expires").value).toBe(day(days));
    expect(await created()).toHaveProperty("expires_at", endOf(days));
  });

  // The day counts to its last second, and the server takes no end past 3650 days from now.
  it("starts a day earlier on the longest default there is, so that the server takes it", async () => {
    workspaceDefault(3650);
    await mount();
    expect(field("expires").value).toBe(day(3649));
    expect((await created()).expires_at).toBeLessThanOrEqual(Date.now() / 1000 + 3650 * 86_400);
  });

  // A longest expiry below the default is a state the settings accept, and the
  // server cuts every new link down to it, one that should never end as well.
  it.each([
    ["below the default", 30, 7, 7],
    ["above the default", 30, 90, 30],
    ["without a default", null, 90, 90],
  ])("starts on what the link will get with a longest expiry %s", async (_what, days, longest, expected) => {
    workspaceDefault(days, longest);
    await mount();
    expect(field("expires").value).toBe(day(expected));
    expect(await created()).toHaveProperty("expires_at", endOf(expected));
  });

  it("starts empty without a default, and says never", async () => {
    workspaceDefault(null);
    await mount();
    expect(field("expires").value).toBe("");
    expect(await created()).toHaveProperty("expires_at", null);
  });

  it("makes a link that never ends once the day is taken out, although the workspace has a default", async () => {
    workspaceDefault(30);
    await mount();
    await type(field("expires"), "");
    expect(field("expires").value).toBe("");
    expect(await created()).toHaveProperty("expires_at", null);
  });

  // The server then applies the workspace's default, which can also be shorter
  // than the 7 days of the Free plan.
  it.each(["pro", "free"])("names no end and shows none while the default could not be read, on the %s plan", async (plan) => {
    auth.planId = plan;
    unreadable();
    await mount();
    expect(field("expires").value).toBe("");
    expect(await created()).not.toHaveProperty("expires_at");
  });

  it.each([["a picked day", 2], ["an emptied day", null]])("sends %s although the default could not be read", async (_what, days) => {
    unreadable();
    await mount();
    await type(field("expires"), day(2));
    if (days === null) await type(field("expires"), "");
    expect(await created()).toHaveProperty("expires_at", days === null ? null : endOf(days));
  });

  it.each([["a picked day", 2], ["an emptied day", null]])("keeps %s when the default arrives after it", async (_what, days) => {
    let answer: (v: unknown) => void = () => {};
    settingsAnswer(() => new Promise((resolve) => { answer = resolve; }));
    await mount();
    await type(field("expires"), day(2));
    if (days === null) await type(field("expires"), "");
    await act(async () => { answer({ ok: true, settings: { default_share_expiry_days: 30 } }); });
    await flush();
    expect(field("expires").value).toBe(days === null ? "" : day(days));
    expect(await created()).toHaveProperty("expires_at", days === null ? null : endOf(days));
  });

  // The server ends a Free member's link after 7 days, whatever was asked.
  it.each([
    ["no default", null, null, 7],
    ["a longer default", 30, null, 7],
    ["a shorter default", 3, null, 3],
    ["a shorter longest expiry", 30, 2, 2],
  ])("offers at most 7 days on the Free plan with %s", async (_what, days, longest, expected) => {
    auth.planId = "free";
    workspaceDefault(days, longest);
    await mount();
    expect(field("expires").value).toBe(day(expected));
    expect(field("expires").max).toBe(day(7));
    expect($("[data-link-form]")!.textContent).toContain(HINT);
    expect(await created()).toHaveProperty("expires_at", endOf(expected));
  });

  it("makes no link for a later day on the Free plan", async () => {
    auth.planId = "free";
    workspaceDefault(null);
    await mount();
    await type(field("expires"), day(8));
    await click("[data-action=submit-link]");
    expect(calls("POST")).toHaveLength(0);
  });

  it("takes no day past the longest a link can live on a paid plan", async () => {
    workspaceDefault(null);
    await mount();
    expect(field("expires").max).toBe(day(3649));
    expect($("[data-link-form]")!.textContent).not.toContain(HINT);
    await type(field("expires"), day(3650));
    await click("[data-action=submit-link]");
    expect(calls("POST")).toHaveLength(0);
    await type(field("expires"), day(3649));
    expect((await created()).expires_at).toBeLessThanOrEqual(Date.now() / 1000 + 3650 * 86_400);
  });

  // One digit too many still reads as a date in the field. It must never turn
  // into a link without an end.
  it.each(["new", "existing"])("does not save a year with a digit too many on %s link", async (which) => {
    workspaceDefault(30);
    if (which === "existing") links = [link({ expires_at: endOf(20) })];
    await mount();
    if (which === "existing") await click("[data-action=edit-link]");
    await type(field("expires"), "20266-12-31");
    expect(field("expires").value).toBe("20266-12-31");
    await click("[data-action=submit-link]");
    expect([...calls("POST"), ...calls("PATCH")]).toEqual([]);
    // Not even if the field had let it through: the server refuses such an end.
    field("expires").removeAttribute("max");
    await click("[data-action=submit-link]");
    const sent = [...calls("POST"), ...calls("PATCH")];
    expect(sent).toHaveLength(1);
    expect(sent[0][2].expires_at).toBeGreaterThan(Date.now() / 1000 + 3650 * 86_400);
  });

  it.each([["never ends", null, ""], ["ends later than 7 days", endOf(40), day(40)]])("leaves the end of a link that %s alone, on the Free plan too", async (_what, expires_at, shown) => {
    auth.planId = "free";
    workspaceDefault(30);
    links = [link({ expires_at })];
    await mount();
    await click("[data-action=edit-link]");
    expect(settingsReads()).toHaveLength(0);
    expect(field("expires").value).toBe(shown);
    // The day it has is no reason to refuse a change of something else.
    expect(field("expires").checkValidity()).toBe(true);
    await click("[data-field=comments]");
    await click("[data-action=submit-link]");
    expect(calls("PATCH")[0][2]).toEqual({ workspace_id: "ws_1", comments_on: false });
  });

  // The second one is a typing mistake from before the server had a limit.
  it.each([
    ["on the last possible day", () => Date.now() / 1000 + 3650 * 86_400, () => day(3650)],
    ["in a year with a digit too many", () => new Date(20266, 11, 31, 12).getTime() / 1000, () => "20266-12-31"],
  ])("leaves the end of a link %s alone on a paid plan", async (_what, end, shown) => {
    links = [link({ expires_at: end() })];
    await mount();
    await click("[data-action=edit-link]");
    expect(field("expires").value).toBe(shown());
    await click("[data-field=comments]");
    await click("[data-action=submit-link]");
    expect(calls("PATCH")[0]?.[2]).toEqual({ workspace_id: "ws_1", comments_on: false });
  });

  it("offers a longer end neither for an existing link on the Free plan, and says why", async () => {
    auth.planId = "free";
    links = [link({ expires_at: endOf(3) })];
    await mount();
    await click("[data-action=edit-link]");
    expect(field("expires").max).toBe(day(7));
    expect(document.getElementById(field("expires").getAttribute("aria-describedby")!)!.textContent).toBe(HINT);
    await type(field("expires"), day(8));
    await click("[data-action=submit-link]");
    expect(calls("PATCH")).toHaveLength(0);
    await type(field("expires"), day(7));
    await click("[data-action=submit-link]");
    expect(calls("PATCH")[0][2]).toEqual({ workspace_id: "ws_1", expires_at: endOf(7) });
  });

  // The server goes by the plan of whoever made the link.
  it("sets no Free limit on a link somebody else made", async () => {
    auth.planId = "free";
    links = [link({ created_by: "u_owner", expires_at: endOf(3) })];
    await mount();
    await click("[data-action=edit-link]");
    expect(field("expires").max).toBe(day(3649));
    expect($("[data-link-form]")!.textContent).not.toContain(HINT);
  });
});
