// What happens to unsaved text when the session ends: the real AuthProvider
// around the real editor page, with the main process's wipe standing in as an
// emptied localStorage. "Relaunching" mounts everything anew over the same
// storage, as the reload at the end of a session does.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("@/lib/api-client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api-client")>("@/lib/api-client");
  return { ...actual, apiBase: () => "https://api.example.com", api: { ...actual.api, get, post } };
});
vi.mock("@/lib/sentry", () => ({ setSentryUser: vi.fn(), reportError: vi.fn() }));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn(), dismiss: vi.fn() }),
}));
vi.mock("@/components/text-editor/CodeEditor", async () => {
  const React = await import("react");
  type Handle = import("@/components/text-editor/CodeEditor").EditorHandle;
  type Props = import("@/components/text-editor/CodeEditor").CodeEditorProps;
  function CodeEditor({ ref, initialText, label, onChange }: Props) {
    const ta = React.useRef<HTMLTextAreaElement>(null);
    React.useImperativeHandle(ref as React.Ref<Handle>, () => ({
      getText: () => ta.current!.value,
      setText: (text: string) => { ta.current!.value = text; onChange(text); },
      format: () => {},
      focus: () => {},
      scroller: () => ta.current,
      openSearch: () => {},
      closeSearch: () => false,
      searchOpen: () => false,
    }));
    return <textarea data-testid="code-editor" aria-label={label} ref={ta} defaultValue={initialText} onChange={(e) => onChange(e.target.value)} />;
  }
  return { CodeEditor };
});

import { AuthProvider, useAuth } from "@/lib/auth-context";
import { ApiError } from "@/lib/api-client";
import { sessionLoss } from "@/lib/session-loss";
import { TextEditorPage } from "./TextEditorPage";

const BANNER = "You have unsaved changes from earlier.";
const NOW_SEC = Math.floor(Date.now() / 1000);

/** The person the server answers as, or null for no session. */
let signedIn: string | null;
/** Main's wipe; a test can hold it open or make it do more. */
let clearSession: ReturnType<typeof vi.fn<() => Promise<void>>>;
const reload = vi.fn();
const realLocation = Object.getOwnPropertyDescriptor(window, "location")!;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  signedIn = "u1";
  reload.mockReset();
  clearSession = vi.fn(async () => { localStorage.clear(); });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    fileProvider: { link: vi.fn().mockResolvedValue({ ok: true }), status: vi.fn(), setEnabled: vi.fn() },
    clearSession: () => clearSession(),
  };
  Object.defineProperty(window, "location", { configurable: true, value: { hash: "", href: "", reload } });
  get.mockReset();
  get.mockImplementation(async (path: string) => {
    if (path === "/api/me") {
      if (!signedIn) throw new ApiError("Not authenticated", 401);
      return { user: { id: signedIn } };
    }
    if (path === "/api/files/f1") {
      return {
        ok: true,
        file: {
          id: "f1", name: "plan.md", size_bytes: 40, mime_type: "text/markdown", lock_mode: "none",
          current_version: 3, updated_at: NOW_SEC - 120, workspace_id: "ws1", folder_id: null,
        },
      };
    }
    return { ok: true, files: [], folders: [], breadcrumbs: [] };
  });
  post.mockReset();
  post.mockResolvedValue({ ok: true });
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, text: async () => "Saved text." })));
});

const windows: { root: Root; container: HTMLElement }[] = [];
function closeWindows() {
  for (const w of windows.splice(0)) {
    act(() => w.root.unmount());
    w.container.remove();
  }
}
afterEach(() => {
  closeWindows();
  vi.unstubAllGlobals();
  Object.defineProperty(window, "location", realLocation);
});

async function settle() {
  for (let i = 0; i < 8; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

let signOut: () => Promise<void>;
let refreshUser: () => Promise<boolean>;
function AuthHandle() {
  const auth = useAuth();
  useEffect(() => { signOut = auth.logout; refreshUser = auth.refreshUser; }, [auth.logout, auth.refreshUser]);
  return null;
}
/** As in the app: the editor is there only while somebody is signed in. */
function Protected() {
  return useAuth().isAuthenticated ? <TextEditorPage /> : null;
}

/** The main window with the file open, or with `page: false` one that has no editor (About, the mini player). */
async function openWindow({ page = true } = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  windows.push({ root, container });
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AuthProvider>
          {page && <AuthHandle />}
          <MemoryRouter initialEntries={["/text-editor/f1"]}>
            <Routes>
              <Route path="/text-editor/:fileId" element={page ? <Protected /> : null} />
            </Routes>
          </MemoryRouter>
        </AuthProvider>
      </QueryClientProvider>,
    );
  });
  await settle();
}

/** The reload, then somebody signs in and opens the file. */
async function relaunchAs(user: string) {
  closeWindows();
  signedIn = user;
  await openWindow();
}

const editor = () => document.querySelector<HTMLTextAreaElement>('[data-testid="code-editor"]');
const text = () => document.body.textContent ?? "";
const button = (name: string) => Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === name);
/** Everything the storage says, keys and values. */
const stored = () => Object.keys(localStorage).map((k) => `${k} = ${localStorage.getItem(k)}`).join("\n");

function type(value: string) {
  const el = editor()!;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
/** Longer than the editor waits before it writes a draft. */
const pause = () => act(async () => { await new Promise((r) => setTimeout(r, 450)); });

/** The server ends the session; the app hears of it through any 401. */
async function sessionEndsByItself() {
  signedIn = null;
  await act(async () => { sessionLoss.report(); });
  await settle();
}

describe("unsaved text when the session ends by itself", () => {
  it("is offered again to the same person after signing in", async () => {
    await openWindow();
    type("Two hours of work.");
    await pause();
    await sessionEndsByItself();
    expect(clearSession).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);

    await relaunchAs("u1");
    expect(text()).toContain(BANNER);
    act(() => button("Restore")!.click());
    expect(editor()!.value).toBe("Two hours of work.");
  });

  it("is kept to the last letter, without waiting for a pause in the typing", async () => {
    await openWindow();
    type("Two hours of work.");
    await pause();
    type("Two hours of work. And one more line");
    // The wipe takes a while (Finder location, song cache), and nobody told the person to stop.
    clearSession.mockImplementation(async () => {
      localStorage.clear();
      type("Two hours of work. And one more line, typed meanwhile");
    });
    await sessionEndsByItself();

    await relaunchAs("u1");
    act(() => button("Restore")!.click());
    expect(editor()!.value).toBe("Two hours of work. And one more line, typed meanwhile");
  });

  it("is kept when the app has already forgotten who was signed in", async () => {
    await openWindow();
    type("Two hours of work.");
    await pause();
    // The profile refresh gets the 401 and forgets the user at once; the API
    // client reports it, and the check that this starts is answered later.
    const answer = get.getMockImplementation()!;
    let asked = 0;
    get.mockImplementation(async (path: string) => {
      if (path === "/api/me") {
        const check = asked++ > 0;
        sessionLoss.report();
        if (check) await new Promise((r) => setTimeout(r, 20));
      }
      return answer(path);
    });
    signedIn = null;
    await act(async () => { await refreshUser(); });
    expect(editor()).toBeNull();
    await pause();
    expect(clearSession).toHaveBeenCalledTimes(1);
    get.mockImplementation(answer);
    await relaunchAs("u1");
    expect(text()).toContain(BANNER);
  });

  it("is kept when the wipe fails half way", async () => {
    await openWindow();
    type("Two hours of work.");
    await pause();
    clearSession.mockImplementation(async () => {
      localStorage.clear();
      throw new Error("cache busy");
    });
    await sessionEndsByItself();
    await relaunchAs("u1");
    expect(text()).toContain(BANNER);
  });

  it("is all that is kept: everything else of the account still goes", async () => {
    localStorage.setItem("dosya_recent_searches", "tax 2025");
    localStorage.setItem("dosya_last_route", "/files?folder=private");
    await openWindow();
    type("Two hours of work.");
    await pause();
    await sessionEndsByItself();
    expect(stored()).toContain("Two hours of work.");
    expect(Object.keys(localStorage).filter((k) => !k.startsWith("dosya_text_draft:"))).toEqual([]);
  });

  it("is neither offered to the next person nor left in the storage for them to find", async () => {
    await openWindow();
    type("A private note.");
    await pause();
    await sessionEndsByItself();

    await relaunchAs("u2");
    expect(editor()!.value).toBe("Saved text.");
    expect(text()).not.toContain(BANNER);
    expect(stored()).not.toContain("A private note.");
  });

  it("is not the next person's either when the session ran out while the app was closed", async () => {
    // Nothing is wiped then: the app starts, finds no session and shows the sign-in page.
    localStorage.setItem("dosya_text_draft:ws1:f1:v3", JSON.stringify({ text: "A private note.", savedAt: Date.now(), by: "u1" }));
    signedIn = null;
    await openWindow();
    expect(clearSession).not.toHaveBeenCalled();

    await relaunchAs("u2");
    expect(editor()!.value).toBe("Saved text.");
    expect(text()).not.toContain(BANNER);
    expect(stored()).not.toContain("A private note.");
  });

  it("goes with a deliberate sign-out, because the editor has asked before", async () => {
    await openWindow();
    type("Given up.");
    await pause();
    // The editor is still there while the wipe runs.
    clearSession.mockImplementation(async () => {
      localStorage.clear();
      type("Given up. And a stray key");
      await pause();
      expect(stored()).toContain("And a stray key");
    });
    await act(async () => { await signOut(); });
    await settle();
    expect(stored()).toBe("");
    await relaunchAs("u1");
    expect(text()).not.toContain(BANNER);
  });

  it("goes with a deliberate sign-out even when the app notices the end of the session first", async () => {
    await openWindow();
    type("Given up.");
    await pause();
    post.mockImplementation(() => new Promise(() => {})); // the answer to Sign out is slow to come
    await act(async () => { void signOut(); });
    await sessionEndsByItself();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(stored()).toBe("");
  });
});

/** The browser's lock manager, exclusive locks only: one holder per name, the others wait in line. */
function fakeLocks() {
  const line = new Map<string, Promise<unknown>>();
  return {
    request(name: string, options: unknown, run: () => Promise<unknown>) {
      const turn = (line.get(name) ?? Promise.resolve()).then(run);
      line.set(name, turn.catch(() => {}));
      return turn;
    },
  };
}

// The main window, About and the mini player share one storage, and each finds
// out about the end of a session for itself.
describe("two windows that notice at the same time", () => {
  /** A wipe may empty the storage at any moment until it answers, and each answers when the test says so. */
  function slowWipes() {
    const running: (() => void)[] = [];
    clearSession.mockImplementation(() => {
      localStorage.clear();
      return new Promise<void>((resolve) => {
        running.push(() => { localStorage.clear(); resolve(); });
      });
    });
    return async (next: "shift" | "pop") => {
      for (let answer = running[next](); answer; answer = running[next]()) {
        await act(async () => { answer!(); });
        await settle();
      }
    };
  }

  beforeEach(() => {
    Object.defineProperty(navigator, "locks", { configurable: true, value: fakeLocks() });
  });
  afterEach(() => {
    delete (navigator as unknown as { locks?: unknown }).locks;
  });

  const orders = [["first", "shift"], ["last", "pop"]] as const;

  it.each(orders)("do not wipe what the other has just put back (the %s one answers first)", async (_which, next) => {
    await openWindow();
    await openWindow({ page: false });
    type("Two hours of work.");
    await pause();
    const answerAll = slowWipes();
    await sessionEndsByItself(); // both windows hear it
    await answerAll(next);
    expect(clearSession).toHaveBeenCalledTimes(2);
    await relaunchAs("u1");
    expect(text()).toContain(BANNER);
  });

  it.each(orders)("do not bring back what a deliberate sign-out removes (the %s one answers first)", async (_which, next) => {
    await openWindow();
    await openWindow({ page: false });
    type("Given up.");
    await pause();
    const answerAll = slowWipes();
    // Sign out ends the session on the server, which the other window notices.
    signedIn = null;
    let done!: Promise<void>;
    await act(async () => { sessionLoss.report(); done = signOut(); });
    await settle();
    await answerAll(next);
    await act(async () => { await done; });
    expect(stored()).toBe("");
  });

  it("a window that hangs does not hold up the sign-out", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // The runtime's own timer behind this is not one of the faked ones.
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const limit = new AbortController();
      setTimeout(() => limit.abort(), ms);
      return limit.signal;
    });
    try {
      // Somebody holds the lock and never lets go.
      Object.defineProperty(navigator, "locks", {
        configurable: true,
        value: {
          request: (_name: string, options: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
            options.signal?.addEventListener("abort", () => reject(options.signal!.reason));
          }),
        },
      });
      await act(async () => { const p = openWindow(); await vi.runAllTimersAsync(); await p; });
      let out = false;
      await act(async () => {
        void signOut().then(() => { out = true; });
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(out).toBe(true);
      expect(clearSession).toHaveBeenCalledTimes(1);
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });
});
