// The form for a new upload page: what was typed is used or refused, never
// left out. A page without it takes files from more people, or for longer, or
// reaches fewer, than the one that was asked for.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const post = vi.fn();
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  api: {
    get: async () => ({ ok: true, requests: [] }),
    post: (path: string, body: unknown) => post(path, body),
    put: vi.fn(), patch: vi.fn(), delete: vi.fn(),
  },
}));
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ active: { id: "ws1", name: "Team" }, workspaces: [], setActive: () => {}, isLoading: false, isError: false, refetch: () => {} }),
}));
const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast: toastMock }));

const { FileRequestsPage } = await import("./FileRequestsPage");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
let root: Root | null = null; let container: HTMLDivElement | null = null;

beforeEach(() => { vi.clearAllMocks(); post.mockResolvedValue({ ok: true }); });
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove(); root = null; container = null;
});

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const at = <E extends HTMLElement = HTMLInputElement>(id: string) => {
  const el = document.querySelector<E>(`[data-testid="${id}"]`);
  expect(el, id).toBeTruthy();
  return el!;
};
const type = (id: string, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(at(id), value);
  at(id).dispatchEvent(new Event("input", { bubbles: true }));
});
/** Text in a number field: its value reads "", and only `validity` tells. */
const typeText = async (id: string) => {
  await type(id, "");
  Object.defineProperty(at(id), "validity", { configurable: true, value: { badInput: true, valid: false } });
  return vi.spyOn(at(id), "reportValidity").mockReturnValue(false);
};
const submit = async () => { await act(async () => { at("create-submit").click(); }); await flush(); };
const sent = () => {
  expect(post).toHaveBeenCalledOnce();
  expect(post.mock.calls[0][0]).toBe("/api/file-requests/create");
  return post.mock.calls[0][1] as Record<string, unknown>;
};

async function openForm() {
  container = document.createElement("div"); document.body.appendChild(container);
  root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { gcTime: 0 } } });
  await act(async () => {
    root!.render(<QueryClientProvider client={qc}><MemoryRouter><FileRequestsPage /></MemoryRouter></QueryClientProvider>);
  });
  await flush();
  await act(async () => { at("request-new").click(); });
  await type("create-title", "Invoices");
}

describe("FileRequestsPage new request", () => {
  // The server leaves an address it cannot use out and says nothing.
  it.each(["ada@example", "ada", "ada@example.c", "ada@example.com, grace@example"])("invites nobody while the address reads %s, and says so at the field", async (typed) => {
    await openForm();
    await type("create-email", typed);
    at("create-submit").focus();
    await submit();
    expect(post).not.toHaveBeenCalled();
    expect(toastMock.success).not.toHaveBeenCalled();
    expect(at("create-email").value).toBe(typed);
    expect(at("create-email").getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(at("create-email").getAttribute("aria-describedby")!)?.textContent).toBe("Enter a valid email address");
    expect(document.activeElement).toBe(at("create-email"));

    await type("create-email", " Ada@Example.com ");
    expect(at("create-email").getAttribute("aria-invalid")).toBeNull();
    await submit();
    expect(sent().emails).toEqual(["ada@example.com"]);
    expect(toastMock.success).toHaveBeenCalledWith("File request sent");
  });

  it("invites everyone who was typed, once each", async () => {
    await openForm();
    await type("create-email", "ada@example.com, Grace@example.com; ada@example.com");
    await submit();
    expect(sent().emails).toEqual(["ada@example.com", "grace@example.com"]);
  });

  it("names the person whose invitation did not go out", async () => {
    post.mockResolvedValue({ ok: true, not_mailed: ["grace@example.com"] });
    await openForm();
    await type("create-email", "ada@example.com, grace@example.com");
    await submit();
    expect(toastMock.success).not.toHaveBeenCalled();
    expect(toastMock.error).toHaveBeenCalledWith("Sent to 1 of 2. Could not reach: grace@example.com.");
  });

  it("invites contacts that were copied with their names", async () => {
    await openForm();
    await type("create-email", 'Ada Lovelace <ada@example.com>, "Ray, Bob" <bob@example.com>; mailto:joan@example.com');
    await submit();
    expect(sent().emails).toEqual(["ada@example.com", "bob@example.com", "joan@example.com"]);
  });

  it("makes a page nobody is invited to when the address is empty", async () => {
    await openForm();
    await submit();
    expect(sent().emails).toBeUndefined();
    expect(toastMock.success).toHaveBeenCalledWith("File request created");
  });

  // Read as "", it made a page that never expires, or takes any number of files.
  it.each(["create-expiry", "create-max-files"])("makes no page when %s holds something that is not a number", async (id) => {
    await openForm();
    const shown = await typeText(id);
    await submit();
    expect(post).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(at(id));
    expect(shown).toHaveBeenCalled();
  });

  it.each([["create-expiry", "0"], ["create-expiry", "-3"], ["create-max-files", "0"], ["create-max-files", "1.5"]])("makes no page with %s at %s", async (id, typed) => {
    await openForm();
    await type(id, typed);
    await submit();
    expect(post).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(at(id));
  });

  it.each([["365", 365], ["1.5", 1.5], ["", null]])("still takes %s days", async (typed, days) => {
    await openForm();
    await type("create-expiry", typed);
    await type("create-max-files", "12");
    await submit();
    expect(sent()).toMatchObject({ expires_in_days: days, max_files: 12 });
  });
});
