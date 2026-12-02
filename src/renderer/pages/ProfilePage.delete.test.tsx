import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const apiGet = vi.fn();
const apiPost = vi.fn();
const apiDelete = vi.fn();
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  api: { get: (...a: unknown[]) => apiGet(...a), post: (...a: unknown[]) => apiPost(...a), put: vi.fn(), patch: vi.fn(), delete: (...a: unknown[]) => apiDelete(...a) },
  apiBase: () => "https://api.test",
}));
const sendExitReason = vi.fn();
vi.mock("@/lib/feedback", async (orig) => ({ ...(await orig<typeof import("@/lib/feedback")>()), sendExitReason: (...a: unknown[]) => sendExitReason(...a) }));
vi.mock("@/lib/family-api", async (orig) => ({ ...(await orig<typeof import("@/lib/family-api")>()), getFamily: async () => ({ ok: true, role: "none", eligible: false }) }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { id: "u1", name: "Me", email: "me@x.test" }, refreshUser: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const { ProfilePage } = await import("./ProfilePage");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
let root: Root | null = null; let container: HTMLDivElement | null = null;

beforeEach(() => {
  (window as unknown as { electronAPI: unknown }).electronAPI = new Proxy({ getApiBase: async () => "https://api.test" }, { get: (o, k) => (k in o ? (o as Record<string | symbol, unknown>)[k] : async () => null) });
  for (const f of [apiGet, apiPost, apiDelete, sendExitReason]) f.mockReset();
  apiGet.mockImplementation(async (path: string) =>
    path === "/api/me/delete-preview"
      ? { ok: true, workspaces: [], file_count: 0, total_bytes: 0, blockers: [], window_days: 30, deletion_scheduled_for: null }
      : { ok: true, sessions: [], keys: [], groups: [] });
  apiPost.mockResolvedValue({ ok: true });
  apiDelete.mockResolvedValue({ ok: true, deletion_scheduled_for: 4_000_000_000 });
});
afterEach(() => { if (root) act(() => root!.unmount()); container?.remove(); root = null; container = null; });

const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const btn = (text: string) => [...document.body.querySelectorAll("button")].find((b) => b.textContent?.trim() === text) as HTMLButtonElement;
const tid = <T extends Element>(id: string) => document.body.querySelector<T>(`[data-testid="${id}"]`);
const press = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click(); });

async function openDeleteTab() {
  container = document.createElement("div"); document.body.appendChild(container);
  root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => { root!.render(<QueryClientProvider client={qc}><MemoryRouter><ProfilePage /></MemoryRouter></QueryClientProvider>); });
  await flush();
  await press(btn("Delete account"));
  await flush();
}
async function enterCode() {
  const input = tid<HTMLInputElement>("delete-code")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "123456");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("Profile delete account: leaving reason", () => {
  it("asks for a reason before the code step; Skip goes on and sends nothing", async () => {
    await openDeleteTab();
    await press(tid("start-delete"));
    expect(document.body.textContent).toContain("Before you go, what's the main reason?");
    expect(tid("delete-code-step")).toBeNull();
    expect(apiPost).not.toHaveBeenCalledWith("/api/me/delete-request");
    await press(btn("Skip"));
    expect(apiPost).toHaveBeenCalledWith("/api/me/delete-request");
    await flush();
    await enterCode();
    await press(tid("confirm-delete"));
    expect(apiDelete).toHaveBeenCalledWith("/api/me", { code: "123456" });
    expect(sendExitReason).not.toHaveBeenCalled();
  });

  it("Skip and Continue are disabled while the code request is in flight", async () => {
    let release!: () => void;
    apiPost.mockImplementation((path: string) =>
      path === "/api/me/delete-request" ? new Promise((r) => { release = () => r({ ok: true }); }) : Promise.resolve({ ok: true }));
    await openDeleteTab();
    await press(tid("start-delete"));
    await press(btn("Skip"));
    expect(btn("Skip").disabled).toBe(true);
    expect(btn("Continue").disabled).toBe(true);
    await press(btn("Skip"));
    expect(apiPost.mock.calls.filter((c) => c[0] === "/api/me/delete-request")).toHaveLength(1);
    await act(async () => { release(); });
    await flush();
    expect(tid("delete-code-step")).not.toBeNull();
  });

  it("Cancel on the reason step goes back to the start without a code request", async () => {
    await openDeleteTab();
    await press(tid("start-delete"));
    expect(tid("delete-reason-step")).not.toBeNull();
    await press(btn("Cancel"));
    expect(tid("delete-reason-step")).toBeNull();
    expect(tid("start-delete")).not.toBeNull();
    expect(apiPost).not.toHaveBeenCalledWith("/api/me/delete-request");
  });

  it("delete reason sent after DELETE ok", async () => {
    await openDeleteTab();
    await press(tid("start-delete"));
    await press(btn("I don't use it enough"));
    await press(btn("Continue"));
    await flush();
    await enterCode();
    expect(sendExitReason).not.toHaveBeenCalled();
    await press(tid("confirm-delete"));
    expect(apiDelete).toHaveBeenCalledTimes(1);
    expect(sendExitReason).toHaveBeenCalledExactlyOnceWith({ context: "delete_account", reason: "not_using" });
  });

  it("reason not sent when DELETE fails", async () => {
    apiDelete.mockRejectedValue(new Error("bad code"));
    await openDeleteTab();
    await press(tid("start-delete"));
    await press(btn("I don't use it enough"));
    await press(btn("Continue"));
    await flush();
    await enterCode();
    await press(tid("confirm-delete"));
    expect(sendExitReason).not.toHaveBeenCalled();
  });

  it("a throwing sendExitReason does not break the delete", async () => {
    sendExitReason.mockImplementation(() => { throw new Error("boom"); });
    await openDeleteTab();
    await press(tid("start-delete"));
    await press(btn("Too expensive"));
    await press(btn("Continue"));
    await flush();
    await enterCode();
    await press(tid("confirm-delete"));
    expect(tid("delete-scheduled")).not.toBeNull();
  });
});
