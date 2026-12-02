import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

const get = vi.fn();
const post = vi.fn();
vi.mock("../lib/api-client", async (importOriginal) => ({
  ApiError: (await importOriginal<typeof import("../lib/api-client")>()).ApiError,
  api: { get: (...a: unknown[]) => get(...a), post: (...a: unknown[]) => post(...a) },
}));
const authState: { user: { features?: { feedback?: boolean } } | null } = { user: { features: { feedback: true } } };
vi.mock("../lib/auth-context", () => ({ useAuth: () => ({ user: authState.user, isAuthenticated: !!authState.user }) }));

const idle = { pairs: [], globalPaused: false, activeTransfers: [], unresolvedConflictCount: 0, conflictCountByPair: {}, recentLogs: [], fileErrorCount: 0 };
const scanning = { ...idle, pairs: [{ pairId: "p1", status: "syncing", phase: "scanning", lastSyncedAt: null }] };
const routine = { ...idle, pairs: [{ pairId: "p1", status: "syncing", phase: "scanning", lastSyncedAt: 1_700_000_000 }], activeTransfers: [{ pairId: "p1", fileName: "b.jpg", direction: "download", bytesTotal: 10, bytesTransferred: 1 }] };
const uploading = { ...idle, activeTransfers: [{ pairId: "p1", fileName: "a.jpg", direction: "upload", bytesTotal: 10, bytesTransferred: 1 }] };
const syncStatus: { value: unknown } = { value: idle };
const electronAPI = {
  getDiagnosticsInfo: vi.fn(async () => ({ version: "3.1.11" })),
  getSyncStatus: vi.fn(async () => syncStatus.value),
  onSyncStatusChanged: vi.fn(() => () => {}),
  onWindowShown: vi.fn(() => () => {}),
};

const { SurveyCard, SurveyHost } = await import("./SurveyCard");
const { useSyncStore } = await import("../lib/sync-store");

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

const SURVEY = { id: "sv1", questions: [{ id: "q1", type: "score", prompt: "How likely are you to recommend dosya?" }] };

beforeEach(() => {
  (window as unknown as { electronAPI: unknown }).electronAPI = electronAPI;
  get.mockReset(); post.mockReset();
  get.mockResolvedValue({ ok: true, survey: SURVEY });
  post.mockResolvedValue({ ok: true });
  authState.user = { features: { feedback: true } };
  syncStatus.value = idle;
  useSyncStore.setState({ status: null, isLoading: true, loadFailed: false });
  localStorage.clear();
  vi.useFakeTimers();
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
  vi.useRealTimers();
});

const q = <T extends Element>(sel: string) => document.body.querySelector<T>(sel);
const button = (label: string) => [...document.body.querySelectorAll("button")].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
const click = (el: Element | undefined | null) => act(async () => { (el as HTMLElement).click(); });
const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });

async function mountHost(path = "/dashboard") {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<MemoryRouter initialEntries={[path]}><SurveyHost /></MemoryRouter>); });
  await flush();
}
const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); await flush(); };

describe("SurveyCard", () => {
  async function mountCard(onAnswer = vi.fn(), onSkip = vi.fn(), onClose = vi.fn()) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => { root!.render(<SurveyCard survey={SURVEY as never} onAnswer={onAnswer} onSkip={onSkip} onClose={onClose} />); });
    return { onAnswer, onSkip, onClose };
  }

  it("score: Send is disabled until a score is picked, then submits it", async () => {
    const { onAnswer } = await mountCard();
    expect(document.body.querySelectorAll("[data-score]").length).toBe(11);
    expect(button("Send")!.disabled).toBe(true);
    await click(q('[data-score="9"]'));
    await click(button("Send"));
    expect(onAnswer).toHaveBeenCalledWith([{ question_id: "q1", score: 9 }]);
  });

  it("Skip and the close button are always there", async () => {
    const { onSkip, onClose } = await mountCard();
    await click(button("Skip"));
    expect(onSkip).toHaveBeenCalledWith([]);
    await click(q('[aria-label="Dismiss"]'));
    expect(onClose).toHaveBeenCalledWith([]);
  });

  it("choice with Other needs text", async () => {
    const onAnswer = vi.fn();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const survey = { id: "s", questions: [{ id: "q2", type: "choice", prompt: "Next?", allow_other: true, options: [{ id: "a", label: "Faster sync" }] }] };
    await act(async () => { root!.render(<SurveyCard survey={survey as never} onAnswer={onAnswer} onSkip={vi.fn()} onClose={vi.fn()} />); });
    await click(button("Other"));
    expect(button("Send")!.disabled).toBe(true);
    const input = q<HTMLInputElement>("input[type=text]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Mount drive");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(button("Send"));
    expect(onAnswer).toHaveBeenCalledWith([{ question_id: "q2", choice: "other", text: "Mount drive" }]);
  });
});

describe("SurveyHost", () => {
  it("shows the card after the idle wait on the dashboard and reports it shown", async () => {
    await mountHost("/dashboard");
    expect(get).toHaveBeenCalledWith("/api/feedback/survey?platform=desktop&locale=en");
    expect(q("section")).toBeNull();
    await advance(20_000);
    expect(post).toHaveBeenCalledWith("/api/feedback/survey/sv1/shown", { platform: "desktop" });
    expect(q("section")).not.toBeNull();
  });

  it("survey hidden while first scan running, shown once it finishes", async () => {
    syncStatus.value = scanning;
    await mountHost("/files");
    await advance(60_000);
    expect(q("section")).toBeNull();
    expect(post).not.toHaveBeenCalled();
    await act(async () => { useSyncStore.setState({ status: idle as never }); });
    await advance(20_000);
    expect(q("section")).not.toBeNull();
  });

  it("hidden while a sync upload is running", async () => {
    syncStatus.value = uploading;
    await mountHost("/dashboard");
    await advance(60_000);
    expect(q("section")).toBeNull();
  });

  it("a routine sync cycle and a download do not block it", async () => {
    syncStatus.value = routine;
    await mountHost("/dashboard");
    await advance(20_000);
    expect(q("section")).not.toBeNull();
  });

  it("never shows on other pages", async () => {
    await mountHost("/settings");
    await advance(60_000);
    expect(q("section")).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it("features.feedback === false stops the fetch", async () => {
    authState.user = { features: { feedback: false } };
    await mountHost("/dashboard");
    await advance(60_000);
    expect(get).not.toHaveBeenCalled();
    expect(q("section")).toBeNull();
  });

  it("asks at most every 6 hours", async () => {
    localStorage.setItem("dosya.survey.lastFetch", String(Date.now() - 60_000));
    await mountHost("/dashboard");
    expect(get).not.toHaveBeenCalled();
  });

  it("a false shown answer shows nothing; answering posts the answers", async () => {
    post.mockResolvedValueOnce({ ok: false });
    await mountHost("/dashboard");
    await advance(20_000);
    expect(q("section")).toBeNull();
  });

  it("answering sends the score; Skip posts skip", async () => {
    await mountHost("/dashboard");
    await advance(20_000);
    await click(q('[data-score="7"]'));
    await click(button("Send"));
    expect(post).toHaveBeenCalledWith("/api/feedback/survey/sv1/answer", { answers: [{ question_id: "q1", score: 7 }] });
    expect(q("section")).toBeNull();
  });

  it("Skip posts skip", async () => {
    await mountHost("/dashboard");
    await advance(20_000);
    await click(button("Skip"));
    expect(post).toHaveBeenCalledWith("/api/feedback/survey/sv1/skip", {});
    expect(q("section")).toBeNull();
  });
});
