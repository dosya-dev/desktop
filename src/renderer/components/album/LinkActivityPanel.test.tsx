import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AlbumLink, LinkComment } from "@/lib/album-api";

vi.mock("@/lib/workspace-context", () => ({ useWorkspace: () => ({ active: { id: "ws_1" } }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const apiMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api-client", async (orig) => {
  const actual = await orig<typeof import("@/lib/api-client")>();
  const verb = (method: string) => (path: string, body?: unknown) => apiMock(path, method, body);
  return { ...actual, api: { get: (path: string) => apiMock(path, "GET"), post: verb("POST"), put: verb("PUT"), patch: verb("PATCH"), delete: verb("DELETE") } };
});

const { LinkActivityPanel } = await import("./LinkActivityPanel");
beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

const link = (over: Partial<AlbumLink> = {}): AlbumLink => ({
  id: "sl_1", token: null, url: null, created_by: "u1", created_at: 1, live: true, revoked: false,
  expires_at: null, password_protected: false, max_downloads: null, lock_mode: "none", strip_metadata: true, title: "Summer", message: null,
  comments_on: true, reactions_on: true, show_places: false, notify_owner: true, counts: { views: 4, downloads: 0, comments: 3, hearts: 2 },
  can: { edit: true, revoke: true, moderate: true, see_token: false },
  ...over,
});
const READ_ONLY = { edit: false, revoke: false, moderate: false, see_token: false };
const visitor = (id: string, at: number, over: Partial<{ name: string; email: string | null; blocked: boolean; blocked_via: "link" | "account" | null; dosya_user: boolean; body: string }> = {}): LinkComment => ({
  id, file_id: null, body: over.body ?? `Comment ${id}`, created_at: at,
  author: {
    kind: "visitor", visitor_id: `v_${id}`, name: over.name ?? `Visitor ${id}`, email: over.email ?? null, blocked: over.blocked ?? false,
    blocked_via: over.blocked_via ?? (over.blocked ? "link" : null), dosya_user: over.dosya_user ?? false,
  },
});
const member = (id: string, at: number): LinkComment => ({ id, file_id: null, body: "Thanks!", created_at: at, author: { kind: "member", user_id: "u1", name: "Ada" } });

let comments: Record<string, LinkComment[]> = {};
let root: Root; let box: HTMLDivElement;
const onClose = vi.fn();
const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
async function mount(opts: { links?: AlbumLink[]; initialLinkId?: string } = {}) {
  box = document.createElement("div"); document.body.appendChild(box); root = createRoot(box);
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <LinkActivityPanel albumId="alb_1" links={opts.links ?? [link()]} initialLinkId={opts.initialLinkId} onClose={onClose} />
      </QueryClientProvider>,
    );
  });
  await flush();
}
const $ = (s: string) => document.querySelector(s) as HTMLElement | null;
const $$ = (s: string) => [...document.querySelectorAll(s)] as HTMLElement[];
const click = async (el: HTMLElement | null) => { await act(async () => { el!.click(); }); await flush(); };
const calls = (method: string) => apiMock.mock.calls.filter((c) => c[1] === method) as Array<[string, string, unknown]>;

beforeEach(() => {
  comments = {
    sl_1: [
      visitor("c1", 100, { email: "ann@example.com", dosya_user: true }),
      member("c2", 300),
      visitor("c3", 200, { blocked: true, body: "<b>bold</b>" }),
    ],
  };
  apiMock.mockImplementation(async (path: string, method: string) => {
    if (method === "GET") {
      const m = /links\/([^/]+)\/comments/.exec(path);
      // The server pages newest first.
      const all = [...(comments[m![1]] ?? [])].sort((a, b) => b.created_at - a.created_at);
      return { ok: true, comments: all, older_cursor: null, next_cursor: null };
    }
    return { ok: true };
  });
});
afterEach(() => { act(() => root.unmount()); box.remove(); document.body.innerHTML = ""; vi.clearAllMocks(); });

describe("LinkActivityPanel", () => {
  it("reads every comment on the link and lists them oldest first (chat order)", async () => {
    await mount();
    expect(calls("GET")[0][0]).toBe("/api/albums/alb_1/links/sl_1/comments?workspace_id=ws_1&file_id=any");
    expect($$("[data-comment]").map((e) => e.getAttribute("data-comment"))).toEqual(["c1", "c3", "c2"]);
  });

  it("opens on the link a notification named", async () => {
    await mount({ links: [link(), link({ id: "sl_2" })], initialLinkId: "sl_2" });
    expect(calls("GET")[0][0]).toBe("/api/albums/alb_1/links/sl_2/comments?workspace_id=ws_1&file_id=any");
  });

  it("marks the album's own replies, dosya users and blocked visitors", async () => {
    await mount();
    expect($("[data-comment=c2] [data-mark=owner]")?.textContent).toBe("Album owner");
    expect($("[data-comment=c1] [data-mark=dosya-user]")?.textContent).toBe("dosya user");
    expect($("[data-comment=c3] [data-mark=blocked]")?.textContent).toBe("Blocked");
    expect($("[data-comment=c1] [data-mark=blocked]")).toBeNull();
  });

  it("renders no reply box", async () => {
    await mount();
    expect($("textarea")).toBeNull();
    expect($("[data-link-activity] input[type=text]")).toBeNull();
    expect(document.body.textContent).not.toContain("Reply");
    expect(document.body.textContent).not.toContain("Write a reply");
  });

  it("renders comment text as text, never as HTML", async () => {
    await mount();
    const body = $("[data-comment=c3] [data-comment-body]")!;
    expect(body.textContent).toBe("<b>bold</b>");
    expect(body.querySelector("b")).toBeNull();
  });

  it("asks Are you sure? before deleting a comment, then deletes it", async () => {
    await mount();
    await click($("[data-comment=c1] [data-action=delete-comment]"));
    expect($("[data-delete-confirm]")?.textContent).toContain("Are you sure?");
    expect(calls("DELETE")).toHaveLength(0);
    await click($("[data-action=confirm-delete-comment]"));
    expect(calls("DELETE")[0][0]).toBe("/api/albums/alb_1/links/sl_1/comments/c1?workspace_id=ws_1");
    expect($("[data-delete-confirm]")).toBeNull();
  });

  it("blocks a visitor and unblocks a blocked one", async () => {
    await mount();
    expect($("[data-comment=c2] [data-action=block]")).toBeNull();
    await click($("[data-comment=c1] [data-action=block]"));
    expect(calls("POST")[0]).toEqual(["/api/albums/alb_1/links/sl_1/visitors/v_c1/block", "POST", { workspace_id: "ws_1" }]);
    await click($("[data-comment=c3] [data-action=unblock]"));
    expect(calls("DELETE")[0][0]).toBe("/api/albums/alb_1/links/sl_1/visitors/v_c3/block?workspace_id=ws_1");
  });

  it("shows visitor emails and moderation when the link's can.moderate is on", async () => {
    await mount();
    expect($("[data-comment=c1] [data-comment-email]")?.textContent).toBe("ann@example.com");
    expect(document.body.textContent).toContain("They aren't told.");
  });

  it("shows no delete or block without can.moderate (an editor without create_share_links, a revoked link)", async () => {
    comments.sl_1[0] = visitor("c1", 100, { email: null, dosya_user: true });
    await mount({ links: [link({ can: READ_ONLY })] });
    expect($("[data-comment-email]")).toBeNull();
    expect($("[data-action=delete-comment]")).toBeNull();
    expect($("[data-action=block]")).toBeNull();
    expect($("[data-action=unblock]")).toBeNull();
    expect($$("[data-comment]")).toHaveLength(3);
  });

  it("hides delete and block on a revoked link (the server sends can.moderate false)", async () => {
    await mount({ links: [link({ revoked: true, live: false, can: { ...READ_ONLY, see_token: true } })] });
    expect($("[data-action=delete-comment]")).toBeNull();
    expect($("[data-action=block]")).toBeNull();
    expect($$("[data-comment]")).toHaveLength(3);
  });

  it("hides Unblock for a visitor blocked only through the owner's account block", async () => {
    comments.sl_1.push(visitor("c4", 150, { blocked: true, blocked_via: "account" }));
    await mount();
    expect($("[data-comment=c4] [data-mark=blocked]")).not.toBeNull();
    expect($("[data-comment=c4] [data-action=unblock]")).toBeNull();
    expect($("[data-comment=c3] [data-action=unblock]")).not.toBeNull();
  });

  it("shows a comment's time from its unix-seconds created_at (2h ago)", async () => {
    const now = Math.floor(Date.now() / 1000);
    comments = { sl_1: [visitor("c1", now - 2 * 3600 - 30)] };
    await mount();
    expect($("[data-comment=c1]")?.textContent).toContain("2h ago");
  });

  it("pages older comments with the before cursor, keeping oldest first", async () => {
    apiMock.mockImplementation(async (path: string, method: string) => {
      if (method !== "GET") return { ok: true };
      if (path.includes("before=")) return { ok: true, comments: [visitor("c0", 50)], older_cursor: null };
      return { ok: true, comments: [visitor("c2", 300), visitor("c1", 100)], older_cursor: "100:c1" };
    });
    await mount();
    expect($$("[data-comment]").map((e) => e.getAttribute("data-comment"))).toEqual(["c1", "c2"]);
    await click($("[data-action=load-older]"));
    expect(calls("GET")[1][0]).toBe("/api/albums/alb_1/links/sl_1/comments?workspace_id=ws_1&file_id=any&before=100%3Ac1");
    expect($$("[data-comment]").map((e) => e.getAttribute("data-comment"))).toEqual(["c0", "c1", "c2"]);
    expect($("[data-action=load-older]")).toBeNull();
  });

  it("switches to another link a notification names while open", async () => {
    comments.sl_2 = [visitor("c9", 50)];
    const links = [link(), link({ id: "sl_2", title: "Other" })];
    await mount({ links });
    await act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <LinkActivityPanel albumId="alb_1" links={links} initialLinkId="sl_2" onClose={onClose} />
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(($("[data-link-select]") as HTMLSelectElement).value).toBe("sl_2");
    expect($$("[data-comment]").map((e) => e.getAttribute("data-comment"))).toEqual(["c9"]);
  });

  it("says when nobody has commented", async () => {
    comments = { sl_1: [] };
    await mount();
    expect($("[data-no-comments]")?.textContent).toContain("No comments yet");
  });

  it("switches between links, revoked ones included", async () => {
    comments.sl_old = [visitor("c9", 50)];
    await mount({ links: [link(), link({ id: "sl_old", title: "Old", live: false, revoked: true })] });
    const select = $("[data-link-select]") as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["Summer · Live", "Old · Revoked"]);
    await act(async () => {
      select.value = "sl_old";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect($$("[data-comment]").map((e) => e.getAttribute("data-comment"))).toEqual(["c9"]);
  });
});
