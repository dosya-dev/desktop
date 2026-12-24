import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, StrictMode, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";

const h = vi.hoisted(() => ({ toastError: vi.fn(), upload: vi.fn(), summary: vi.fn() }));

vi.mock("sonner", () => ({ toast: { error: h.toastError, success: vi.fn() } }));
vi.mock("../../lib/support-chat/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/support-chat/api")>()),
  uploadChatImages: h.upload,
  fetchChatSummary: h.summary,
  fetchConversationMessages: vi.fn(async () => []),
}));
vi.mock("../../lib/support-chat/sounds", () => ({
  playSend: vi.fn(), playReceive: vi.fn(), isMuted: vi.fn(() => false), setMuted: vi.fn(),
}));

import { ApiError, NetworkError } from "../../lib/api-client";
import { SESSION_RESET_EVENT } from "../../lib/session-reset";
import { __setClientFactory, useSupportChat } from "../../lib/support-chat/store";
import type { ClientEvent } from "../../lib/support-chat/client";
import type { Conversation, LiveMessage } from "../../lib/support-chat/types";
import { ChatView } from "./ChatView";
import { Composer } from "./Composer";

// The box of the live chat with the real store behind it: what is in it after a message failed.

const COULD_NOT_SEND = "Could not send.";
const NO_CONNECTION = "Can't reach the server. Check your connection and try again.";
const TOO_LARGE = "File too large";
const NOT_SUPPORTED = "File type not supported";
const TOO_MANY = "Too many files in one go";
const MAX_BYTES = 5 * 1024 * 1024;

const sent: { body: string; ids?: string[] }[] = [];
let emit: (e: ClientEvent) => void;
let root: Root | null = null;
let host: HTMLDivElement;

const picture = (name: string, type = "image/png", bytes = 3) => new File([new Uint8Array(bytes)], name, { type });
const box = () => host.querySelector("textarea")!;
const attached = () => [...host.querySelectorAll("li > span")].map((el) => el.textContent);
const button = (label: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)!;
/** Each message as [title, description]. */
const said = () => h.toastError.mock.calls.map(([title, opts]) => [title, opts?.description].filter(Boolean));

async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), value);
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function pick(...files: File[]) {
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { value: files, configurable: true });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
}
async function paste(...files: File[]) {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { files } });
  await act(async () => { box().dispatchEvent(event); });
  return event;
}
async function send() {
  await act(async () => { button("Send").click(); });
}
async function render(el: ReactElement) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(el); });
}
function hide() {
  act(() => root?.unmount());
  root = null;
  host.remove();
}

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  sent.length = 0;
  h.toastError.mockReset();
  h.upload.mockReset();
  h.summary.mockReset();
  __setClientFactory((onEvent) => {
    emit = onEvent;
    return {
      connect: () => {}, close: () => {}, send: () => {}, discard: () => {},
      sendMessage: (body: string, ids?: string[], id = "") => { sent.push(ids ? { body, ids } : { body }); return id; },
    };
  });
  useSupportChat.getState().__reset();
  useSupportChat.getState().showChat(true);
  emit({ type: "state", state: "online" });
});
afterEach(() => { hide(); __setClientFactory(null); });

describe("a message that could not be sent", () => {
  it.each([
    ["too large", new ApiError("Each image must be under 5 MB", 413), [TOO_LARGE]],
    ["not an image", new ApiError("Only PNG, JPEG, WebP, and GIF images are allowed", 400), [NOT_SUPPORTED]],
    ["no connection", new NetworkError("offline"), [COULD_NOT_SEND, NO_CONNECTION]],
    ["a server error", new ApiError("boom", 500), [COULD_NOT_SEND]],
  ])("comes back with its images and says why: %s", async (_name, error, reason) => {
    h.upload.mockRejectedValue(error);
    await render(<Composer />);
    await type("look at this");
    await pick(picture("a.png"), picture("b.png"));
    await send();
    expect(box().value).toBe("look at this");
    expect(attached()).toEqual(["a.png", "b.png"]);
    expect(said()).toEqual([reason]);

    // Nothing has to be picked again: the same message goes out on the next try.
    h.upload.mockResolvedValue([{ id: "att1" }, { id: "att2" }]);
    await send();
    expect(h.upload.mock.calls[1][0].map((f: File) => f.name)).toEqual(["a.png", "b.png"]);
    expect(sent).toEqual([{ body: "look at this", ids: ["att1", "att2"] }]);
    expect(box().value).toBe("");
    expect(attached()).toEqual([]);
  });

  it("keeps what was typed and attached meanwhile, behind the message that came back", async () => {
    let fail!: (e: unknown) => void;
    h.upload.mockReturnValue(new Promise((_, x) => { fail = x; }));
    await render(<Composer />);
    await type("first");
    await pick(picture("a.png"));
    await send();
    await type("second");
    await pick(picture("b.png"));
    await act(async () => { fail(new NetworkError("offline")); });
    expect(box().value).toBe("first\nsecond");
    expect(attached()).toEqual(["a.png", "b.png"]);
  });

  it("waits for the box when the chat was left meanwhile, and is put back once", async () => {
    let fail!: (e: unknown) => void;
    h.upload.mockReturnValue(new Promise((_, x) => { fail = x; }));
    await render(<Composer />);
    await type("look");
    await pick(picture("a.png"));
    await send();
    hide();
    await act(async () => { fail(new NetworkError("offline")); });
    expect(h.toastError).not.toHaveBeenCalled();
    await render(<StrictMode><Composer /></StrictMode>);
    expect(box().value).toBe("look");
    expect(attached()).toEqual(["a.png"]);
    expect(said()).toEqual([[COULD_NOT_SEND, NO_CONNECTION]]);
  });

  it("is in the box of the next conversation when support ended this one while it was on its way", async () => {
    const talk: Conversation = { id: "c1", status: "answered", persona: null, ended_by: null, ended_at: null, rating: null, started_at: 1 };
    const ended: Conversation = { ...talk, status: "ended", ended_by: "staff", ended_at: Math.floor(Date.now() / 1000) };
    h.summary.mockResolvedValue({ available: true, chat: null, conversation: ended, persona_online: false, staff_online: true, unread: 0 });
    h.upload.mockResolvedValue([{ id: "att1" }]);
    await render(<ChatView onBack={() => {}} />);
    await act(async () => { emit({ type: "frame", frame: { v: 1, type: "conversation", conversation: talk } }); });
    await type("one more thing");
    await pick(picture("a.png"));
    await send();
    await act(async () => { emit({ type: "frame", frame: { v: 1, type: "error", code: "conversation_ended", message: "ended" } }); });
    expect(host.querySelector("textarea")).toBeNull();
    await act(async () => { button("Start a new conversation").click(); });
    expect(box().value).toBe("one more thing");
    expect(attached()).toEqual(["a.png"]);
    expect(said()).toEqual([[COULD_NOT_SEND]]);
  });

  it("sends ten images at most: what is over after some came back waits in the box for the next message", async () => {
    let fail!: (e: unknown) => void;
    h.upload.mockReturnValueOnce(new Promise((_, x) => { fail = x; }));
    await render(<Composer />);
    await pick(...Array.from({ length: 8 }, (_, i) => picture(`a${i}.png`)));
    await send();
    await pick(picture("b1.png"), picture("b2.png"), picture("b3.png"));
    await act(async () => { fail(new NetworkError("offline")); });
    expect(attached()).toHaveLength(11);
    h.toastError.mockClear();
    h.upload.mockResolvedValue([]);
    await send();
    expect(h.upload.mock.calls[1][0].map((f: File) => f.name)).toEqual(["a0.png", "a1.png", "a2.png", "a3.png", "a4.png", "a5.png", "a6.png", "a7.png", "b1.png", "b2.png"]);
    expect(attached()).toEqual(["b3.png"]);
    await send();
    expect(h.upload.mock.calls[2][0].map((f: File) => f.name)).toEqual(["b3.png"]);
    expect(attached()).toEqual([]);
    expect(h.toastError).not.toHaveBeenCalled();
  });
});

describe("what is typed and attached but not sent", () => {
  const talk: Conversation = { id: "c1", status: "answered", persona: null, ended_by: null, ended_at: null, rating: null, started_at: 1 };
  const reply: LiveMessage = { id: "m1", chat_id: "c1", author_type: "staff", author_id: "s", author_name: "Sam", kind: "text", persona_id: null, body: "hello", meta: null, attachments: [], created_at: 10, persona: null };
  const chat = () => useSupportChat.getState();
  const show = () => render(<ChatView onBack={() => {}} />);

  beforeEach(async () => {
    await show();
    await act(async () => { emit({ type: "frame", frame: { v: 1, type: "ready", chat_id: "c1", staff_online: true, persona_online: false, conversation: talk, messages: [reply], unread: 0 } }); });
    await type("half a question");
    await pick(picture("a.png"));
  });

  it.each([
    ["the chat is left and opened again", async () => { hide(); }, show],
    ["an old conversation is looked at", () => act(() => chat().viewConversation("c0")), () => act(() => chat().viewConversation(null))],
    ["support ends the conversation", () => act(async () => {
      emit({ type: "frame", frame: { v: 1, type: "conversation", conversation: { ...talk, status: "ended", ended_by: "staff", ended_at: Math.floor(Date.now() / 1000) } } });
    }), () => act(async () => { button("Start a new conversation").click(); })],
  ])("is still there when %s", async (_name, away, back) => {
    await away();
    expect(host.querySelector("textarea")).toBeNull();
    await back();
    expect(box().value).toBe("half a question");
    expect(attached()).toEqual(["a.png"]);
    expect(sent).toEqual([]);
    // Nor is it a message that failed: nothing is said about it.
    expect(h.toastError).not.toHaveBeenCalled();
  });

  it("is gone after signing out, also when the chat goes off the screen after that", async () => {
    await act(async () => { window.dispatchEvent(new Event(SESSION_RESET_EVENT)); });
    hide();
    await show();
    expect(box().value).toBe("");
    expect(attached()).toEqual([]);
  });
});

describe("images put into the box", () => {
  it.each([["pasted", paste], ["picked", pick]])("%s ones are refused with the reason when too large or of a kind we cannot show, and the good ones stay", async (_name, put) => {
    await render(<Composer />);
    await put(picture("big.png", "image/png", 6 * 1024 * 1024), picture("photo.heic", "image/heic"), picture("ok.webp", "image/webp"), picture("exact.jpg", "image/jpeg", MAX_BYTES));
    expect(attached()).toEqual(["ok.webp", "exact.jpg"]);
    expect(said()).toEqual([[TOO_LARGE, "big.png (6.0 MB / 5.0 MB)"], [NOT_SUPPORTED, "photo.heic"]]);
  });

  it("a picked file that is no image at all is refused with a word about it, not left out in silence", async () => {
    await render(<Composer />);
    await pick(picture("report.pdf", "application/pdf"));
    expect(attached()).toEqual([]);
    expect(said()).toEqual([[NOT_SUPPORTED, "report.pdf"]]);
  });

  it("stop at ten with a word about it", async () => {
    await render(<Composer />);
    await paste(...Array.from({ length: 12 }, (_, i) => picture(`p${i}.png`)));
    expect(attached()).toHaveLength(10);
    expect(said()).toEqual([[TOO_MANY]]);
  });

  it("pasted text is left to the browser", async () => {
    await render(<Composer />);
    const event = await paste();
    expect(event.defaultPrevented).toBe(false);
    expect(h.toastError).not.toHaveBeenCalled();
  });
});
