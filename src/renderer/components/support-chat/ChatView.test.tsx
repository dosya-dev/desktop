import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("../../lib/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/api-client")>()),
  apiBase: () => "https://api.example",
}));
const fetchConversations = vi.hoisted(() => vi.fn(async (): Promise<unknown[]> => []));
vi.mock("../../lib/support-chat/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/support-chat/api")>()),
  fetchConversations: () => fetchConversations(),
}));
vi.mock("../../lib/support-chat/sounds", () => ({
  playSend: vi.fn(), playReceive: vi.fn(), isMuted: vi.fn(() => false), setMuted: vi.fn(),
}));

const { ChatView } = await import("./ChatView");
const { __setClientFactory, useSupportChat } = await import("../../lib/support-chat/store");

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const onBack = vi.fn();

beforeEach(() => {
  __setClientFactory(() => ({ connect() {}, close() {}, send() {}, sendMessage: () => "m", discard() {} }) as never);
  useSupportChat.getState().__reset();
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null;
  __setClientFactory(null);
});

async function mount() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<ChatView onBack={onBack} />); });
}
const text = () => document.body.textContent ?? "";
const byText = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label)!;
async function click(el: Element | null | undefined) {
  await act(async () => { (el as HTMLElement).click(); });
}
const endedConv = (over: Record<string, unknown> = {}) => ({
  id: "c1", status: "ended" as const, persona: null, ended_by: "user" as const,
  ended_at: Math.floor(Date.now() / 1000), rating: null, started_at: 1, ...over,
}) as never;
const userMsg = () => ({
  id: "m0", chat_id: "c1", author_type: "user" as const, author_id: "u", author_name: null, kind: "text" as const, persona_id: null,
  body: "need help", meta: null, attachments: [], created_at: Math.floor(Date.now() / 1000), persona: null,
});

describe("ChatView", () => {
  it("a failed conversation list shows the error with Try again, not \"No conversations yet\"", async () => {
    fetchConversations.mockReset();
    fetchConversations.mockRejectedValueOnce(new Error("network down")).mockResolvedValue([]);
    await mount();
    await click(document.querySelector("[aria-label='Conversations']"));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(document.querySelector('[data-testid="support-history-error"]')).not.toBeNull();
    expect(text()).not.toContain("No conversations yet");
    await click(document.querySelector('[data-testid="support-history-error"] [data-error-retry]'));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(fetchConversations).toHaveBeenCalledTimes(2);
    expect(document.querySelector('[data-testid="support-history-error"]')).toBeNull();
    expect(text()).toContain("No conversations yet");
  });

  it("counts as on screen while mounted and shows the composer for an open conversation", async () => {
    await mount();
    expect(useSupportChat.getState().chatOpen).toBe(true);
    expect(text()).toContain("dosya support");
    expect(document.querySelector("textarea")).not.toBeNull();
    act(() => root!.unmount());
    root = null;
    expect(useSupportChat.getState().chatOpen).toBe(false);
  });

  it("shows the rating ask and a new-conversation button when the conversation ended on screen", async () => {
    useSupportChat.setState({ conversation: endedConv(), justEnded: true, messages: [userMsg()] });
    await mount();
    expect(text()).toContain("How was your chat?");
    expect(text()).toContain("Start a new conversation");
    expect(text()).toContain("Conversation ended");
    expect(document.querySelector("textarea")).toBeNull();
    expect(document.querySelector("textarea[placeholder='Write a message…']")).toBeNull();
  });

  it("picking stars opens solved and the note, and Send rates", async () => {
    const rate = vi.fn(async () => {});
    useSupportChat.setState({ conversation: endedConv(), justEnded: true, messages: [userMsg()], rate });
    await mount();
    await click(document.querySelector("[aria-label='4 of 5 stars']"));
    await click(byText("Yes"));
    await click(byText("Send"));
    expect(rate).toHaveBeenCalledWith(4, true, "");
  });

  it("Skip hides the rating ask and keeps Start", async () => {
    useSupportChat.setState({ conversation: endedConv(), justEnded: true, messages: [userMsg()] });
    await mount();
    await click(byText("Skip"));
    expect(useSupportChat.getState().ratingSkipped).toBe(true);
    expect(document.querySelector("[aria-label$='of 5 stars']")).toBeNull();
    expect(text()).toContain("Start a new conversation");
  });

  it("reopening after an ended conversation shows a new chat with the composer, not the rating", async () => {
    useSupportChat.setState({ conversation: endedConv({ ended_by: "staff" }), messages: [userMsg()] });
    await mount();
    expect(text()).toContain("How can we help?");
    expect(text()).toContain("Ask anything about your files, plan or apps.");
    expect(document.querySelector("[aria-label$='of 5 stars']")).toBeNull();
    expect(text()).not.toContain("Conversation ended");
    expect(document.querySelector("textarea[placeholder='Write a message…']")).not.toBeNull();
    // Nothing left to end on the new-chat screen.
    expect(document.querySelector("[aria-haspopup='menu']")).toBeNull();
  });

  it("a first visit with nothing said shows the new-chat screen", async () => {
    useSupportChat.setState({ conversation: endedConv({ status: "waiting", ended_by: null, ended_at: null }), messages: [] });
    await mount();
    expect(text()).toContain("How can we help?");
  });

  it("an open conversation with messages shows the thread, not the new-chat screen", async () => {
    useSupportChat.setState({ conversation: endedConv({ status: "answered", ended_by: null, ended_at: null }), messages: [userMsg()] });
    await mount();
    expect(text()).not.toContain("How can we help?");
    expect(text()).toContain("need help");
  });

  it("explains the daily conversation cap on the new-chat screen", async () => {
    useSupportChat.setState({ conversation: endedConv(), lastError: "too_many_conversations" });
    await mount();
    expect(text()).toContain("How can we help?");
    expect(text()).toContain("You've started a lot of conversations today. Try again tomorrow.");
  });

  it("support replies and the header carry the dosya logo when no persona photo is set", async () => {
    useSupportChat.setState({
      messages: [{
        id: "m1", chat_id: "c1", author_type: "staff", author_id: "s", author_name: "Carl", kind: "text", persona_id: null,
        body: "Hi there", meta: null, attachments: [], created_at: Math.floor(Date.now() / 1000), persona: null,
      }],
    });
    await mount();
    // One in the header, one beside the reply.
    expect(document.querySelectorAll("[data-testid='support-logo-avatar']").length).toBe(2);
  });

  it("a persona with a photo shows the photo, not the logo", async () => {
    useSupportChat.setState({ persona: { id: "p1", name: "Carl", title: null, avatar_url: "/api/support/personas/p1/avatar", active: true } });
    await mount();
    expect(document.querySelector("header img")?.getAttribute("src")).toBe("https://api.example/api/support/personas/p1/avatar");
    expect(document.querySelector("header [data-testid='support-logo-avatar']")).toBeNull();
  });

  it("always reads as available, even when no staff are connected", async () => {
    useSupportChat.setState({ staffOnline: false, personaOnline: false });
    await mount();
    expect(text()).toContain("Online");
    expect(text()).not.toMatch(/away/i);
  });

  it("Back returns to Help & contact", async () => {
    await mount();
    const back = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Help"))!;
    await act(async () => back.click());
    expect(onBack).toHaveBeenCalled();
  });
});
