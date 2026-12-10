// A failed load must never read as an empty list. Each screen here, when its
// request fails, shows the shared error state (not its empty copy) and its
// Try again asks again.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const get = vi.fn();
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  api: { get: (p: string) => get(p), put: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
  apiRequest: vi.fn(),
  apiBase: () => "https://api.test",
}));
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ active: { id: "ws1", name: "Team" }, workspaces: [{ id: "ws1", name: "Team" }], setActive: () => {}, isLoading: false, isError: false, refetch: () => {} }),
}));
vi.mock("@/lib/use-permissions", () => ({
  usePermissions: () => ({ can: () => true, permissions: { access_files: true }, userId: "u1", roleId: null, roleName: null, rootFolderId: null, rootFolderName: null }),
}));
vi.mock("@/lib/family-api", async (orig) => ({ ...(await orig<typeof import("@/lib/family-api")>()), getFamily: async () => ({ ok: true, role: "none", eligible: false }) }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { id: "u1", name: "Me", email: "me@x.test" }, refreshUser: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const { ApiError } = await import("@/lib/api-client");
const { SearchPage } = await import("./SearchPage");
const { SharedLinksPage } = await import("./SharedLinksPage");
const { FileRequestsPage } = await import("./FileRequestsPage");
const { NotificationsPage } = await import("./NotificationsPage");
const { NotificationBell } = await import("@/components/notifications/NotificationBell");
const { SettingsPage } = await import("./SettingsPage");
const { TeamPage } = await import("./TeamPage");
const { ProfilePage } = await import("./ProfilePage");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
let root: Root | null = null; let container: HTMLDivElement | null = null;

/** Paths (by prefix) that fail with a 500 until `heal()` is called. */
let failing: string[] = [];
let ok: Record<string, unknown> = {};
const heal = () => { failing = []; };

beforeEach(() => {
  Element.prototype.scrollIntoView = function () {};
  (window as unknown as { electronAPI: unknown }).electronAPI = new Proxy(
    { getApiBase: async () => "https://api.test" },
    { get: (o, k) => (k in o ? (o as Record<string | symbol, unknown>)[k] : async () => null) },
  );
  get.mockReset();
  get.mockImplementation(async (p: string) => {
    if (failing.some((f) => p.startsWith(f))) throw new ApiError("Internal error", 500);
    const hit = Object.keys(ok).find((k) => p.startsWith(k));
    return hit ? ok[hit] : { ok: true };
  });
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove(); root = null; container = null;
  failing = []; ok = {};
});

const flush = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
async function mount(node: ReactNode, url = "/") {
  container = document.createElement("div"); document.body.appendChild(container);
  root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { gcTime: 0 } } });
  await act(async () => {
    root!.render(<QueryClientProvider client={qc}><MemoryRouter initialEntries={[url]}>{node}</MemoryRouter></QueryClientProvider>);
  });
  await flush();
}
const text = () => document.body.textContent ?? "";
const errorState = () => document.body.querySelector("[data-error-state]");
const calls = (prefix: string) => get.mock.calls.filter(([p]) => String(p).startsWith(prefix)).length;
async function retry() {
  const btn = errorState()?.querySelector<HTMLButtonElement>("[data-error-retry]") ?? document.body.querySelector<HTMLButtonElement>("[data-error-retry]");
  expect(btn).toBeTruthy();
  await act(async () => { btn!.click(); });
  await flush();
}

describe("a failed load shows an error with Try again, never the empty copy", () => {
  it("Search", async () => {
    failing = ["/api/search?"];
    ok = { "/api/search?": { ok: true, query: "rec", files: [{ id: "f1", name: "report.pdf", size_bytes: 5, mime_type: "application/pdf", extension: "pdf", region: "eu", folder_id: "d1", uploader_name: null, created_at: 1 }], folders: [], shared: [], file_requests: [] } };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true, files: [], partial: false }), { status: 200 })));
    await mount(<SearchPage />, "/search?q=rec");
    expect(errorState()).toBeTruthy();
    expect(text()).toContain("We couldn't finish this search");
    expect(text()).not.toContain("No results for");
    expect(text()).not.toContain("report.pdf");
    const before = calls("/api/search?");
    heal();
    await retry();
    expect(calls("/api/search?")).toBeGreaterThan(before);
    expect(errorState()).toBeNull();
    expect(text()).toContain("report.pdf");
    vi.unstubAllGlobals();
  });

  it("Share links", async () => {
    failing = ["/api/shares?"];
    ok = { "/api/shares?": { ok: true, links: [], stats: { active: 0, total_views: 0, expiring: 0, total: 0 } } };
    await mount(<SharedLinksPage />);
    expect(errorState()).toBeTruthy();
    expect(text()).not.toContain("You haven't shared anything yet");
    heal();
    await retry();
    expect(errorState()).toBeNull();
    expect(text()).toContain("You haven't shared anything yet");
  });

  it("File requests", async () => {
    failing = ["/api/file-requests?"];
    ok = { "/api/file-requests?": { ok: true, requests: [] } };
    await mount(<FileRequestsPage />);
    expect(document.body.querySelector('[data-testid="requests-error"]')).toBeTruthy();
    expect(document.body.querySelector('[data-testid="requests-empty"]')).toBeNull();
    heal();
    await retry();
    expect(errorState()).toBeNull();
    expect(document.body.querySelector('[data-testid="requests-empty"]')).toBeTruthy();
  });

  it("File request detail: uploads and recipients", async () => {
    const req = { id: "r1", token: "t", title: "Taxes", message: null, is_password_protected: 0, expires_at: null, allowed_extensions: null, max_file_size_bytes: null, max_files: null, upload_count: 0, is_revoked: 0, created_at: 1, folder_id: null, created_by_name: null, folder_name: null, url: "https://dosya.dev/r/t" };
    failing = ["/api/file-requests/r1/uploads", "/api/file-requests/r1/recipients"];
    ok = { "/api/file-requests?": { ok: true, requests: [req] }, "/api/file-requests/r1/uploads": { ok: true, uploads: [] }, "/api/file-requests/r1/recipients": { ok: true, recipients: [] } };
    await mount(<FileRequestsPage />);
    await act(async () => { document.body.querySelector<HTMLButtonElement>('[data-testid="request-r1-open"]')!.click(); });
    await flush();
    const tid = (id: string) => document.body.querySelector(`[data-testid="${id}"]`);
    expect(tid("request-uploads-error")).toBeTruthy();
    expect(tid("request-recipients-error")).toBeTruthy();
    expect(tid("request-uploads-empty")).toBeNull();
    expect(tid("request-recipients-empty")).toBeNull();
    heal();
    await act(async () => { tid("request-uploads-error")!.querySelector<HTMLButtonElement>("[data-error-retry]")!.click(); });
    await act(async () => { tid("request-recipients-error")!.querySelector<HTMLButtonElement>("[data-error-retry]")!.click(); });
    await flush();
    expect(tid("request-uploads-empty")).toBeTruthy();
    expect(tid("request-recipients-empty")).toBeTruthy();
  });

  it("Notifications inbox", async () => {
    failing = ["/api/notifications?"];
    ok = { "/api/notifications?": { ok: true, items: [], nextBefore: null } };
    await mount(<NotificationsPage />);
    expect(document.body.querySelector('[data-testid="inbox-error"]')).toBeTruthy();
    expect(document.body.querySelector('[data-testid="inbox-empty"]')).toBeNull();
    heal();
    await retry();
    expect(errorState()).toBeNull();
    expect(document.body.querySelector('[data-testid="inbox-empty"]')).toBeTruthy();
  });

  it("Notification bell flyout (compact)", async () => {
    failing = ["/api/notifications?"];
    ok = { "/api/notifications/summary": { ok: true, unread: 0, latest: null }, "/api/notifications?": { ok: true, items: [], nextBefore: null } };
    await mount(<NotificationBell />);
    const bell = document.body.querySelector<HTMLButtonElement>('button[aria-label="Notifications"]')!;
    await act(async () => { bell.click(); });
    await flush();
    expect(document.body.querySelector('[data-error-state="compact"]')).toBeTruthy();
    expect(document.body.querySelector('[data-testid="inbox-empty"]')).toBeNull();
    heal();
    await retry();
    expect(errorState()).toBeNull();
    expect(document.body.querySelector('[data-testid="inbox-empty"]')).toBeTruthy();
  });

  it("Workspace settings: no blank form", async () => {
    failing = ["/api/workspaces/ws1"];
    ok = {
      "/api/workspaces/ws1": {
        ok: true,
        workspace: { id: "ws1", name: "Family photos", slug: "family", icon_initials: "FP", icon_color: "#0e7490", icon_image_url: null },
        settings: { max_file_size_gb: 5, max_total_storage_gb: 100, max_storage_per_member_gb: 10, max_concurrent_uploads: 4, allowed_extensions: null, blocked_extensions: null, require_2fa: 0, disable_share_links: 0, force_share_password: 0, share_max_expiry_days: null },
      },
    };
    await mount(<SettingsPage />);
    expect(document.body.querySelector('[data-testid="settings-error"]')).toBeTruthy();
    expect(text()).not.toContain("Save changes");
    heal();
    await retry();
    expect(errorState()).toBeNull();
    expect(text()).toContain("Save changes");
  });

  it("Team: a server error offers Try again", async () => {
    failing = ["/api/team?"];
    ok = { "/api/team?": { ok: true, members: [], invites: [] }, "/api/roles?": { ok: true, roles: [] } };
    await mount(<TeamPage />);
    expect(text()).toContain("We couldn't load the members");
    expect(text()).not.toContain("No members yet");
    const before = calls("/api/team?");
    heal();
    await retry();
    expect(calls("/api/team?")).toBeGreaterThan(before);
    expect(text()).not.toContain("We couldn't load the members");
  });

  it("Team: a 403 is the role, so no Try again", async () => {
    get.mockImplementation(async (p: string) => {
      if (p.startsWith("/api/team?")) throw new ApiError("Forbidden", 403);
      return { ok: true, roles: [] };
    });
    await mount(<TeamPage />);
    expect(text()).toContain("We couldn't load the members");
    expect(document.body.querySelector("[data-error-retry]")).toBeNull();
  });

  it("Profile sessions", async () => {
    failing = ["/api/me/sessions"];
    ok = { "/api/me/sessions": { ok: true, sessions: [{ id: "s1", device: "Mac", kind: "desktop", browser: "dosya", meta: "now", is_current: true, created_at: 1 }] } };
    await mount(<ProfilePage />, "/profile?tab=sessions");
    expect(document.body.querySelector('[data-testid="sessions-error"]')).toBeTruthy();
    heal();
    await retry();
    expect(errorState()).toBeNull();
    expect(text()).toContain("Mac - dosya");
  });

  it("Profile notification preferences", async () => {
    failing = ["/api/me/notifications"];
    ok = { "/api/me/notifications": { ok: true, groups: [{ key: "g1", label: "Uploads", description: "When files arrive", enabled: true, options: [] }] } };
    await mount(<ProfilePage />, "/profile?tab=notifications");
    expect(document.body.querySelector('[data-testid="notification-prefs-error"]')).toBeTruthy();
    heal();
    await retry();
    expect(errorState()).toBeNull();
    expect(document.body.querySelector('[data-testid="notif-group-g1"]')).toBeTruthy();
  });
});
