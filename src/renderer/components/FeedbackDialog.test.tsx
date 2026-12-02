import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const post = vi.fn();
vi.mock("../lib/api-client", async (importOriginal) => ({
  ApiError: (await importOriginal<typeof import("../lib/api-client")>()).ApiError,
  api: { post: (...a: unknown[]) => post(...a), get: vi.fn() },
}));
const toast = { success: vi.fn(), error: vi.fn(), info: vi.fn() };
vi.mock("sonner", () => ({ toast }));

const authState: { user: { features?: { feedback?: boolean } } | null } = { user: { features: { feedback: true } } };
vi.mock("../lib/auth-context", () => ({ useAuth: () => ({ user: authState.user, isAuthenticated: !!authState.user }) }));

const electronAPI = {
  getDiagnosticsInfo: vi.fn(async () => ({ version: "3.1.11", distribution: "direct", arch: "arm64", platform: "macOS", locale: "en-GB" })),
};

const { FeedbackDialog } = await import("./FeedbackDialog");
const { ApiError } = await import("../lib/api-client");
const { openFeedback, useFeedback } = await import("../lib/feedback");

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  (window as unknown as { electronAPI: unknown }).electronAPI = electronAPI;
  post.mockReset();
  post.mockResolvedValue({ ok: true });
  Object.values(toast).forEach((f) => f.mockClear());
  authState.user = { features: { feedback: true } };
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
  act(() => useFeedback.getState().closeFeedback());
});

async function mount() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<FeedbackDialog />); });
}
async function open() {
  await act(async () => { openFeedback(); });
}
const q = <T extends Element>(sel: string) => document.body.querySelector<T>(sel);
const button = (label: string) => [...document.body.querySelectorAll("button")].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
async function type(text: string) {
  const ta = q<HTMLTextAreaElement>("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ta, text);
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const click = (el: Element | undefined | null) => act(async () => { (el as HTMLElement).click(); });

describe("FeedbackDialog (desktop)", () => {
  it("renders nothing until opened", async () => {
    await mount();
    expect(q("[role=dialog]")).toBeNull();
  });

  it("dialog sends platform desktop with the app version and the topic", async () => {
    await mount();
    await open();
    await click(button("Idea"));
    await type("  Add dark mode to the viewer  ");
    await click(button("Send"));
    expect(post).toHaveBeenCalledExactlyOnceWith("/api/feedback", {
      topic: "idea", body: "Add dark mode to the viewer", locale: "en", platform: "desktop", app_version: "3.1.11",
    });
    expect(toast.success).toHaveBeenCalledWith("Thanks, we got it.");
    expect(q("[role=dialog]")).toBeNull();
  });

  it("Send stays disabled for an empty message and the privacy hint is visible", async () => {
    await mount();
    await open();
    expect(button("Send")!.disabled).toBe(true);
    expect(document.body.textContent).toContain("Please don't include personal details like passwords or card numbers.");
  });

  it("a 429 keeps the text and says why inline", async () => {
    post.mockRejectedValue(new ApiError("slow down", 429));
    await mount();
    await open();
    await type("hello");
    await click(button("Send"));
    expect(q("[role=alert]")!.textContent).toContain("a lot of feedback");
    expect(q<HTMLTextAreaElement>("textarea")!.value).toBe("hello");
  });

  it("a 503 says feedback is paused", async () => {
    post.mockRejectedValue(new ApiError("off", 503));
    await mount();
    await open();
    await type("hello");
    await click(button("Send"));
    expect(q("[role=alert]")!.textContent).toContain("paused");
  });

  it("features.feedback === false shows a paused toast instead of the dialog", async () => {
    authState.user = { features: { feedback: false } };
    await mount();
    await open();
    expect(q("[role=dialog]")).toBeNull();
    expect(toast.info).toHaveBeenCalledWith("Feedback is paused right now. Please try again later.");
    expect(useFeedback.getState().open).toBe(false);
  });
});
