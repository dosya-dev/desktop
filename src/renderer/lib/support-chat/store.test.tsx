import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({
  fetchChatSummary: vi.fn(),
  fetchChatMessages: vi.fn(async () => []),
  postChatMessage: vi.fn(),
  postChatSeen: vi.fn(async () => undefined),
  uploadChatImages: vi.fn(),
  chatSocketUrl: () => "wss://x/socket",
  fetchConversations: vi.fn(async () => []),
  fetchConversationMessages: vi.fn(async () => []),
  endConversation: vi.fn(),
  startConversation: vi.fn(),
  postRating: vi.fn(),
}));
vi.mock("./sounds", () => ({
  playSend: vi.fn(), playReceive: vi.fn(),
  isMuted: vi.fn(() => false), setMuted: vi.fn(),
}));

import * as rest from "./api";
import * as sounds from "./sounds";
import { ApiError, NetworkError } from "@/lib/api-client";
import { restErrorCode, type ClientEvent, type ConnState } from "./client";
import { __setClientFactory, supportChatEnabled, useSupportChat } from "./store";
import type { ClientFrame, Conversation, LiveMessage, ServerFrame } from "./types";

class FakeClient {
  connects = 0; closes = 0; sent: ClientFrame[] = []; discarded: string[] = [];
  messages: { id: string; body: string; ids?: string[] }[] = [];
  constructor(public onEvent: (e: ClientEvent) => void) {}
  connect() { this.connects++; }
  close() { this.closes++; }
  send(f: ClientFrame) { this.sent.push(f); }
  sendMessage(body: string, ids?: string[], id = "msg_fixed") { this.messages.push({ id, body, ids }); return id; }
  discard(id: string) { this.discarded.push(id); }
  frame(frame: ServerFrame, status?: number) { this.onEvent(status === undefined ? { type: "frame", frame } : { type: "frame", frame, status }); }
  state(state: ConnState) { this.onEvent({ type: "state", state }); }
}

let fake: FakeClient | null;
let created = 0;
let focused = true;
const notify = vi.fn();
const conv = (id: string, over: Partial<Conversation> = {}): Conversation => ({ id, status: "answered", persona: null, ended_by: null, ended_at: null, rating: null, started_at: 1, ...over });
const staffMsg = (id: string, body = "hello"): LiveMessage => ({
  id, chat_id: "c1", author_type: "staff", author_id: "s", author_name: "Carl", kind: "text",
  persona_id: "p1", body, meta: null, attachments: [], created_at: 10,
  persona: { id: "p1", name: "Carl", title: null, avatar_url: null, active: true },
});
const summary = (over: Partial<Awaited<ReturnType<typeof rest.fetchChatSummary>>> = {}) => ({
  available: true, chat: null, conversation: null, persona_online: false, staff_online: true, unread: 0, ...over,
});
const ready = (conversation: Conversation): ServerFrame => ({
  v: 1, type: "ready", chat_id: "c1", staff_online: true, persona_online: false, conversation, messages: [], unread: 0,
});
const png = (name: string) => new File(["x"], name, { type: "image/png" });
const uploaded = [{ id: "att1", file_name: "a.png", content_type: "image/png", size_bytes: 1 }];
const flush = () => new Promise<void>((r) => queueMicrotask(r)).then(() => Promise.resolve());

beforeEach(() => {
  created = 0;
  fake = null;
  focused = true;
  vi.clearAllMocks();
  document.title = "dosya";
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  Object.defineProperty(window, "electronAPI", {
    configurable: true,
    value: { showSupportChatNotification: notify, getAppVersion: vi.fn(async () => "3.1.5") },
  });
  __setClientFactory((onEvent) => { created++; fake = new FakeClient(onEvent); return fake as never; });
  useSupportChat.getState().__reset();
});
afterEach(() => { __setClientFactory(null); vi.restoreAllMocks(); });

describe("desktop support chat store", () => {
  it("reads the feature flag loosely from the session user", () => {
    expect(supportChatEnabled({ features: { support_chat: true } })).toBe(true);
    expect(supportChatEnabled({ id: "u" })).toBe(false);
    expect(supportChatEnabled(null)).toBe(false);
  });

  it("boot without an active conversation opens no socket", async () => {
    vi.mocked(rest.fetchChatSummary).mockResolvedValue(summary());
    useSupportChat.getState().boot();
    await flush();
    expect(created).toBe(0);
  });

  it("boot with an active conversation connects, and unread from the summary raises the title count", async () => {
    vi.mocked(rest.fetchChatSummary).mockResolvedValue(summary({ conversation: conv("c1"), unread: 2 }));
    useSupportChat.getState().boot();
    await flush();
    expect(created).toBe(1);
    expect(useSupportChat.getState().unread).toBe(2);
    expect(document.title).toBe("(2) dosya");
  });

  it("an ended conversation does not keep a socket open", async () => {
    vi.mocked(rest.fetchChatSummary).mockResolvedValue(summary({ conversation: conv("c1", { status: "ended" }) }));
    useSupportChat.getState().boot();
    await flush();
    expect(created).toBe(0);
  });

  it("a reply while the chat is not on screen raises every cue; a system notification only when unfocused", async () => {
    vi.mocked(rest.fetchChatSummary).mockResolvedValue(summary({ conversation: conv("c1") }));
    useSupportChat.getState().boot();
    await flush();
    fake!.frame({ v: 1, type: "message", message: staffMsg("m1", "Can you send a screenshot?") });
    let st = useSupportChat.getState();
    expect(st.unread).toBe(1);
    expect(st.lastReply).toEqual({ name: "Carl", body: "Can you send a screenshot?" });
    expect(document.title).toBe("(1) dosya");
    expect(sounds.playReceive).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();

    focused = false;
    fake!.frame({ v: 1, type: "message", message: staffMsg("m2", "Still there?") });
    st = useSupportChat.getState();
    expect(st.unread).toBe(2);
    expect(document.title).toBe("(2) dosya");
    expect(notify).toHaveBeenCalledWith({ title: "Carl", body: "Still there?" });
  });

  it("showing the chat clears the cues and reports seen; hiding it keeps the socket", async () => {
    vi.mocked(rest.fetchChatSummary).mockResolvedValue(summary({ conversation: conv("c1") }));
    useSupportChat.getState().boot();
    await flush();
    fake!.frame({ v: 1, type: "message", message: staffMsg("m1") });
    useSupportChat.getState().showChat(true);
    expect(useSupportChat.getState().unread).toBe(0);
    expect(useSupportChat.getState().lastReply).toBeNull();
    expect(document.title).toBe("dosya");
    expect(fake!.sent.at(-1)).toEqual({ v: 1, type: "seen", last_message_id: "m1" });
    useSupportChat.getState().showChat(false);
    expect(fake!.closes).toBe(0);
    expect(created).toBe(1);
  });

  it("a reply while the chat is on screen in a focused window is seen at once", () => {
    useSupportChat.getState().showChat(true);
    fake!.frame({ v: 1, type: "message", message: staffMsg("m1") });
    expect(useSupportChat.getState().unread).toBe(0);
    expect(fake!.sent).toContainEqual({ v: 1, type: "seen", last_message_id: "m1" });
    expect(notify).not.toHaveBeenCalled();
  });

  it("a ready frame with unread while the chat is elsewhere raises the cues with the last reply", () => {
    useSupportChat.getState().showChat(true);
    useSupportChat.getState().showChat(false);
    fake!.frame({
      v: 1, type: "ready", chat_id: "c1", staff_online: true, persona_online: true,
      conversation: conv("c1"), messages: [staffMsg("m1", "We fixed it")], unread: 1,
    });
    expect(useSupportChat.getState().lastReply).toEqual({ name: "Carl", body: "We fixed it" });
    expect(document.title).toBe("(1) dosya");
  });

  it("image sends show at once with previews, then go out with the uploaded ids", async () => {
    let finish!: (a: Awaited<ReturnType<typeof rest.uploadChatImages>>) => void;
    vi.mocked(rest.uploadChatImages).mockReturnValue(new Promise((r) => { finish = r; }));
    useSupportChat.getState().showChat(true);
    const done = useSupportChat.getState().send("pic", [new File(["x"], "a.png", { type: "image/png" })]);
    const row = useSupportChat.getState().messages.at(-1)!;
    expect(row.previews?.[0].name).toBe("a.png");
    expect(useSupportChat.getState().pending[row.id]).toBe("uploading");
    finish([{ id: "att1", file_name: "a.png", content_type: "image/png", size_bytes: 1 }]);
    await done;
    expect(fake!.messages[0]).toMatchObject({ id: row.id, body: "pic", ids: ["att1"] });
  });

  it.each([
    ["an image over the limit", new ApiError("Each image must be under 5 MB", 413), "too_large"],
    ["a file that is no image", new ApiError("Only PNG, JPEG, WebP, and GIF images are allowed", 400), "not_image"],
    ["no connection", new NetworkError("Could not reach dosya."), "offline"],
    ["anything else", new ApiError("boom", 500), "other"],
  ])("a failed upload removes the row and gives back the text, the images and the reason: %s", async (_name, error, why) => {
    vi.mocked(rest.uploadChatImages).mockRejectedValue(error);
    const files = [png("a.png"), png("b.png")];
    useSupportChat.getState().showChat(true);
    await useSupportChat.getState().send("pic", files);
    expect(useSupportChat.getState()).toMatchObject({ messages: [], pending: {} });
    expect(useSupportChat.getState().lastFailedDraft).toMatchObject({ body: "pic", files, why });
    expect(fake!.messages).toHaveLength(0);
  });

  it("a plan without live chat gives the message back without a reason of its own: the plan line says it", async () => {
    vi.mocked(rest.uploadChatImages).mockRejectedValue(new ApiError("Not found", 404));
    const files = [png("a.png")];
    useSupportChat.getState().showChat(true);
    await useSupportChat.getState().send("pic", files);
    expect(useSupportChat.getState()).toMatchObject({ notAvailable: true, lastFailedDraft: { body: "pic", files, why: null } });
  });

  it("leaving the chat while images go up still sends the message", async () => {
    let finish!: (a: typeof uploaded) => void;
    vi.mocked(rest.uploadChatImages).mockReturnValue(new Promise((r) => { finish = r; }));
    useSupportChat.getState().showChat(true);
    const done = useSupportChat.getState().send("pic", [png("a.png")]);
    useSupportChat.getState().showChat(false);
    finish(uploaded);
    await done;
    expect(fake!.messages.map((m) => m.body)).toEqual(["pic"]);
    expect(useSupportChat.getState().lastFailedDraft).toBeNull();
  });

  it("signing out during an upload leaves nothing behind for the next person", async () => {
    let fail!: (e: unknown) => void;
    vi.mocked(rest.uploadChatImages).mockReturnValue(new Promise((_, x) => { fail = x; }));
    useSupportChat.getState().showChat(true);
    const done = useSupportChat.getState().send("private", [png("a.png")]);
    useSupportChat.getState().__reset();
    fail(new ApiError("Unauthorized", 401));
    await done;
    expect(useSupportChat.getState().lastFailedDraft).toBeNull();
  });

  it("another conversation becoming the active one during an upload gives the message back", async () => {
    let finish!: (a: typeof uploaded) => void;
    vi.mocked(rest.uploadChatImages).mockReturnValue(new Promise((r) => { finish = r; }));
    const files = [png("a.png")];
    useSupportChat.getState().showChat(true);
    fake!.frame(ready(conv("c1")));
    const done = useSupportChat.getState().send("pic", files);
    fake!.frame({ v: 1, type: "conversation", conversation: conv("c2") });
    finish(uploaded);
    await done;
    expect(fake!.messages).toHaveLength(0);
    expect(useSupportChat.getState()).toMatchObject({ messages: [], pending: {}, lastFailedDraft: { body: "pic", files, why: "other" } });
  });

  it("a message that has left when another conversation becomes active stays until the room answers", async () => {
    vi.mocked(rest.uploadChatImages).mockResolvedValue(uploaded);
    const files = [png("a.png")];
    useSupportChat.getState().showChat(true);
    fake!.frame(ready(conv("c1")));
    await useSupportChat.getState().send("kept", []);
    await useSupportChat.getState().send("refused", files);
    const [kept, refused] = fake!.messages.map((m) => m.id);
    fake!.frame({ v: 1, type: "conversation", conversation: conv("c2") });
    expect(useSupportChat.getState().messages.map((m) => m.id)).toEqual([kept, refused]);
    fake!.frame({ v: 1, type: "error", code: "bad_frame", message: "an image of this message is not available" });
    expect(useSupportChat.getState().lastFailedDraft).toMatchObject({ body: "refused", files, why: "other" });
    fake!.frame({ v: 1, type: "ack", id: kept, message: { ...staffMsg(kept), author_type: "user" } });
    expect(useSupportChat.getState().messages.map((m) => m.id)).toEqual([kept]);
    expect(useSupportChat.getState().pending[kept]).toBe("sent");
  });

  it("a message refused after its upload comes back with its images; an accepted one keeps none", async () => {
    vi.mocked(rest.uploadChatImages).mockResolvedValue(uploaded);
    const files = [png("a.png")];
    useSupportChat.getState().showChat(true);
    await useSupportChat.getState().send("accepted", files);
    const id = fake!.messages[0].id;
    fake!.frame({ v: 1, type: "ack", id, message: { ...staffMsg(id), author_type: "user" } });
    expect(useSupportChat.getState().messages.find((m) => m.id === id)?.files).toBeUndefined();
    await useSupportChat.getState().send("refused", files);
    fake!.frame({ v: 1, type: "error", code: "rate_limited", message: "slow" });
    expect(useSupportChat.getState().lastFailedDraft).toMatchObject({ body: "refused", files, why: "other" });
  });

  it("a message that fails while the live connection is down says so", async () => {
    useSupportChat.getState().showChat(true);
    fake!.state("polling");
    await useSupportChat.getState().send("x", []);
    fake!.frame({ v: 1, type: "error", code: "bad_frame", message: "send_failed" }, 0);
    expect(useSupportChat.getState().lastFailedDraft).toMatchObject({ body: "x", files: [], why: "offline" });
  });

  it("an unanswered message comes back after the wait and blames the connection", async () => {
    vi.useFakeTimers();
    try {
      useSupportChat.getState().showChat(true);
      await useSupportChat.getState().send("hello?", []);
      vi.advanceTimersByTime(15_000);
      expect(useSupportChat.getState()).toMatchObject({ messages: [], lastFailedDraft: { body: "hello?", files: [], why: "offline" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("messages that fail while the chat is not on screen all come back, in order, and once", async () => {
    vi.mocked(rest.uploadChatImages).mockRejectedValue(new ApiError("big", 413));
    const [a, b] = [png("a.png"), png("b.png")];
    useSupportChat.getState().showChat(true);
    const first = useSupportChat.getState().send("one", [a]);
    const second = useSupportChat.getState().send("two", [b]);
    useSupportChat.getState().showChat(false);
    await first;
    await second;
    expect(useSupportChat.getState().takeFailedDraft()).toMatchObject({ body: "one\ntwo", files: [a, b], why: "too_large" });
    expect(useSupportChat.getState().takeFailedDraft()).toBeNull();
  });

  it("every message on its way to a conversation that has ended comes back once the ended screen is there", async () => {
    vi.mocked(rest.fetchChatSummary).mockResolvedValue(summary({ conversation: conv("c1", { status: "ended", ended_at: 5 }) }));
    useSupportChat.getState().showChat(true);
    fake!.frame(ready(conv("c1")));
    await useSupportChat.getState().send("first", []);
    await useSupportChat.getState().send("second", []);
    fake!.frame({ v: 1, type: "error", code: "conversation_ended", message: "ended" });
    fake!.frame({ v: 1, type: "error", code: "conversation_ended", message: "ended" });
    // Put back before that, the text would go with the box the ended screen takes away.
    expect(useSupportChat.getState().lastFailedDraft).toBeNull();
    await vi.waitFor(() => expect(useSupportChat.getState().lastFailedDraft).toMatchObject({ body: "first\nsecond", files: [], why: "other" }));
    expect(useSupportChat.getState()).toMatchObject({ justEnded: true, messages: [] });
  });

  it("reset (sign-out) closes the socket and restores the title", async () => {
    vi.mocked(rest.fetchChatSummary).mockResolvedValue(summary({ conversation: conv("c1"), unread: 3 }));
    useSupportChat.getState().boot();
    await flush();
    const client = fake!;
    useSupportChat.getState().__reset();
    expect(client.closes).toBe(1);
    expect(document.title).toBe("dosya");
    expect(useSupportChat.getState().booted).toBe(false);
  });

  it("start after an end only clears the screen; on an open conversation it still sends start", () => {
    useSupportChat.getState().showChat(true);
    fake!.frame(ready(conv("c1")));
    useSupportChat.getState().startConversation();
    expect(fake!.sent.at(-1)).toEqual({ v: 1, type: "start" });
    fake!.frame({ v: 1, type: "conversation", conversation: conv("c1", { status: "ended", ended_by: "user", ended_at: 5 }) });
    expect(useSupportChat.getState().justEnded).toBe(true);
    const before = fake!.sent.length;
    useSupportChat.getState().startConversation();
    expect(fake!.sent.length).toBe(before);
    expect(useSupportChat.getState().justEnded).toBe(false);
  });

  it("an ended conversation from ready is not \"just ended\"; one that ends on screen is, until the chat is hidden", () => {
    useSupportChat.getState().showChat(true);
    fake!.frame(ready(conv("c1", { status: "ended", ended_at: 5 })));
    expect(useSupportChat.getState().justEnded).toBe(false);
    fake!.frame(ready(conv("c2")));
    fake!.frame({ v: 1, type: "conversation", conversation: conv("c2", { status: "ended", ended_at: 6 }) });
    expect(useSupportChat.getState().justEnded).toBe(true);
    useSupportChat.getState().skipRating();
    expect(useSupportChat.getState().ratingSkipped).toBe(true);
    useSupportChat.getState().showChat(false);
    expect(useSupportChat.getState()).toMatchObject({ justEnded: false, ratingSkipped: false });
  });

  it("a conversation that ends while the chat is hidden is not \"just ended\"", () => {
    useSupportChat.getState().showChat(true);
    fake!.frame(ready(conv("c1")));
    useSupportChat.getState().showChat(false);
    fake!.frame({ v: 1, type: "conversation", conversation: conv("c1", { status: "ended", ended_at: 6 }) });
    expect(useSupportChat.getState().justEnded).toBe(false);
  });

  it("a different conversation becoming active clears just ended", () => {
    useSupportChat.getState().showChat(true);
    fake!.frame(ready(conv("c1")));
    fake!.frame({ v: 1, type: "conversation", conversation: conv("c1", { status: "ended", ended_at: 6 }) });
    expect(useSupportChat.getState().justEnded).toBe(true);
    fake!.frame({ v: 1, type: "conversation", conversation: conv("c2", { status: "waiting" }) });
    expect(useSupportChat.getState().justEnded).toBe(false);
  });

  it("sending after an end starts a conversation first, then sends the message on it", async () => {
    useSupportChat.getState().showChat(true);
    fake!.frame(ready(conv("c1", { status: "ended", ended_at: 5 })));
    await useSupportChat.getState().send("new question", []);
    expect(fake!.sent.at(-1)).toEqual({ v: 1, type: "start" });
    expect(fake!.messages).toEqual([]);
    await useSupportChat.getState().send("twice", []);
    expect(fake!.sent.filter((f) => f.type === "start")).toHaveLength(1);
    // Only one message can wait for the conversation; the next one goes back to the box.
    expect(useSupportChat.getState().takeFailedDraft()).toMatchObject({ body: "twice", files: [], why: "other" });
    fake!.frame({ v: 1, type: "conversation", conversation: conv("c2", { status: "waiting" }) });
    expect(useSupportChat.getState().queued).toBeNull();
    expect(fake!.messages.map((m) => m.body)).toEqual(["new question"]);
  });

  it("a refused start hands the queued message back to the composer", async () => {
    useSupportChat.getState().showChat(true);
    fake!.frame(ready(conv("c1", { status: "ended", ended_at: 5 })));
    const files = [png("a.png")];
    await useSupportChat.getState().send("new question", files);
    fake!.frame({ v: 1, type: "error", code: "too_many_conversations", message: "x" });
    // No reason of its own: the screen shows the daily limit.
    expect(useSupportChat.getState()).toMatchObject({ queued: null, lastFailedDraft: { body: "new question", files, why: null }, lastError: "too_many_conversations" });
    expect(fake!.messages).toEqual([]);
  });

  it("a new conversation that could not be opened gives back the first message that waits for it", async () => {
    useSupportChat.getState().showChat(true);
    fake!.frame(ready(conv("c1", { status: "ended", ended_at: 5 })));
    fake!.state("polling");
    const files = [png("a.png")];
    await useSupportChat.getState().send("new question", files);
    fake!.frame({ v: 1, type: "error", code: "bad_frame", message: "bad_frame" }, 0);
    expect(useSupportChat.getState()).toMatchObject({ queued: null, lastFailedDraft: { body: "new question", files, why: "offline" } });
  });

  it("hiding the chat keeps a queued first message for the next visit instead of sending it unseen", async () => {
    useSupportChat.getState().showChat(true);
    fake!.frame(ready(conv("c1", { status: "ended", ended_at: 5 })));
    const files = [png("a.png")];
    await useSupportChat.getState().send("new question", files);
    useSupportChat.getState().showChat(false);
    expect(useSupportChat.getState()).toMatchObject({ queued: null, lastFailedDraft: { body: "new question", files, why: "other" } });
  });

  it("restErrorCode reads the chat code from the desktop ApiError data", () => {
    expect(restErrorCode(new ApiError("x", 409, { ok: false, error: "conversation_empty" }))).toBe("conversation_empty");
    expect(restErrorCode(new ApiError("x", 409, { error: "something_else" }))).toBeNull();
    expect(restErrorCode(new Error("x"))).toBeNull();
  });
});
