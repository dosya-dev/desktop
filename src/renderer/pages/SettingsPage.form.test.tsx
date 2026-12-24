// apps/desktop/src/renderer/pages/SettingsPage.form.test.tsx
//
// Workspace settings can lock a whole team out of its files, so the forms are
// tied to one workspace: they show and save the one that is open, a save sends
// only what the person changed, newer server values appear while nothing is
// unsaved, and unsaved input is never thrown away by a refetch.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClientProvider, onlineManager } from "@tanstack/react-query";

const h = vi.hoisted(() => ({
  get: vi.fn(), put: vi.fn(), post: vi.fn(), del: vi.fn(), request: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  ws: { active: { id: "wsA", name: "Alpha" } as { id: string; name: string } },
  denied: new Set<string>(),
}));
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  api: { get: h.get, put: h.put, post: h.post, patch: vi.fn(), delete: h.del },
  apiRequest: h.request,
  apiBase: () => "https://api.test",
}));
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ active: h.ws.active, workspaces: [], setActive: () => {}, isLoading: false, isError: false, refetch: () => {} }),
}));
vi.mock("@/lib/use-permissions", () => ({ usePermissions: () => ({ can: (p: string) => !h.denied.has(p), userId: "u1" }) }));
vi.mock("sonner", () => ({ toast: h.toast }));

const { SettingsPage } = await import("./SettingsPage");
const { ApiError, NetworkError } = await import("@/lib/api-client");
// The app's own client: stale times and retries as shipped.
const { queryClient } = await import("@/lib/query-client");

type Row = ReturnType<typeof row>;
const row = (id: string, name: string, s: Record<string, unknown> = {}, w: Record<string, unknown> = {}) => ({
  ok: true,
  workspace: { id, name, slug: id, icon_initials: name[0], icon_color: "#0e7490", icon_image_url: null as string | null, ...w },
  settings: { max_file_size_gb: 5, max_total_storage_gb: 100, max_storage_per_member_gb: 10, max_concurrent_uploads: 4, require_2fa: 0, disable_share_links: 0, force_share_password: 0, share_max_expiry_days: null, ...s } as Record<string, unknown>,
});
const server: Record<string, Row> = {};
const ai: Record<string, { enabled: boolean; index_existing: boolean; excluded_folders: string[] }> = {};

const flush = async (n = 8) => { for (let i = 0; i < n; i++) await act(async () => { await new Promise((r) => setTimeout(r, 2)); }); };

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Element.prototype.scrollIntoView = () => {};
  (window as unknown as { electronAPI: unknown }).electronAPI = { getApiBase: async () => "https://api.test" };
});

let root: Root | null = null;
let box: HTMLDivElement;
beforeEach(() => {
  queryClient.clear();
  const defaults = queryClient.getDefaultOptions();
  queryClient.setDefaultOptions({ ...defaults, queries: { ...defaults.queries, retryDelay: 1 } });
  for (const f of [h.get, h.put, h.post, h.del, h.request, h.toast.success, h.toast.error]) f.mockReset();
  h.denied.clear();
  server.wsA = row("wsA", "Alpha");
  server.wsB = row("wsB", "Beta", { max_file_size_gb: 7, require_2fa: 1, force_share_password: 1 }, { icon_color: "#be185d" });
  ai.wsA = { enabled: false, index_existing: true, excluded_folders: [] };
  ai.wsB = { enabled: false, index_existing: true, excluded_folders: [] };
  h.get.mockImplementation(async (p: string) => {
    const m = /^\/api\/workspaces\/(ws[AB])(\/ai-search)?$/.exec(p);
    if (!m) throw new Error(`unexpected GET ${p}`);
    return structuredClone(m[2]
      ? { ok: true, settings: ai[m[1]], status: { limits: { vectorBudget: 1 } }, can_edit: true }
      : server[m[1]]);
  });
  // The server as it behaves: a write changes exactly the fields it was sent.
  h.put.mockImplementation(async (p: string, body: Record<string, unknown>) => {
    const m = /^\/api\/workspaces\/(ws[AB])(\/settings)?$/.exec(p);
    if (!m) throw new Error(`unexpected PUT ${p}`);
    if (Object.keys(body).length === 0) throw new ApiError("Nothing to update", 400);
    Object.assign(m[2] ? server[m[1]].settings : server[m[1]].workspace, body);
    return { ok: true };
  });
  h.ws.active = { id: "wsA", name: "Alpha" };
});
afterEach(() => {
  onlineManager.setOnline(true);
  if (root) act(() => root!.unmount());
  box?.remove();
  root = null;
});

const render = async () => {
  await act(async () => {
    root!.render(<QueryClientProvider client={queryClient}><MemoryRouter><SettingsPage /></MemoryRouter></QueryClientProvider>);
  });
  await flush();
};
const mount = async () => {
  box = document.createElement("div");
  document.body.appendChild(box);
  root = createRoot(box);
  await render();
};
/** What the switcher in the sidebar does: only the active workspace changes, the page stays. */
const open = async (id: "wsA" | "wsB") => {
  h.ws.active = { id, name: server[id].workspace.name };
  await render();
};
/**
 * Both workspaces were opened a moment ago, as when somebody compares two: the
 * switch then paints from the cache at once, with no loading screen in between
 * that would start the page afresh.
 */
const mountBoth = async () => {
  h.ws.active = { id: "wsB", name: "Beta" };
  await mount();
  await press(btn("AI search"));
  await open("wsA");
  await press(btn("General"));
};
const btn = (text: string) => {
  const b = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((x) => x.textContent?.trim() === text);
  if (!b) throw new Error(`no button "${text}"`);
  return b;
};
const press = async (b: HTMLElement) => { await act(async () => { b.click(); }); await flush(); };
const switches = () => Object.fromEntries([...box.querySelectorAll<HTMLElement>('[role="switch"]')]
  .map((s) => [document.getElementById(s.getAttribute("aria-labelledby")!)?.textContent ?? "?", s.getAttribute("aria-checked") === "true"]));
const flip = async (label: string) => {
  const s = [...box.querySelectorAll<HTMLElement>('[role="switch"]')].find((x) => document.getElementById(x.getAttribute("aria-labelledby")!)?.textContent === label);
  if (!s) throw new Error(`no switch "${label}"`);
  await press(s);
};
const field = (label: string) => {
  const l = [...box.querySelectorAll<HTMLLabelElement>("label")].find((x) => x.textContent?.trim() === label);
  if (!l) throw new Error(`no field "${label}"`);
  return document.getElementById(l.htmlFor) as HTMLInputElement;
};
const type = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush(2);
};
const refetch = async () => {
  await act(async () => { await queryClient.invalidateQueries({ queryKey: ["settings"] }); });
  await flush();
};
const deferred = () => {
  let resolve!: (v: unknown) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

const REQUIRE_2FA = "Require 2FA for all members";
const NO_SHARES = "Disable share links";
const SHARE_PASSWORD = "Force password on share links";
const FILE_SIZE = "Max upload file size (GB)";
const TOTAL = "Total workspace storage cap (GB)";
const PER_MEMBER = "Storage per member (GB)";
const AT_ONCE = "Max simultaneous uploads per member";

describe.each([
  ["the other workspace was open before", mountBoth],
  ["the other workspace is opened for the first time", mount],
])("Workspace settings: the forms belong to the workspace that is open (%s)", (_name, start) => {
  it("shows the other workspace after a switch, on every tab", async () => {
    await start();
    await press(btn("Security"));
    expect(switches()).toEqual({ [REQUIRE_2FA]: false, [NO_SHARES]: false, [SHARE_PASSWORD]: false });

    await open("wsB");
    expect(switches()).toEqual({ [REQUIRE_2FA]: true, [NO_SHARES]: false, [SHARE_PASSWORD]: true });
    await press(btn("Hard limits"));
    expect(field(FILE_SIZE).value).toBe("7");
    await press(btn("General"));
    expect(field("Name").value).toBe("Beta");
    expect(box.querySelector('[role="radio"][aria-checked="true"]')?.getAttribute("aria-label")).toBe("Pink");
  });

  it("one changed switch in the second workspace leaves its other rules on", async () => {
    await start();
    await press(btn("Security"));
    await open("wsB");
    await flip(NO_SHARES);
    await press(btn("Save security"));
    expect(h.put.mock.calls).toEqual([["/api/workspaces/wsB/settings", { disable_share_links: 1 }]]);
    expect(switches()).toEqual({ [REQUIRE_2FA]: true, [NO_SHARES]: true, [SHARE_PASSWORD]: true });
  });

  it("saving the second workspace never renames it to the first", async () => {
    await start();
    await open("wsB");
    await press(btn("Save changes"));
    expect(server.wsB.workspace.name).toBe("Beta");
    await type(field("Name"), "Beta team");
    await press(btn("Save changes"));
    expect(h.put.mock.calls).toEqual([["/api/workspaces/wsB", { name: "Beta team" }]]);
  });

  it("an unsaved change does not follow into the other workspace", async () => {
    await start();
    await type(field("Name"), "Alpha two");
    await press(btn("Hard limits"));
    await type(field(TOTAL), "50");
    await press(btn("Security"));
    await flip(NO_SHARES);

    await open("wsB");
    expect(switches()[NO_SHARES]).toBe(false);
    await press(btn("Save security"));
    await press(btn("Hard limits"));
    expect(field(TOTAL).value).toBe("100");
    await press(btn("Save limits"));
    await press(btn("General"));
    expect(field("Name").value).toBe("Beta");
    await press(btn("Save changes"));
    expect(h.put).not.toHaveBeenCalled();
  });

  it("a save still running during the switch stays with its own workspace", async () => {
    await start();
    await press(btn("Security"));
    await flip(NO_SHARES);
    const slow = deferred();
    h.put.mockImplementationOnce(() => slow.promise);
    await press(btn("Save security"));

    await open("wsB");
    expect(btn("Save security").disabled).toBe(false);
    server.wsA.settings.disable_share_links = 1;
    await act(async () => { slow.resolve({ ok: true }); });
    await flush();
    expect(h.put.mock.calls).toEqual([["/api/workspaces/wsA/settings", { disable_share_links: 1 }]]);
    expect(switches()).toEqual({ [REQUIRE_2FA]: true, [NO_SHARES]: false, [SHARE_PASSWORD]: true });
    await open("wsA");
    expect(switches()).toEqual({ [REQUIRE_2FA]: false, [NO_SHARES]: true, [SHARE_PASSWORD]: false });
  });

  it("an AI search answer that arrives after the switch is not shown for the other workspace", async () => {
    await start();
    await press(btn("AI search"));
    const slow = deferred();
    h.put.mockImplementationOnce(() => slow.promise);
    const aiSwitch = () => box.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Search inside files and photos"]')!;
    await press(aiSwitch());

    await open("wsB");
    // Nothing of the first workspace's running save blocks or marks the second one.
    expect(aiSwitch().disabled).toBe(false);
    // The second workspace's own list is held back, so only the first one's answer could paint.
    h.get.mockImplementation(() => new Promise(() => {}));
    await act(async () => { slow.resolve({ ok: true, settings: { enabled: true, index_existing: true, excluded_folders: [] } }); });
    await flush();
    expect(aiSwitch().getAttribute("aria-checked")).toBe("false");
  });
});

describe("Workspace settings: a save sends only what was changed", () => {
  it("one limit, one switch, one colour", async () => {
    await mount();
    await press(box.querySelector<HTMLElement>('[role="radio"][aria-label="Blue"]')!);
    await press(btn("Save changes"));
    expect(Object.keys(h.put.mock.calls[0][1])).toEqual(["icon_color"]);
    await press(btn("Hard limits"));
    await type(field(PER_MEMBER), "20");
    await press(btn("Save limits"));
    await press(btn("Security"));
    await flip(REQUIRE_2FA);
    await press(btn("Save security"));
    expect(h.put.mock.calls.slice(1)).toEqual([
      ["/api/workspaces/wsA/settings", { max_storage_per_member_gb: 20 }],
      ["/api/workspaces/wsA/settings", { require_2fa: 1 }],
    ]);
  });

  it("a switch turned on and off again is not a change", async () => {
    await mount();
    await press(btn("Security"));
    await flip(REQUIRE_2FA);
    await flip(REQUIRE_2FA);
    await press(btn("Save security"));
    expect(h.put).not.toHaveBeenCalled();
    // The rule is switched on elsewhere: nothing here is unsaved, so it shows.
    server.wsA.settings.require_2fa = 1;
    await refetch();
    expect(switches()[REQUIRE_2FA]).toBe(true);
  });

  it("with nothing changed nothing is sent, and what the server has is shown", async () => {
    await mount();
    await press(btn("Security"));
    server.wsA.settings.force_share_password = 1;
    await press(btn("Save security"));
    expect(h.put).not.toHaveBeenCalled();
    expect(h.toast.error).not.toHaveBeenCalled();
    expect(switches()[SHARE_PASSWORD]).toBe(true);
  });

  it("a role that may change one limit can save that one", async () => {
    for (const p of ["change_max_file_size", "change_total_storage_cap", "change_max_concurrent_uploads"]) h.denied.add(p);
    await mount();
    await press(btn("Hard limits"));
    await type(field(PER_MEMBER), "15");
    await press(btn("Save limits"));
    expect(h.put.mock.calls).toEqual([["/api/workspaces/wsA/settings", { max_storage_per_member_gb: 15 }]]);
  });

  it("a saved change is shown at once and is no longer unsaved", async () => {
    await mount();
    await press(btn("Security"));
    await flip(NO_SHARES);
    // The refetch after the save never answers: the accepted value must not fall back.
    h.get.mockImplementation(() => new Promise(() => {}));
    await press(btn("Save security"));
    expect(switches()[NO_SHARES]).toBe(true);
    h.put.mockClear();
    await press(btn("Save security"));
    expect(h.put).not.toHaveBeenCalled();
  });

  it("typing on while a save runs is kept", async () => {
    await mount();
    await type(field("Name"), "Alpha 1");
    const slow = deferred();
    h.put.mockImplementationOnce(() => slow.promise);
    await press(btn("Save changes"));
    await type(field("Name"), "Alpha 12");
    server.wsA.workspace.name = "Alpha 1";
    await act(async () => { slow.resolve({ ok: true }); });
    await flush();
    expect(field("Name").value).toBe("Alpha 12");
    await press(btn("Save changes"));
    expect(h.put.mock.calls.map((c) => c[1])).toEqual([{ name: "Alpha 1" }, { name: "Alpha 12" }]);
  });

  it("a change taken back while its save runs stays taken back", async () => {
    await mount();
    await press(btn("Security"));
    await flip(REQUIRE_2FA);
    const slow = deferred();
    h.put.mockImplementationOnce(() => slow.promise);
    await press(btn("Save security"));
    await flip(REQUIRE_2FA);
    server.wsA.settings.require_2fa = 1;
    await act(async () => { slow.resolve({ ok: true }); });
    await flush();
    expect(switches()[REQUIRE_2FA]).toBe(false);
    await press(btn("Save security"));
    expect(h.put.mock.calls.map((c) => c[1])).toEqual([{ require_2fa: 1 }, { require_2fa: 0 }]);
  });

  it("a change taken back while its save fails leaves nothing unsaved behind", async () => {
    await mount();
    await press(btn("Security"));
    await flip(REQUIRE_2FA);
    const slow = deferred();
    h.put.mockImplementationOnce(() => slow.promise);
    await press(btn("Save security"));
    await flip(REQUIRE_2FA);
    await act(async () => { slow.reject(new ApiError("Something went wrong", 500)); });
    await flush();
    // Another admin turns the rule on: a later save here must not take it back.
    server.wsA.settings.require_2fa = 1;
    await refetch();
    expect(switches()[REQUIRE_2FA]).toBe(true);
    await flip(NO_SHARES);
    await press(btn("Save security"));
    expect(h.put.mock.calls.at(-1)![1]).toEqual({ disable_share_links: 1 });
  });

  for (const [what, lost] of [
    ["the connection broke", () => new NetworkError("Can't reach the server")],
    ["the server failed after the write", () => new ApiError("Something went wrong", 500)],
  ] as const) {
    it(`a rule never looks on after the server turned it off and ${what}`, async () => {
      server.wsA.settings.require_2fa = 1;
      await mount();
      await press(btn("Security"));
      await flip(REQUIRE_2FA);
      h.put.mockImplementationOnce(async (_p: string, body: Record<string, unknown>) => {
        Object.assign(server.wsA.settings, body);
        throw lost();
      });
      await press(btn("Save security"));
      expect(h.toast.error).toHaveBeenCalledTimes(1);
      expect(switches()[REQUIRE_2FA]).toBe(false);
      // Turning it on again is a change, and it is sent.
      await flip(REQUIRE_2FA);
      await press(btn("Save security"));
      expect(h.put.mock.calls.map((c) => c[1])).toEqual([{ require_2fa: 0 }, { require_2fa: 1 }]);
      expect(server.wsA.settings.require_2fa).toBe(1);
    });
  }

  it("a refused save says why and keeps the input", async () => {
    h.put.mockRejectedValue(new ApiError("max file size gb cannot exceed your plan's 50 GB storage limit.", 400));
    await mount();
    await press(btn("Hard limits"));
    await type(field(FILE_SIZE), "500");
    await press(btn("Save limits"));
    expect(h.toast.success).not.toHaveBeenCalled();
    expect(String(h.toast.error.mock.calls[0][0])).toContain("cannot exceed your plan's 50 GB");
    expect(field(FILE_SIZE).value).toBe("500");
  });

  it("offline, a save fails at once instead of running later on its own", async () => {
    await mount();
    await press(btn("Security"));
    await flip(REQUIRE_2FA);
    act(() => onlineManager.setOnline(false));
    h.put.mockRejectedValue(new NetworkError("Could not reach dosya. Check your connection and try again."));
    await press(btn("Save security"));
    expect(h.put).toHaveBeenCalledTimes(1);
    expect(h.toast.error).toHaveBeenCalledTimes(1);
    expect(btn("Save security").disabled).toBe(false);
  });
});

describe("Workspace settings: newer server values", () => {
  it("appear while nothing is unsaved", async () => {
    await mount();
    await press(btn("Security"));
    server.wsA = row("wsA", "Alpha renamed", { max_file_size_gb: 9, require_2fa: 1, force_share_password: 1 });
    await refetch();
    expect(switches()).toEqual({ [REQUIRE_2FA]: true, [NO_SHARES]: false, [SHARE_PASSWORD]: true });
    await press(btn("Hard limits"));
    expect(field(FILE_SIZE).value).toBe("9");
    await press(btn("General"));
    expect(field("Name").value).toBe("Alpha renamed");
  });

  it("do not wipe unsaved input, and the untouched fields still follow", async () => {
    await mount();
    await type(field("Name"), "My new name");
    await press(btn("Hard limits"));
    await type(field(FILE_SIZE), "3");
    server.wsA = row("wsA", "Alpha renamed", { max_file_size_gb: 9, max_total_storage_gb: 80 });
    await refetch();
    expect(field(FILE_SIZE).value).toBe("3");
    expect(field(TOTAL).value).toBe("80");
    await press(btn("General"));
    expect(field("Name").value).toBe("My new name");
  });

  it("are asked for each time Settings opens, also shortly after the last visit", async () => {
    await mount();
    act(() => root!.unmount());
    box.remove();
    server.wsA.settings.require_2fa = 1;
    await mount();
    await press(btn("Security"));
    expect(switches()[REQUIRE_2FA]).toBe(true);
  });
});

describe("Workspace settings: no connection", () => {
  it("shows the error state, and the form by itself once the connection is back", async () => {
    const answer = h.get.getMockImplementation()!;
    h.get.mockRejectedValue(new NetworkError("Could not reach dosya. Check your connection and try again."));
    onlineManager.setOnline(false);
    await mount();
    expect(box.querySelector('[data-testid="settings-error"]')).toBeTruthy();
    h.get.mockImplementation(answer);
    act(() => onlineManager.setOnline(true));
    await flush();
    expect(box.querySelector('[data-testid="settings-error"]')).toBeNull();
    expect(field("Name").value).toBe("Alpha");
  });
});

describe("Workspace settings: limits and the name", () => {
  it("clearing a number field keeps every other unsaved choice", async () => {
    await mount();
    await press(btn("Security"));
    await flip(REQUIRE_2FA);
    await press(btn("Hard limits"));
    await type(field(TOTAL), "60");
    await type(field(FILE_SIZE), "");
    expect(field(FILE_SIZE).value).toBe("");
    expect(field(TOTAL).value).toBe("60");
    await press(btn("Security"));
    expect(switches()[REQUIRE_2FA]).toBe(true);
  });

  it("an emptied limit is saved as no limit", async () => {
    await mount();
    await press(btn("Hard limits"));
    await type(field(FILE_SIZE), "");
    await press(btn("Save limits"));
    expect(h.put.mock.calls).toEqual([["/api/workspaces/wsA/settings", { max_file_size_gb: null }]]);
    expect(field(FILE_SIZE).value).toBe("");
  });

  it("a workspace without limits shows empty fields that read Unlimited", async () => {
    server.wsA = row("wsA", "Alpha", { max_file_size_gb: null, max_total_storage_gb: null, max_storage_per_member_gb: null, max_concurrent_uploads: 20 });
    await mount();
    await press(btn("Hard limits"));
    for (const label of [FILE_SIZE, TOTAL, PER_MEMBER]) {
      expect(field(label).value).toBe("");
      expect(field(label).placeholder).toBe("Unlimited");
    }
    // This one always has a number: the server has no "unlimited" for it.
    expect(field(AT_ONCE).value).toBe("20");
    expect(field(AT_ONCE).placeholder).toBe("");
    // 0 is refused by the server, so the page must not advertise it as "no limit".
    expect(box.textContent).not.toMatch(/\b0\b/);
  });

  it("a stored limit of 0 opens, is shown as 0 and can be changed", async () => {
    server.wsA = row("wsA", "Alpha", { max_file_size_gb: 0, require_2fa: 1 });
    await mount();
    await press(btn("Security"));
    await flip(REQUIRE_2FA);
    expect(switches()[REQUIRE_2FA]).toBe(false);
    await press(btn("Hard limits"));
    expect(field(FILE_SIZE).value).toBe("0");
    await type(field(TOTAL), "60");
    await press(btn("Save limits"));
    expect(h.put.mock.calls).toEqual([["/api/workspaces/wsA/settings", { max_total_storage_gb: 60 }]]);
    await type(field(FILE_SIZE), "2");
    await press(btn("Save limits"));
    expect(h.put.mock.calls[1]).toEqual(["/api/workspaces/wsA/settings", { max_file_size_gb: 2 }]);
  });

  it("text that is no number is not saved as no limit", async () => {
    await mount();
    await press(btn("Hard limits"));
    const input = field(FILE_SIZE);
    // What Chromium reports for "5e": an empty value and badInput.
    Object.defineProperty(input, "validity", { configurable: true, value: { badInput: true } });
    const told = vi.fn(() => false);
    input.reportValidity = told;
    await type(input, "");
    await press(btn("Save limits"));
    expect(told).toHaveBeenCalled();
    expect(h.put).not.toHaveBeenCalled();
    expect(h.toast.success).not.toHaveBeenCalled();
  });

  it("the name can be emptied while typing a new one", async () => {
    await mount();
    await type(field("Name"), "");
    expect(field("Name").value).toBe("");
    await type(field("Name"), "N");
    expect(field("Name").value).toBe("N");
  });
});

describe("Workspace settings: a role that may not see every rule", () => {
  it("gets no 2FA switch instead of one that claims the rule is off", async () => {
    // The server leaves the field out for a role without access to the settings.
    delete server.wsA.settings.require_2fa;
    h.denied.add("manage_settings");
    await mount();
    await press(btn("Security"));
    expect(Object.keys(switches())).toEqual([NO_SHARES, SHARE_PASSWORD]);
    expect(btn("Save security").disabled).toBe(true);
  });
});

describe("Workspace settings: the workspace picture", () => {
  it("says so when removing it fails", async () => {
    server.wsA.workspace.icon_image_url = "icons/wsA.png";
    h.del.mockRejectedValue(new NetworkError("Could not reach dosya. Check your connection and try again."));
    await mount();
    await press(btn("Remove photo"));
    expect(h.del.mock.calls.map((c) => c[0])).toEqual(["/api/workspaces/wsA/icon"]);
    expect(h.toast.success).not.toHaveBeenCalled();
    expect(h.toast.error).toHaveBeenCalledTimes(1);
  });
});
