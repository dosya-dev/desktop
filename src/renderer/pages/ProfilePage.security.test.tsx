// apps/desktop/src/renderer/pages/ProfilePage.security.test.tsx
//
// The account security pages tell the truth: the session list is what the
// server has now, a two-factor status nobody could load is never shown as
// "not enabled", an action that fails says so, and changing the password asks
// about everything else that would stay signed in.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClientProvider, onlineManager } from "@tanstack/react-query";

const h = vi.hoisted(() => ({
  get: vi.fn(), put: vi.fn(), post: vi.fn(), del: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  user: { id: "u1", name: "Ada", email: "ada@example.test", avatar_url: "avatars/u1" as string | null },
  refreshUser: vi.fn(),
}));
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  api: { get: h.get, put: h.put, post: h.post, patch: vi.fn(), delete: h.del },
  apiBase: () => "https://api.test",
}));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: h.user, refreshUser: h.refreshUser }) }));
vi.mock("@/lib/family-api", async (orig) => ({ ...(await orig<typeof import("@/lib/family-api")>()), getFamily: async () => null }));
vi.mock("../lib/use-distribution", () => ({ useDistribution: () => "direct" }));
vi.mock("sonner", () => ({ toast: h.toast }));

const { ProfilePage } = await import("./ProfilePage");
const { ApiError, NetworkError } = await import("@/lib/api-client");
// The app's own client: stale times and retries as shipped.
const { queryClient } = await import("@/lib/query-client");

const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;
const session = (id: string, device: string, is_current = false) => ({ id, device, kind: "desktop", browser: "Chrome", meta: "Berlin", is_current, created_at: NOW });
const MAC = session("s1", "MacBook Pro", true);
const LAPTOP = session("s2", "Unknown Laptop");
const TFA_OFF = { ok: true, method: null, totp_enabled: false, recovery_codes_remaining: 0 };
const TFA_ON = { ok: true, method: "totp", totp_enabled: true, recovery_codes_remaining: 2 };

/** The account as the server has it. A value that is an Error is thrown, a function may wait. */
let server: { sessions: unknown; tfa: unknown; keys: unknown; connections: unknown };
const answer = async (v: unknown) => {
  const value = typeof v === "function" ? await v() : v;
  if (value instanceof Error) throw value;
  return value;
};

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as { electronAPI: unknown }).electronAPI = new Proxy(
    { getApiBase: async () => "https://api.test" },
    { get: (o, k) => (k in o ? (o as Record<string | symbol, unknown>)[k] : async () => null) },
  );
});

let root: Root | null = null;
let box: HTMLDivElement;
beforeEach(() => {
  queryClient.clear();
  const defaults = queryClient.getDefaultOptions();
  queryClient.setDefaultOptions({ ...defaults, queries: { ...defaults.queries, retryDelay: 1 } });
  for (const f of [h.get, h.put, h.post, h.del, h.refreshUser, h.toast.success, h.toast.error]) f.mockReset();
  h.user.avatar_url = "avatars/u1";
  server = { sessions: [MAC, LAPTOP], tfa: TFA_OFF, keys: [], connections: [] };
  h.get.mockImplementation(async (p: string) => {
    if (p === "/api/me/sessions") return { ok: true, sessions: await answer(server.sessions) };
    if (p === "/api/me/2fa/status") return answer(server.tfa);
    if (p === "/api/me/api-keys") return { ok: true, keys: await answer(server.keys) };
    if (p === "/api/me/ai-connections") return { ok: true, connections: await answer(server.connections) };
    throw new Error(`unexpected GET ${p}`);
  });
  h.put.mockResolvedValue({ ok: true, revoked_api_keys: 0, disconnected_ai_apps: 0 });
  h.post.mockResolvedValue({ ok: true });
  h.del.mockResolvedValue({ ok: true });
});
afterEach(() => {
  onlineManager.setOnline(true);
  if (root) act(() => root!.unmount());
  box?.remove();
  root = null;
});

const flush = async (n = 12) => { for (let i = 0; i < n; i++) await act(async () => { await new Promise((r) => setTimeout(r, 2)); }); };
const mount = async (tab: string) => {
  box = document.createElement("div");
  document.body.appendChild(box);
  root = createRoot(box);
  await act(async () => {
    root!.render(<QueryClientProvider client={queryClient}><MemoryRouter><ProfilePage /></MemoryRouter></QueryClientProvider>);
  });
  await flush();
  await press(tab);
};
const find = (text: string, scope: ParentNode = document.body) => [...scope.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.textContent?.trim() === text).at(-1);
const press = async (text: string, scope?: ParentNode) => {
  const b = find(text, scope);
  if (!b) throw new Error(`no button "${text}"`);
  await act(async () => { b.click(); });
  await flush();
};
const text = () => document.body.textContent ?? "";
const dialog = () => document.body.querySelector<HTMLElement>("[role=dialog]")!;
const type = async (label: string, value: string) => {
  const l = [...document.body.querySelectorAll<HTMLLabelElement>("label")].filter((x) => x.textContent?.trim() === label).at(-1)!;
  await act(async () => {
    const el = document.getElementById(l.htmlFor) as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const asked = (p: string) => h.get.mock.calls.filter(([x]) => x === p).length;
const deferred = <T,>() => { let resolve!: (v: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve }; };
const errorShown = () => h.toast.error.mock.calls.map(([title, o]) => [title, (o as { description?: string } | undefined)?.description].filter(Boolean).join(": "));

const PASSWORD = "Password & 2FA";
const NOT_ENABLED = "2FA is not enabled";
const REVOKE_ALL = "Revoke all other sessions";

const changePassword = async () => {
  await type("Current password", "old passphrase here");
  await type("New password", "new passphrase here");
  await type("Confirm new password", "new passphrase here");
  await press("Change password", dialog());
  return (h.put.mock.calls.at(-1)?.[1] as Record<string, unknown> | undefined);
};

describe("Sessions", () => {
  it("shows who is still signed in after a password change", async () => {
    await mount("Sessions");
    expect(text()).toContain("Unknown Laptop");
    await press(PASSWORD);
    await press("Change password");
    h.put.mockResolvedValue({ ok: true });
    const sessions = deferred<unknown>();
    server.sessions = () => sessions.promise;
    await changePassword();
    await press("Sessions");
    // The list from before the change is not shown while the new one is on its way.
    expect(text()).not.toContain("Unknown Laptop");
    await act(async () => { sessions.resolve([MAC]); });
    await flush();
    expect(text()).toContain("MacBook Pro");
    expect(text()).not.toContain("Unknown Laptop");
  });

  it("asks the server again on every visit", async () => {
    server.sessions = [MAC];
    await mount("Sessions");
    await press(PASSWORD);
    server.sessions = [MAC, LAPTOP];
    await press("Sessions");
    expect(text()).toContain("Unknown Laptop");
  });

  it("says so when the other sessions could not be revoked, and shows what is left", async () => {
    await mount("Sessions");
    h.del.mockImplementation(async () => { server.sessions = [MAC, session("s3", "Old Phone")]; throw new ApiError("Too many requests, try again later", 429); });
    await press(REVOKE_ALL);
    expect(h.toast.success).not.toHaveBeenCalled();
    expect(errorShown()).toHaveLength(1);
    expect(errorShown()[0]).toContain("Too many requests, try again later");
    expect(text()).toContain("Old Phone");
    expect(text()).not.toContain("Unknown Laptop");
  });

  it("says so at once when there is no connection, instead of revoking later on its own", async () => {
    await mount("Sessions");
    onlineManager.setOnline(false);
    h.del.mockRejectedValue(new NetworkError("Can't reach the server"));
    await press(REVOKE_ALL);
    expect(h.del).toHaveBeenCalledTimes(1);
    expect(errorShown()).toHaveLength(1);
    onlineManager.setOnline(true);
    await flush();
    expect(h.del).toHaveBeenCalledTimes(1);
  });

  it("does not revoke twice while the first request runs", async () => {
    const slow = deferred<unknown>();
    h.del.mockImplementation(() => slow.promise);
    await mount("Sessions");
    await press(REVOKE_ALL);
    expect(find(REVOKE_ALL)!.disabled).toBe(true);
    await press(REVOKE_ALL);
    expect(h.del).toHaveBeenCalledTimes(1);
    server.sessions = [MAC];
    await act(async () => { slow.resolve({ ok: true }); });
    await flush();
    expect(text()).not.toContain("Unknown Laptop");
    expect(h.toast.success).toHaveBeenCalledTimes(1);
  });

  it("drops a session that was already gone when revoking it is refused", async () => {
    await mount("Sessions");
    h.del.mockImplementation(async () => { server.sessions = [MAC]; throw new ApiError("Session not found", 404); });
    await act(async () => { box.querySelector<HTMLButtonElement>('button[aria-label="Revoke"]')!.click(); });
    await flush();
    expect(errorShown()[0]).toContain("Session not found");
    expect(text()).not.toContain("Unknown Laptop");
  });

  it("shows the error state offline and recovers when the connection is back", async () => {
    server.sessions = new NetworkError("Can't reach the server");
    onlineManager.setOnline(false);
    await mount("Sessions");
    expect(box.querySelector('[data-testid="sessions-error"]')).toBeTruthy();
    server.sessions = [MAC];
    await act(async () => { onlineManager.setOnline(true); });
    await flush();
    expect(box.querySelector('[data-testid="sessions-error"]')).toBeNull();
    expect(text()).toContain("MacBook Pro");
  });
});

describe("Two-factor sign-in", () => {
  it("says that the status could not be loaded, never that it is not enabled", async () => {
    server.tfa = new ApiError("boom", 500);
    await mount(PASSWORD);
    expect(text()).not.toContain(NOT_ENABLED);
    expect(find("Set up authenticator app")).toBeUndefined();
    expect(find("Use email instead")).toBeUndefined();
    expect(text()).toContain("Something went wrong on our side");
    server.tfa = TFA_ON;
    await press("Try again");
    expect(text()).toContain("Authenticator app enabled");
    expect(find("Try again")).toBeUndefined();
  });

  it("says nothing about it while the answer is on its way", async () => {
    const status = deferred<unknown>();
    server.tfa = () => status.promise;
    await mount(PASSWORD);
    expect(text()).not.toContain(NOT_ENABLED);
    expect(find("Set up authenticator app")).toBeUndefined();
    await act(async () => { status.resolve(TFA_OFF); });
    await flush();
    expect(text()).toContain(NOT_ENABLED);
    expect(find("Set up authenticator app")).toBeTruthy();
  });

  it("does not go on saying \"enabled\" after it was turned off and the new status cannot be read", async () => {
    server.tfa = TFA_ON;
    await mount(PASSWORD);
    await press("Disable 2FA");
    await type("Password", "old passphrase here");
    server.tfa = new ApiError("boom", 503);
    await press("Disable 2FA", dialog());
    expect(text()).not.toContain("Authenticator app enabled");
    expect(text()).not.toContain(NOT_ENABLED);
    expect(find("Try again")).toBeTruthy();
  });

  it("no longer says \"enabled\" once the server turned it off, however slow the new status is", async () => {
    server.tfa = TFA_ON;
    await mount(PASSWORD);
    await press("Disable 2FA");
    await type("Password", "old passphrase here");
    const status = deferred<unknown>();
    server.tfa = () => status.promise;
    await press("Disable 2FA", dialog());
    expect(h.toast.success).toHaveBeenCalledTimes(1);
    expect(text()).not.toContain("Authenticator app enabled");
    expect(text()).not.toContain("recovery codes remaining");
    expect(text()).not.toContain(NOT_ENABLED);
    expect(find("Disable 2FA")).toBeUndefined();
    await act(async () => { status.resolve(TFA_OFF); });
    await flush();
    expect(text()).toContain(NOT_ENABLED);
  });

  it("asks what the server has when the answer to turning it off got lost", async () => {
    server.tfa = TFA_ON;
    await mount(PASSWORD);
    await press("Disable 2FA");
    await type("Password", "old passphrase here");
    h.post.mockImplementation(async () => { server.tfa = TFA_OFF; throw new NetworkError("Can't reach the server"); });
    await press("Disable 2FA", dialog());
    expect(errorShown()).toHaveLength(1);
    expect(text()).not.toContain("Authenticator app enabled");
    expect(text()).toContain(NOT_ENABLED);
  });

  it("does not ask again when the server refused", async () => {
    server.tfa = TFA_ON;
    await mount(PASSWORD);
    const before = asked("/api/me/2fa/status");
    await press("Disable 2FA");
    await type("Password", "wrong passphrase");
    h.post.mockRejectedValue(new ApiError("Current password is incorrect", 401));
    await press("Disable 2FA", dialog());
    expect(text()).toContain("Authenticator app enabled");
    expect(asked("/api/me/2fa/status")).toBe(before);
  });

  it("counts the new recovery codes after they were made", async () => {
    server.tfa = TFA_ON;
    await mount(PASSWORD);
    expect(text()).toContain("2 recovery codes remaining");
    await press("Regenerate recovery codes");
    await type("Password", "old passphrase here");
    h.post.mockImplementation(async () => { server.tfa = { ...TFA_ON, recovery_codes_remaining: 10 }; return { ok: true, recovery_codes: ["aaaa-1111"] }; });
    await press("Regenerate codes", dialog());
    expect(text()).toContain("aaaa-1111");
    await press("I've saved these codes");
    expect(text()).toContain("10 recovery codes remaining");
  });

  it("is not turned off later on its own when there was no connection", async () => {
    server.tfa = TFA_ON;
    await mount(PASSWORD);
    await press("Disable 2FA");
    await type("Password", "old passphrase here");
    onlineManager.setOnline(false);
    h.post.mockRejectedValue(new NetworkError("Can't reach the server"));
    await press("Disable 2FA", dialog());
    expect(h.post).toHaveBeenCalledTimes(1);
    expect(errorShown()).toHaveLength(1);
    await act(async () => { onlineManager.setOnline(true); });
    await flush();
    expect(h.post).toHaveBeenCalledTimes(1);
  });

  it("asks the server again on every visit", async () => {
    await mount(PASSWORD);
    expect(text()).toContain(NOT_ENABLED);
    await press("Sessions");
    server.tfa = TFA_ON;
    await press(PASSWORD);
    expect(text()).toContain("Authenticator app enabled");
  });
});

describe("Changing the password: \"Also sign out apps and API keys\"", () => {
  const key = (id: string, over: Partial<{ last_used_at: number | null; expires_at: number | null }> = {}) => ({ id, name: id, last_used_at: NOW - DAY, expires_at: null, ...over });
  const quiet = (id: string) => key(id, { last_used_at: NOW - 31 * DAY });
  const app = (id: string) => ({ id, clientName: id, workspaceId: "w", workspaceName: "Acme", scopes: ["files.read"], createdAt: NOW - 200 * DAY });
  const checkbox = () => dialog().querySelector<HTMLInputElement>('input[type="checkbox"]');
  const KEYS_SENTENCE = "stop working until you create a new key";
  const open = async (keys: unknown, connections: unknown) => {
    server.keys = keys;
    server.connections = connections;
    await mount(PASSWORD);
    await press("Change password");
  };

  it("asks when only AI apps are connected, and starts ticked, as nobody can see when they were last used", async () => {
    await open([], [app("one"), app("two")]);
    expect(dialog().textContent).toContain("Also sign out apps and API keys (2 active)");
    // Nothing here uses a key, so nothing is said about keys.
    expect(dialog().textContent).not.toContain(KEYS_SENTENCE);
    expect(checkbox()!.checked).toBe(true);
    expect(await changePassword()).toEqual({ current_password: "old passphrase here", new_password: "new passphrase here", revoke_api_keys: true });
  });

  it("leaves them connected when the box is unticked", async () => {
    await open([], [app("one")]);
    await act(async () => { checkbox()!.click(); });
    expect(await changePassword()).toMatchObject({ revoke_api_keys: false });
  });

  it("starts the same for AI apps next to a key that has run out", async () => {
    await open([key("expired", { expires_at: NOW - DAY })], [app("one")]);
    expect(dialog().textContent).toContain("(1 active)");
    expect(checkbox()!.checked).toBe(true);
  });

  it("counts working keys only when no AI app is connected, and says how many went", async () => {
    h.put.mockResolvedValue({ ok: true, revoked_api_keys: 3, disconnected_ai_apps: 0 });
    await open([key("busy"), quiet("quiet"), key("expired", { expires_at: NOW - DAY })], []);
    expect(dialog().textContent).toContain("(2 active)");
    expect(dialog().textContent).toContain(KEYS_SENTENCE);
    expect(checkbox()!.checked).toBe(true);
    expect(await changePassword()).toMatchObject({ revoke_api_keys: true });
    expect(h.toast.success.mock.calls).toEqual([["Password changed. Other sessions have been revoked.", { description: "We removed 3 API keys." }]]);
  });

  it("counts both, and the working keys decide how the box starts", async () => {
    await open([key("busy")], [app("one"), app("two")]);
    expect(dialog().textContent).toContain("(3 active)");
    expect(checkbox()!.checked).toBe(false);
    expect(await changePassword()).toMatchObject({ revoke_api_keys: false });
    expect(h.toast.success.mock.calls).toEqual([["Password changed. Other sessions have been revoked.", undefined]]);
  });

  it("starts ticked for a key that went quiet, with AI apps connected too, and can be unticked", async () => {
    await open([key("never", { last_used_at: null })], [app("one")]);
    expect(dialog().textContent).toContain("(2 active)");
    expect(checkbox()!.checked).toBe(true);
    await act(async () => { checkbox()!.click(); });
    expect(await changePassword()).toMatchObject({ revoke_api_keys: false });
  });

  it("does not ask when nothing is signed in that way", async () => {
    await open([key("expired", { expires_at: NOW - DAY })], []);
    expect(checkbox()).toBeNull();
    expect(await changePassword()).toMatchObject({ revoke_api_keys: false });
  });

  for (const what of ["API keys", "AI apps"]) {
    it(`signs everything out when the ${what} cannot be read`, async () => {
      const failure = new ApiError("boom", 503);
      await open(what === "API keys" ? failure : [key("busy")], what === "AI apps" ? failure : [app("one")]);
      expect(checkbox()).toBeNull();
      expect(await changePassword()).toMatchObject({ revoke_api_keys: true });
    });
  }

  it("waits for both answers before the password can be sent", async () => {
    const apps = deferred<unknown>();
    await open([], () => apps.promise);
    await type("Current password", "old passphrase here");
    await type("New password", "new passphrase here");
    await type("Confirm new password", "new passphrase here");
    expect(find("Change password", dialog())!.disabled).toBe(true);
    await act(async () => { apps.resolve([app("one")]); });
    await flush();
    expect(find("Change password", dialog())!.disabled).toBe(false);
    expect(dialog().textContent).toContain("(1 active)");
  });

  for (const what of ["API keys", "AI apps"]) {
    it(`stops waiting after eight seconds when the ${what} do not answer, and signs everything out`, async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const silent = () => new Promise(() => {});
        await open(what === "API keys" ? silent : [key("busy")], what === "AI apps" ? silent : [app("one")]);
        await type("Current password", "old passphrase here");
        await type("New password", "new passphrase here");
        await type("Confirm new password", "new passphrase here");
        await act(async () => { await vi.advanceTimersByTimeAsync(7_000); });
        expect(find("Change password", dialog())!.disabled).toBe(true);
        await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
        expect(find("Change password", dialog())!.disabled).toBe(false);
        expect(checkbox()).toBeNull();
        expect(await changePassword()).toMatchObject({ revoke_api_keys: true });
      } finally { vi.useRealTimers(); }
    });
  }

  it("waits again when the dialog is opened again, and still asks when the answer comes late", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const apps = deferred<unknown>();
      await open([key("busy")], () => apps.promise);
      await act(async () => { await vi.advanceTimersByTimeAsync(8_500); });
      await press("Cancel", dialog());
      await press("Change password");
      await type("Current password", "old passphrase here");
      await type("New password", "new passphrase here");
      await type("Confirm new password", "new passphrase here");
      expect(find("Change password", dialog())!.disabled).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(8_500); });
      expect(find("Change password", dialog())!.disabled).toBe(false);
      await act(async () => { apps.resolve([]); });
      await flush();
      expect(checkbox()!.checked).toBe(false);
      expect(await changePassword()).toMatchObject({ revoke_api_keys: false });
    } finally { vi.useRealTimers(); }
  });

  it("asks afresh when the dialog is opened again", async () => {
    await open([quiet("quiet")], []);
    await act(async () => { checkbox()!.click(); });
    await press("Cancel", dialog());
    await press("Change password");
    expect(checkbox()!.checked).toBe(true);
    await press("Cancel", dialog());
    server.keys = [];
    await press("Change password");
    expect(checkbox()).toBeNull();
    expect(asked("/api/me/api-keys")).toBe(3);
    // The answer of an earlier opening does not stand in for one that failed.
    await press("Cancel", dialog());
    server.keys = new ApiError("boom", 503);
    await press("Change password");
    expect(await changePassword()).toMatchObject({ revoke_api_keys: true });
  });

  it("is not changed later on its own when there is no connection", async () => {
    await open([], []);
    onlineManager.setOnline(false);
    h.put.mockRejectedValue(new NetworkError("Can't reach the server"));
    await changePassword();
    expect(h.put).toHaveBeenCalledTimes(1);
    expect(errorShown()).toHaveLength(1);
    await act(async () => { onlineManager.setOnline(true); });
    await flush();
    expect(h.put).toHaveBeenCalledTimes(1);
  });

  it("says why the password was not changed, and keeps what was typed", async () => {
    await open([], []);
    h.put.mockRejectedValue(new ApiError("Current password is incorrect", 401));
    await changePassword();
    expect(errorShown()[0]).toContain("Current password is incorrect");
    expect(dialog().querySelectorAll<HTMLInputElement>('input[type="password"]')[1].value).toBe("new passphrase here");
  });
});

describe("The profile picture", () => {
  it("says so when removing it fails", async () => {
    await mount("Identity");
    h.del.mockRejectedValue(new ApiError("The picture is busy, try again", 409));
    await press("Remove avatar");
    expect(h.del).toHaveBeenCalledWith("/api/me/avatar");
    expect(h.toast.success).not.toHaveBeenCalled();
    expect(errorShown()).toEqual(["Delete failed: The picture is busy, try again"]);
    expect(find("Remove avatar")!.disabled).toBe(false);
  });

  it("says so at once when there is no connection", async () => {
    await mount("Identity");
    onlineManager.setOnline(false);
    h.del.mockRejectedValue(new NetworkError("offline"));
    await press("Remove avatar");
    expect(errorShown()).toEqual(["Delete failed: Can't reach the server. Check your connection and try again."]);
  });

  it("is removed when the server did", async () => {
    await mount("Identity");
    await press("Remove avatar");
    expect(h.refreshUser).toHaveBeenCalledTimes(1);
    expect(h.toast.error).not.toHaveBeenCalled();
  });
});
