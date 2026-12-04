import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const post = vi.fn();
const get = vi.fn();
const del = vi.fn();
vi.mock("@/lib/api-client", async (importOriginal) => ({
  ApiError: (await importOriginal<typeof import("../../lib/api-client")>()).ApiError,
  api: {
    post: (...a: unknown[]) => post(...a),
    get: (...a: unknown[]) => get(...a),
    delete: (...a: unknown[]) => del(...a),
  },
}));
const toast = { success: vi.fn(), error: vi.fn(), info: vi.fn() };
vi.mock("sonner", () => ({ toast }));

const { ReportDialog } = await import("./ReportDialog");
const { BlockConfirmDialog } = await import("./BlockConfirmDialog");
const { BlockedPeopleSection } = await import("../settings/BlockedPeopleSection");
const { inviteTokenFromLink } = await import("../../lib/safety-api");

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  post.mockReset(); get.mockReset(); del.mockReset();
  post.mockResolvedValue({ ok: true, reference: "R-1" });
  del.mockResolvedValue({ ok: true });
  Object.values(toast).forEach((f) => f.mockClear());
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
});

async function mount(node: React.ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => { root!.render(<QueryClientProvider client={qc}>{node}</QueryClientProvider>); });
  // Let a query's promise settle and re-render.
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
const q = <T extends Element>(sel: string) => document.body.querySelector<T>(sel);
const button = (label: string) => [...document.body.querySelectorAll("button")].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
const click = (el: Element | undefined | null) => act(async () => { (el as HTMLElement).click(); });

describe("ReportDialog", () => {
  it("is an accessible modal dialog with focus inside, and Escape closes it", async () => {
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();
    const onClose = vi.fn();
    await mount(<ReportDialog target={{ type: "file", id: "f1", name: "a.pdf" }} onClose={onClose} />);
    const dialog = q<HTMLElement>("[role=dialog]")!;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const title = document.getElementById(dialog.getAttribute("aria-labelledby")!);
    expect(title?.textContent).toBe("Report content");
    expect(dialog.contains(document.activeElement)).toBe(true);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(onClose).toHaveBeenCalledOnce();
    act(() => root!.unmount());
    root = null;
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("needs a reason, then posts the report and thanks the user", async () => {
    const onClose = vi.fn();
    await mount(
      <ReportDialog
        target={{ type: "comment", id: "c1", name: "rude words", workspaceId: "ws1", reportedUserId: "u2" }}
        onClose={onClose}
      />,
    );
    expect(q<HTMLButtonElement>("[data-testid=report-submit]")!.disabled).toBe(true);
    await click(q("[data-testid=report-reason-harassment]"));
    await click(q("[data-testid=report-submit]"));
    expect(post).toHaveBeenCalledExactlyOnceWith("/api/reports", {
      target_type: "comment", target_id: "c1", target_name: "rude words", reason: "harassment",
      workspace_id: "ws1", reported_user_id: "u2",
    });
    expect(toast.success).toHaveBeenCalledWith("Thanks for reporting. Our team will review it.");
    expect(onClose).toHaveBeenCalled();
  });
});

describe("BlockConfirmDialog", () => {
  it("asks 'Are you sure?' with a statement, then blocks and says Blocked", async () => {
    const onClose = vi.fn();
    const onBlocked = vi.fn();
    await mount(<BlockConfirmDialog name="Mallory" target={{ userId: "u9" }} onClose={onClose} onBlocked={onBlocked} />);
    const dialog = q<HTMLElement>("[data-testid=block-confirm]")!;
    expect(dialog.textContent).toContain("Are you sure?");
    expect(dialog.textContent).toContain("You are blocking Mallory. You won't see their comments, shares or invites, and they won't be told.");
    await click(button("Block"));
    expect(post).toHaveBeenCalledExactlyOnceWith("/api/me/blocks", { user_id: "u9" });
    expect(toast.success).toHaveBeenCalledWith("Blocked");
    expect(onBlocked).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("blocks an inviter by invite token", async () => {
    await mount(<BlockConfirmDialog name={null} target={{ inviteToken: "tok" }} onClose={() => {}} />);
    expect(q("[data-testid=block-confirm]")!.textContent).toContain("You are blocking this person.");
    await click(button("Block"));
    expect(post).toHaveBeenCalledExactlyOnceWith("/api/me/blocks", { invite_token: "tok" });
  });
});

describe("BlockedPeopleSection", () => {
  it("shows the empty state", async () => {
    get.mockResolvedValue({ ok: true, blocks: [] });
    await mount(<BlockedPeopleSection />);
    expect(q("[data-testid=blocked-empty]")!.textContent).toContain("You haven't blocked anyone.");
  });

  it("lists people and unblocks after confirming", async () => {
    get.mockResolvedValue({ ok: true, blocks: [{ id: "u9", name: "Mallory", email: "m@example.com", avatar_url: null, created_at: 1 }] });
    await mount(<BlockedPeopleSection />);
    expect(q("[data-testid=blocked-u9]")!.textContent).toContain("m@example.com");
    await click(q("[data-testid=unblock-u9]"));
    expect(q("[data-testid=unblock-confirm]")!.textContent).toContain("Are you sure?");
    const confirm = [...q("[data-testid=unblock-confirm]")!.querySelectorAll("button")].find((b) => b.textContent === "Unblock");
    await click(confirm);
    expect(del).toHaveBeenCalledExactlyOnceWith("/api/me/blocks/u9");
    expect(toast.success).toHaveBeenCalledWith("Unblocked");
  });
});

describe("inviteTokenFromLink", () => {
  it("reads the token from an invite link", () => {
    expect(inviteTokenFromLink("/invite/abc123")).toBe("abc123");
    expect(inviteTokenFromLink("/files/x")).toBeNull();
    expect(inviteTokenFromLink(null)).toBeNull();
  });
});
