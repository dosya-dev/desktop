import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/support-chat/api", () => ({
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
vi.mock("@/lib/support-chat/sounds", () => ({ playSend: vi.fn(), playReceive: vi.fn(), isMuted: vi.fn(() => false), setMuted: vi.fn() }));

const me = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-client")>();
  return { ...actual, api: { ...actual.api, get: me, post: vi.fn() } };
});
vi.mock("@/lib/sentry", () => ({ setSentryUser: vi.fn(), reportError: vi.fn() }));

import * as rest from "@/lib/support-chat/api";
import { ApiError } from "@/lib/api-client";
import { AuthProvider, useAuth } from "@/lib/auth-context";
import type { ClientEvent } from "@/lib/support-chat/client";
import { __setClientFactory, useSupportChat } from "@/lib/support-chat/store";
import type { ServerFrame } from "@/lib/support-chat/types";
import { SupportChatBoot } from "./SupportChatBoot";

const person = (id: string, chat = true) => ({ id, features: { support_chat: chat } });
const conversation = (id: string) => ({ id, status: "answered", persona: null, ended_by: null, ended_at: null, rating: null, started_at: 1 }) as never;
const summary = (over: object = {}) => ({ available: true, chat: null, conversation: null, persona_online: false, staff_online: true, unread: 0, ...over });
const chat = () => useSupportChat.getState();

let emit: (e: ClientEvent) => void;
let closes = 0;
const frame = (f: unknown) => emit({ type: "frame", frame: f as ServerFrame });

let root: Root | null = null;
let go!: (to: string) => void;
let refresh!: () => Promise<boolean>;

/** The shell on every page but the editor, which fills the window on its own; nothing of it with nobody signed in. */
function App() {
  const auth = useAuth();
  go = useNavigate();
  refresh = auth.refreshUser;
  if (!auth.user) return null;
  return (
    <Routes>
      <Route path="/editor/:id" element={null} />
      <Route path="*" element={<SupportChatBoot />} />
    </Routes>
  );
}

/** The server says who is signed in; null: the session has ended. */
async function meAnswers(user: ReturnType<typeof person> | null) {
  if (user) me.mockResolvedValue({ user });
  else me.mockRejectedValue(new ApiError("Unauthorized", 401));
  if (root) { await act(async () => { await refresh(); }); return; }
  root = createRoot(document.createElement("div"));
  await act(async () => { root!.render(<MemoryRouter><AuthProvider><App /></AuthProvider></MemoryRouter>); });
}

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(window, "electronAPI", { configurable: true, value: { getAppVersion: vi.fn(async () => "3.1.5"), onSupportChatOpen: () => () => {}, waitForSession: vi.fn(async () => undefined) } });
  __setClientFactory((onEvent) => {
    emit = onEvent;
    return { connect() {}, close() { closes++; }, send() {}, sendMessage: (_b: string, _i?: string[], id = "") => id, discard() {} };
  });
  chat().__reset();
  closes = 0;
});
afterEach(() => { act(() => root?.unmount()); root = null; __setClientFactory(null); });

/** A request the test answers itself, after the person has left. */
function held<T>() {
  let answer!: (v: T) => void;
  let fail!: (e: unknown) => void;
  const promise = new Promise<T>((r, x) => { answer = r; fail = x; });
  return { promise, answer, fail };
}

describe("the chat follows who is signed in", () => {
  it.each([
    ["the session ends by itself", null],
    ["somebody else is signed in", person("second")],
    ["the plan loses the chat", person("first", false)],
  ])("nothing of the first person is left when %s", async (_name, next) => {
    vi.mocked(rest.fetchChatSummary).mockResolvedValueOnce(summary({ conversation: conversation("c1") }) as never).mockResolvedValue(summary() as never);
    await meAnswers(person("first"));
    act(() => {
      chat().showChat(true);
      frame({
        v: 1, type: "ready", chat_id: "chat1", conversation: conversation("c1"), staff_online: true, persona_online: false, unread: 0,
        messages: [{ id: "m1", chat_id: "c1", author_type: "user", author_id: "first", author_name: "first", kind: "text", persona_id: null, body: "my private question", meta: null, attachments: [], created_at: 5, persona: null }],
      });
      void chat().send("on its way", []);
      chat().setBox({ body: "half a question" });
    });
    expect(chat().messages.map((m) => m.body)).toEqual(["my private question", "on its way"]);
    await meAnswers(next);
    expect(chat()).toMatchObject({ messages: [], conversation: null, box: { body: "", files: [] }, lastFailedDraft: null, pending: {} });
    expect(closes).toBe(1);
  });
});

describe("an editor takes the place of the shell", () => {
  const picture = new File(["x"], "a.png", { type: "image/png" });

  async function talking() {
    vi.mocked(rest.fetchChatSummary).mockResolvedValueOnce(summary({ conversation: conversation("c1") }) as never).mockResolvedValue(summary() as never);
    await meAnswers(person("first"));
    await act(async () => {
      frame({ v: 1, type: "ready", chat_id: "chat1", conversation: conversation("c1"), staff_online: true, persona_online: false, unread: 0, messages: [] });
      await chat().send("on its way", []);
      chat().setBox({ body: "half a question", files: [picture] });
    });
  }

  it("the chat goes on behind it: what is typed stays, what is on its way arrives, a reply counts", async () => {
    await talking();
    const [id] = Object.keys(chat().pending);
    await act(async () => { go("/editor/f1"); });
    frame({ v: 1, type: "ack", id, message: { id, chat_id: "c1", author_type: "user", author_id: "first", author_name: null, kind: "text", persona_id: null, body: "on its way", meta: null, attachments: [], created_at: 5, persona: null } });
    frame({ v: 1, type: "message", message: { id: "m2", chat_id: "c1", author_type: "staff", author_id: "s", author_name: "Sam", kind: "text", persona_id: null, body: "hello", meta: null, attachments: [], created_at: 6, persona: null } });
    await act(async () => { go("/files"); });
    expect(chat()).toMatchObject({ box: { body: "half a question", files: [picture] }, pending: { [id]: "sent" }, unread: 1 });
    expect(chat().messages.map((m) => m.body)).toEqual(["on its way", "hello"]);
    expect(closes).toBe(0);
    expect(rest.fetchChatSummary).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the session ends", null],
    ["the plan loses the chat", person("first", false)],
  ])("nothing is left when %s meanwhile", async (_name, next) => {
    await talking();
    await act(async () => { go("/editor/f1"); });
    await meAnswers(next);
    await act(async () => { go("/files"); });
    expect(chat()).toMatchObject({ messages: [], conversation: null, box: { body: "", files: [] }, lastFailedDraft: null, pending: {} });
    expect(closes).toBe(1);
    await meAnswers(person("second"));
    expect(chat()).toMatchObject({ booted: true, messages: [], conversation: null, box: { body: "", files: [] } });
  });
});

describe("an answer to a question the last person asked", () => {
  const untouched = { conversation: null, persona: null, unread: 0, lastReply: null, notAvailable: false, lastError: null, history: [], historyState: "idle", historyMessages: [], lastFailedDraft: null, messages: [] };

  it("the state of their chat stays out of the next one", async () => {
    const asked = held<never>();
    vi.mocked(rest.fetchChatSummary).mockReturnValueOnce(asked.promise).mockResolvedValue(summary() as never);
    await meAnswers(person("first"));
    await meAnswers(person("second"));
    await act(async () => asked.answer(summary({ available: false, conversation: conversation("c1"), unread: 3 }) as never));
    expect(chat()).toMatchObject(untouched);
  });

  it.each(["comes", "fails"])("their list of conversations stays out when it %s", async (how) => {
    vi.mocked(rest.fetchChatSummary).mockResolvedValue(summary() as never);
    const list = held<never>();
    vi.mocked(rest.fetchConversations).mockReturnValue(list.promise);
    await meAnswers(person("first"));
    await act(async () => { void chat().loadHistory(); });
    await meAnswers(person("second"));
    await act(async () => { if (how === "comes") list.answer([{ id: "c0" }] as never); else list.fail(new Error("offline")); });
    expect(chat()).toMatchObject(untouched);
  });

  it("their refused rating and their plan are not said to the next one", async () => {
    vi.mocked(rest.fetchChatSummary).mockResolvedValue(summary() as never);
    const rating = held<never>();
    const upload = held<never>();
    vi.mocked(rest.postRating).mockReturnValue(rating.promise);
    vi.mocked(rest.uploadChatImages).mockReturnValue(upload.promise);
    await meAnswers(person("first"));
    await act(async () => {
      chat().showChat(true);
      await chat().viewConversation("c0");
      void chat().rate(5, true, "");
      void chat().send("look", [new File(["x"], "a.png", { type: "image/png" })]);
    });
    await meAnswers(null);
    await act(async () => {
      rating.fail(new ApiError("closed", 409, { ok: false, error: "rating_closed" }));
      upload.fail(new ApiError("Not found", 404));
    });
    expect(chat()).toMatchObject(untouched);
  });
});
