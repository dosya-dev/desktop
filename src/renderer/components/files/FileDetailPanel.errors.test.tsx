// The side panel's three reads (versions, share links, comments) used to fall
// back to "nothing here" on failure: a missing Versions section, a missing
// Share links section, "No comments yet". Each now shows the compact error
// state, and Try again reads it again.
import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { get, me } = vi.hoisted(() => ({ get: vi.fn(), me: { roleId: "role_member", roleName: "Member" } }));
vi.mock("@/lib/api-client", () => ({
  apiBase: () => "https://api.example.com",
  api: { get, post: vi.fn(), put: vi.fn(), delete: vi.fn() },
  apiRequest: vi.fn(),
  ApiError: class ApiError extends Error {},
  NetworkError: class NetworkError extends Error {},
}));
vi.mock("@/lib/use-permissions", () => ({ usePermissions: () => ({ can: () => true, userId: "u1", ...me }) }));
vi.mock("@/components/files/FilePreviewImage", () => ({ FilePreviewImage: () => null }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

const { FileDetailPanel } = await import("./FileDetailPanel");
import type { ViewerFile } from "./FileViewer";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); container?.remove(); root = null; container = null; });

const fail = { versions: false, share: false, comments: false };
/** Answer a file with one version and no links. */
let bare = false;
beforeEach(() => {
  fail.versions = fail.share = fail.comments = false;
  bare = false;
  get.mockReset();
  get.mockImplementation(async (path: string) => {
    if (path.includes("/versions")) {
      if (fail.versions) throw new Error("boom");
      if (bare) return { ok: true, current_version: 1, versions: [{ id: "v1", version_number: 1, size_bytes: 9, created_at: 0, uploader_name: "Sam" }] };
      return { ok: true, current_version: 2, versions: [
        { id: "v2", version_number: 2, size_bytes: 10, created_at: 1, uploader_name: "Sam" },
        { id: "v1", version_number: 1, size_bytes: 9, created_at: 0, uploader_name: "Sam" },
      ] };
    }
    if (path.includes("/share")) {
      if (fail.share) throw new Error("boom");
      if (bare) return { ok: true, links: [] };
      return { ok: true, links: [{ id: "l1", url: "https://dosya.dev/s/abc", is_revoked: 0, expires_at: null, download_count: 0, has_password: 0 }] };
    }
    if (path.startsWith("/api/comments")) {
      if (fail.comments) throw new Error("boom");
      return { ok: true, comments: [{ id: "c1", user_id: "u2", parent_id: null, body: "Looks good", is_edited: 0, created_at: 1, user_name: "Ana", user_email: "a@x", user_avatar: null }] };
    }
    return { ok: true };
  });
});

const file = { id: "f1", name: "report.pdf", lock_mode: "none", size_bytes: 10, created_at: 1, region: "eu", extension: "pdf", uploader_name: "Sam" } as unknown as ViewerFile;

async function flush() {
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

async function render(initialTab: "info" | "comments" = "info") {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { gcTime: 0 } } });
  const noop = () => {};
  await act(async () => {
    root!.render(
      <QueryClientProvider client={qc}>
        <FileDetailPanel file={file} workspaceId="ws1" initialTab={initialTab} onClose={noop} onCopy={noop} onDelete={noop} onShare={noop} onView={noop} onRefresh={noop} />
      </QueryClientProvider>,
    );
  });
  await flush();
}

const calls = (part: string) => get.mock.calls.filter(([p]) => String(p).includes(part)).length;
const click = async (el: Element | null | undefined) => {
  expect(el).toBeTruthy();
  await act(async () => { (el as HTMLElement).click(); });
  await flush();
};

describe("FileDetailPanel load failures", () => {
  it("versions: shows the error, and Try again loads the history", async () => {
    fail.versions = true;
    await render();
    const box = document.querySelector('[data-testid="versions-error"]');
    expect(box).not.toBeNull();
    fail.versions = false;
    const before = calls("/versions");
    await click(box!.querySelector("[data-error-retry]"));
    expect(calls("/versions")).toBe(before + 1);
    expect(document.querySelector('[data-testid="versions-error"]')).toBeNull();
    expect(document.body.textContent).toContain("v1");
  });

  it("share links: shows the error, and Try again loads the links", async () => {
    fail.share = true;
    await render();
    const box = document.querySelector('[data-testid="share-links-error"]');
    expect(box).not.toBeNull();
    fail.share = false;
    await click(box!.querySelector("[data-error-retry]"));
    expect(document.querySelector('[data-testid="share-links-error"]')).toBeNull();
    expect(document.body.textContent).toContain("https://dosya.dev/s/abc");
  });

  it("comments: shows the error, not 'No comments yet', and Try again refetches", async () => {
    fail.comments = true;
    await render("comments");
    const box = document.querySelector('[data-testid="comments-error"]');
    expect(box).not.toBeNull();
    expect(document.body.textContent).not.toContain("No comments yet");
    fail.comments = false;
    await click(box!.querySelector("[data-error-retry]"));
    expect(document.querySelector('[data-testid="comments-error"]')).toBeNull();
    expect(document.body.textContent).toContain("Looks good");
  });
});

describe("FileDetailPanel empty sections", () => {
  it("a file with one version and no links shows two inline cards, not missing sections", async () => {
    bare = true;
    await render();
    const versions = document.querySelector('[data-testid="versions-empty"]')!;
    expect(versions.textContent).toContain("No earlier versions yet");
    expect(versions.querySelector('[data-empty-state="inline"]')).not.toBeNull();
    expect(versions.querySelector("[data-empty-badge]")).toBeNull();
    expect(document.querySelector('[data-testid="share-links-empty"]')!.textContent).toContain("No share links yet");
  });

  it("a failed read is an inline error row with the red icon, never the empty one", async () => {
    fail.versions = true;
    fail.share = true;
    await render();
    expect(document.querySelector('[data-testid="versions-empty"]')).toBeNull();
    expect(document.querySelector('[data-testid="share-links-empty"]')).toBeNull();
    const box = document.querySelector('[data-testid="share-links-error"] [data-error-state="inline"]')!;
    expect(box.textContent).toContain("Couldn't load links");
    expect(box.querySelector("[data-empty-error-icon]")).not.toBeNull();
  });
});

describe("deleting somebody else's comment", () => {
  const offered = async (roleId: string, roleName: string) => {
    Object.assign(me, { roleId, roleName });
    await render("comments");
    return document.querySelector('[data-testid="comment-c1-delete"]') !== null;
  };

  // The rule of the server: the two built-in roles, whatever they are called.
  it("is offered to an administrator, also when the role has another name", async () => {
    expect(await offered("role_admin", "Administrator")).toBe(true);
  });

  it("is not offered to a role somebody made and named Admin", async () => {
    expect(await offered("role_x1", "Admin")).toBe(false);
  });
});
