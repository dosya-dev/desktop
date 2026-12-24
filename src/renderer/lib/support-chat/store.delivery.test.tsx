import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({
  fetchChatSummary: vi.fn(),
  fetchChatMessages: vi.fn(async () => []),
  postChatMessage: vi.fn(),
  postChatSeen: vi.fn(async () => undefined),
  uploadChatImages: vi.fn(async (files: File[]) => files.map((f, i) => ({ id: `att${i}`, file_name: f.name, content_type: f.type, size_bytes: 1 }))),
  chatSocketUrl: () => "wss://x/socket",
  fetchConversations: vi.fn(async () => []),
  fetchConversationMessages: vi.fn(async () => []),
  endConversation: vi.fn(),
  startConversation: vi.fn(),
  postRating: vi.fn(),
}));
vi.mock("./sounds", () => ({ playSend: vi.fn(), playReceive: vi.fn(), isMuted: vi.fn(() => false), setMuted: vi.fn() }));

import * as rest from "./api";
import type { ClientEvent, ConnState } from "./client";
import { __setClientFactory, useSupportChat } from "./store";
import type { ClientFrame, Conversation, LiveMessage, ServerFrame } from "./types";

// What becomes of a message between Send and the server's word on it, and of a draft in between.

class FakeClient {
  sent: ClientFrame[] = [];
  messages: { id: string; body: string; ids?: string[] }[] = [];
  constructor(public onEvent: (e: ClientEvent) => void) {}
  connect() { this.state("connecting"); }
  close() {}
  send(f: ClientFrame) { this.sent.push(f); }
  sendMessage(body: string, ids?: string[], id = "msg_fixed") { this.messages.push({ id, body, ids }); return id; }
  discard() {}
  frame(frame: ServerFrame, status?: number) { this.onEvent(status === undefined ? { type: "frame", frame } : { type: "frame", frame, status }); }
  state(state: ConnState) { this.onEvent({ type: "state", state }); }
}

let fake: FakeClient;
const chat = () => useSupportChat.getState();
const conv = (id: string, over: Partial<Conversation> = {}): Conversation => ({ id, status: "answered", persona: null, ended_by: null, ended_at: null, rating: null, started_at: 1, ...over });
const ended = conv("c1", { status: "ended", ended_at: 5 });
const stored = (id: string, body: string, over: Partial<LiveMessage> = {}): LiveMessage => ({
  id, chat_id: "c1", author_type: "user", author_id: "u1", author_name: "Una", kind: "text",
  persona_id: null, body, meta: null, attachments: [], created_at: 10, persona: null, ...over,
});
const ready = (over: Partial<Extract<ServerFrame, { type: "ready" }>> = {}): ServerFrame => ({
  v: 1, type: "ready", chat_id: "c1", staff_online: true, persona_online: false, conversation: conv("c1"), messages: [], unread: 0, ...over,
});
const png = (name: string) => new File(["x"], name, { type: "image/png" });
const bodies = () => chat().messages.map((m) => m.body);
const starts = () => fake.sent.filter((f) => f.type === "start").length;
const flush = () => vi.advanceTimersByTimeAsync(0);

/** The chat on the screen with a live connection, the room's list just read. */
function open(over: Parameters<typeof ready>[0] = {}) {
  chat().showChat(true);
  fake.state("online");
  fake.frame(ready(over));
}
/** What the composer does on Send: the box goes out as it is. */
async function sendBox() {
  const { box, send } = chat();
  const done = send(box.body.trim(), box.files);
  chat().setBox({ body: "", files: [] });
  await done;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  __setClientFactory((onEvent) => { fake = new FakeClient(onEvent); return fake as never; });
  chat().__reset();
});
afterEach(() => { vi.useRealTimers(); __setClientFactory(null); });

describe("the box", () => {
  it("keeps what is typed and attached wherever the chat goes, until the person signs out", async () => {
    const files = [png("a.png")];
    open();
    chat().setBox({ body: "half a question" });
    chat().setBox({ files });
    chat().showChat(false);
    chat().showChat(true);
    await chat().viewConversation("c0");
    await chat().viewConversation(null);
    fake.frame({ v: 1, type: "conversation", conversation: ended });
    fake.frame({ v: 1, type: "conversation", conversation: conv("c2") });
    expect(chat().box).toMatchObject({ body: "half a question", files });
    chat().__reset();
    expect(chat().box).toEqual({ body: "", files: [] });
  });

  it("takes a message that came back in front of what was typed since", async () => {
    const [a, b] = [png("a.png"), png("b.png")];
    open();
    await chat().send("first", [a]);
    chat().setBox({ body: "second", files: [b] });
    vi.advanceTimersByTime(15_000);
    expect(chat().takeFailedDraft()).toMatchObject({ body: "first", files: [a], why: "offline" });
    expect(chat().box).toMatchObject({ body: "first\nsecond", files: [a, b] });
    expect(chat().takeFailedDraft()).toBeNull();
    expect(chat().box.body).toBe("first\nsecond");
  });
});

describe("the first message after a conversation ended", () => {
  it("goes out on the next connection when the one that carried its start is gone", async () => {
    open({ conversation: ended });
    await chat().send("new question", []);
    expect(starts()).toBe(1);
    fake.state("reconnecting");
    fake.state("online");
    fake.frame(ready({ conversation: ended }));
    expect(starts()).toBe(2);
    expect(chat()).toMatchObject({ queued: { body: "new question" }, lastFailedDraft: null });
    fake.frame({ v: 1, type: "conversation", conversation: conv("c2") });
    // Asked twice, the room answers twice: the message goes out once.
    fake.frame({ v: 1, type: "conversation", conversation: conv("c2") });
    expect(fake.messages.map((m) => m.body)).toEqual(["new question"]);
    expect(chat().queued).toBeNull();
  });

  it("goes out when its start had arrived and only the answer was lost", async () => {
    open({ conversation: ended });
    await chat().send("new question", []);
    fake.state("reconnecting");
    fake.state("online");
    fake.frame(ready({ conversation: conv("c2") }));
    expect(fake.messages.map((m) => m.body)).toEqual(["new question"]);
    expect(starts()).toBe(1);
  });

  it("comes back with its pictures after the usual wait when nothing answers", async () => {
    const files = [png("a.png")];
    open({ conversation: ended });
    await chat().send("new question", files);
    vi.advanceTimersByTime(14_999);
    expect(chat().lastFailedDraft).toBeNull();
    vi.advanceTimersByTime(1);
    expect(chat()).toMatchObject({ queued: null, lastFailedDraft: { body: "new question", files, why: "offline" } });
    // The answer after all: an open conversation, and nothing goes out behind the person's back.
    fake.frame({ v: 1, type: "conversation", conversation: conv("c2") });
    expect(fake.messages).toEqual([]);
  });

  it("is waited for on its own: neither the end of an earlier wait nor its own start cuts it short", async () => {
    open({ conversation: ended });
    await chat().send("one", []);
    vi.advanceTimersByTime(5_000);
    fake.frame({ v: 1, type: "error", code: "too_many_conversations", message: "x" });
    expect(chat().takeFailedDraft()).toMatchObject({ body: "one", why: null });
    vi.advanceTimersByTime(5_000);
    await chat().send("two", []);
    vi.advanceTimersByTime(14_000); // 24 s after the first
    expect(chat()).toMatchObject({ queued: { body: "two" }, lastFailedDraft: null });
    fake.frame({ v: 1, type: "conversation", conversation: conv("c2") });
    vi.advanceTimersByTime(14_000); // the message itself has its own 15 s from here
    expect(chat().lastFailedDraft).toBeNull();
    vi.advanceTimersByTime(1_000);
    expect(chat().lastFailedDraft).toMatchObject({ body: "two", why: "offline" });
  });
});

describe("a message the list already shows", () => {
  it("is not waited for any longer", async () => {
    open();
    await chat().send("stored", []);
    const { id } = fake.messages[0];
    fake.state("reconnecting");
    fake.state("online");
    fake.frame(ready({ messages: [stored(id, "stored")] }));
    expect(chat().pending[id]).toBe("sent");
    vi.advanceTimersByTime(20_000);
    expect(chat().lastFailedDraft).toBeNull();
    expect(bodies()).toEqual(["stored"]);
  });
});

describe("a message that came back without a refusal", () => {
  const comesBack = async (files: File[] = []) => {
    open();
    await chat().send("hello?", files);
    vi.advanceTimersByTime(15_000);
    chat().takeFailedDraft();
    return fake.messages[0].id;
  };

  it("goes out under its own id when it is sent as it is: the room stores it once", async () => {
    const id = await comesBack([png("a.png")]);
    await sendBox();
    vi.advanceTimersByTime(15_000);
    chat().takeFailedDraft();
    await sendBox();
    expect(fake.messages.map((m) => m.id)).toEqual([id, id, id]);
    fake.frame({ v: 1, type: "ack", id, message: stored(id, "hello?") });
    expect(bodies()).toEqual(["hello?"]);
  });

  it.each([
    ["its text was changed", () => chat().setBox({ body: "hello? anybody" })],
    ["a picture was added", () => chat().setBox({ files: [png("b.png")] })],
    ["another conversation is active", () => fake.frame({ v: 1, type: "conversation", conversation: conv("c2") })],
  ])("is a new message when %s", async (_name, change) => {
    const id = await comesBack();
    change();
    await sendBox();
    expect(fake.messages[1].id).not.toBe(id);
  });

  it("is a new message when the room refused it", async () => {
    open();
    await chat().send("hello?", []);
    const { id } = fake.messages[0];
    fake.frame({ v: 1, type: "error", code: "bad_frame", message: "x", id });
    chat().takeFailedDraft();
    await sendBox();
    expect(fake.messages[1].id).not.toBe(id);
  });

  it.each([
    ["an answer", (id: string) => fake.frame({ v: 1, type: "ack", id, message: stored(id, "hello?") })],
    ["the room itself", (id: string) => fake.frame({ v: 1, type: "message", message: stored(id, "hello?") })],
    ["the next list", (id: string) => fake.frame(ready({ messages: [stored(id, "hello?")] }))],
  ])("leaves the box when %s shows that it arrived after all, unless it was changed", async (_name, turnsUp) => {
    const id = await comesBack();
    turnsUp(id);
    expect(bodies()).toEqual(["hello?"]);
    expect(chat()).toMatchObject({ box: { body: "", files: [] }, lastFailedDraft: null });
    chat().__reset();
    const other = await comesBack();
    chat().setBox({ body: "hello? one more thing" });
    turnsUp(other);
    expect(chat().box.body).toBe("hello? one more thing");
  });

  it("stands in the box in the order it was written, with others that came back and what was typed since", async () => {
    open();
    for (const body of ["hi", "I have a problem", "my upload fails"]) {
      await chat().send(body, []);
      vi.advanceTimersByTime(2_000);
    }
    chat().setBox({ body: "anybody?" });
    vi.advanceTimersByTime(9_000);
    for (let i = 0; i < 3; i++) { chat().takeFailedDraft(); vi.advanceTimersByTime(2_000); }
    expect(chat().box.body).toBe("hi\nI have a problem\nmy upload fails\nanybody?");
    fake.frame(ready({ messages: [stored(fake.messages[1].id, "I have a problem")] }));
    expect(chat().box.body).toBe("hi\nmy upload fails\nanybody?");
  });
});

describe("an error", () => {
  const two = async () => {
    open();
    await chat().send("older", []);
    await chat().send("newer", []);
    return fake.messages.map((m) => m.id);
  };

  it("that names its message gives back that one, not the newest, and touches no other when it is back already", async () => {
    const [older] = await two();
    fake.frame({ v: 1, type: "error", code: "bad_frame", message: "x", id: older });
    fake.frame({ v: 1, type: "error", code: "rate_limited", message: "x", id: older });
    expect(chat().lastFailedDraft).toMatchObject({ body: "older", why: "other" });
    expect(bodies()).toEqual(["newer"]);
  });

  it("that names none is taken for the newest, as an older server means it", async () => {
    await two();
    fake.frame({ v: 1, type: "error", code: "rate_limited", message: "x" });
    expect(chat().lastFailedDraft?.body).toBe("newer");
    expect(bodies()).toEqual(["older"]);
  });

  it("for one message of an ended conversation leaves the others to their own", async () => {
    vi.mocked(rest.fetchChatSummary).mockResolvedValue({ available: true, chat: null, conversation: ended, persona_online: false, staff_online: true, unread: 0 });
    const [older, newer] = await two();
    fake.frame({ v: 1, type: "error", code: "conversation_ended", message: "x", id: newer });
    fake.frame({ v: 1, type: "ack", id: older, message: stored(older, "older") });
    await flush();
    expect(chat()).toMatchObject({ justEnded: true, lastFailedDraft: { body: "newer", why: "other" } });
    expect(bodies()).toEqual(["older"]);
  });

  it.each([
    ["nothing answered", 0, "offline"],
    ["the server refused it", 409, "other"],
    ["the server failed", 500, "other"],
  ] as const)("of a plain request blames the connection only when that is to blame: %s", async (_name, status, why) => {
    open();
    fake.state("polling");
    await chat().send("x", []);
    fake.frame({ v: 1, type: "error", code: "bad_frame", message: "send_failed", id: fake.messages[0].id }, status);
    expect(chat().lastFailedDraft).toMatchObject({ body: "x", why });
  });

  it("that the plan has no live chat gives everything back at once, without a reason of its own", async () => {
    open();
    await chat().send("sent", []);
    fake.frame({ v: 1, type: "error", code: "not_available", message: "x" });
    vi.advanceTimersByTime(20_000);
    expect(chat()).toMatchObject({ notAvailable: true, messages: [], lastFailedDraft: { body: "sent", why: null } });
  });
});

describe("the pictures of own rows", () => {
  const made: string[] = [];
  const freed: string[] = [];
  const before = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  beforeEach(() => {
    made.length = 0;
    freed.length = 0;
    URL.createObjectURL = () => { made.push(`blob:${made.length}`); return made[made.length - 1]; };
    URL.revokeObjectURL = (u) => { freed.push(u); };
  });
  afterEach(() => { URL.createObjectURL = before.create; URL.revokeObjectURL = before.revoke; });

  it("stay on the screen when the list repeats the row, and are released with the thread or the person", async () => {
    for (const goes of [() => fake.frame({ v: 1, type: "conversation", conversation: conv("c2") }), () => chat().__reset()]) {
      freed.length = 0;
      open();
      await chat().send("look", [png("a.png")]);
      const { id } = fake.messages[fake.messages.length - 1];
      const url = made[made.length - 1];
      fake.frame({ v: 1, type: "ack", id, message: stored(id, "look") });
      fake.frame(ready({ messages: [stored(id, "look")] }));
      expect(chat().messages.find((m) => m.id === id)?.previews?.map((p) => p.url)).toEqual([url]);
      expect(freed).toEqual([]);
      goes();
      expect(freed).toEqual([url]);
      chat().__reset();
    }
  });
});
