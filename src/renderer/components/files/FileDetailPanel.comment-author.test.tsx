// Who wrote a comment, as the Comments tab shows it. An account can have an
// empty name, and the server sends no address to a reader whose role may not
// see the team, so the author line has to hold with neither.
import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api-client", () => ({
  apiBase: () => "https://api.example.com",
  api: { get, post: vi.fn(), put: vi.fn(), delete: vi.fn() },
  apiRequest: vi.fn(),
  ApiError: class ApiError extends Error {},
  NetworkError: class NetworkError extends Error {},
}));
vi.mock("@/lib/use-permissions", () => ({ usePermissions: () => ({ can: () => true, userId: "u1", roleName: "Reviewer" }) }));
vi.mock("@/components/files/FilePreviewImage", () => ({ FilePreviewImage: () => null }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

const { FileDetailPanel } = await import("./FileDetailPanel");
import type { ViewerFile } from "./FileViewer";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
beforeEach(() => { get.mockReset(); });
afterEach(() => { if (root) act(() => root!.unmount()); container?.remove(); root = null; container = null; });

const file = { id: "f1", name: "report.pdf", lock_mode: "none", size_bytes: 10, created_at: 1, region: "eu", extension: "pdf", uploader_name: "Sam" } as unknown as ViewerFile;

async function flush() {
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

/** The Comments tab over one comment by somebody else. */
async function render(author: { user_name: string; user_email: string | null }) {
  get.mockImplementation(async (path: string) => (path.startsWith("/api/comments")
    ? { ok: true, comments: [{ id: "c1", user_id: "u2", parent_id: null, body: "Looks good", is_edited: 0, created_at: 1, user_avatar: null, ...author }] }
    : { ok: true }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { gcTime: 0 } } });
  const noop = () => {};
  await act(async () => {
    root!.render(
      <QueryClientProvider client={qc}>
        <FileDetailPanel file={file} workspaceId="ws1" initialTab="comments" onClose={noop} onCopy={noop} onDelete={noop} onShare={noop} onView={noop} onRefresh={noop} />
      </QueryClientProvider>,
    );
  });
  await flush();
  return document.querySelector<HTMLElement>('[data-testid="comment-c1"]')!;
}

const nameLine = (row: HTMLElement) => row.querySelector("span.font-medium")!.textContent;
const avatar = (row: HTMLElement) => row.querySelector(".rounded-full")!.textContent;
const blockButton = (row: HTMLElement) => row.querySelector<HTMLButtonElement>('[data-testid="comment-c1-block"]')!;

describe("the author of a comment", () => {
  it("is their name, whether or not the server sent an address", async () => {
    for (const user_email of ["ana@example.test", null]) {
      const row = await render({ user_name: "Ana", user_email });
      expect([avatar(row), nameLine(row), blockButton(row).title]).toEqual(["A", "Ana", "Block Ana"]);
      act(() => root!.unmount()); container!.remove(); root = null;
    }
  });

  it.each([
    ["their address, for a reader who may see it", "ana@example.test", "A", "ana@example.test", "Block ana@example.test"],
    ['"Unknown", for a reader who may not', null, "?", "Unknown", "Block this person"],
  ])("is, when the name is empty, %s", async (_what, user_email, letter, name, label) => {
    const row = await render({ user_name: "", user_email });

    expect(avatar(row)).toBe(letter);
    expect(nameLine(row)).toBe(name);
    expect(blockButton(row).title).toBe(label);
    expect(blockButton(row).getAttribute("aria-label")).toBe(label);
    await act(async () => { blockButton(row).click(); });
    await flush();
    expect(document.body.textContent).toContain(user_email ? `You are blocking ${user_email}.` : "You are blocking this person.");
    expect(document.body.textContent).not.toMatch(/null|undefined/);
  });
});
