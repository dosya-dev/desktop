import { create } from "zustand";
import { api } from "./api-client";

// Typed wrappers over /api/feedback/*, plus the Help > Send feedback open state.
// Nothing here reaches analytics or Sentry: what people type stays between them
// and us.

export type FeedbackTopic = "idea" | "annoying" | "love" | "other";
export type ExitContext = "cancel" | "cancel_trial" | "delete_account";
export type ExitReason = "too_expensive" | "too_slow" | "missing_feature" | "switching" | "not_using" | "other";

export interface ClientQuestion {
  id: string;
  type: "score" | "choice" | "text";
  prompt: string;
  options?: { id: string; label: string }[];
  allow_other?: boolean;
}

export interface ClientSurvey {
  id: string;
  questions: ClientQuestion[];
}

export interface SurveyAnswer {
  question_id: string;
  score?: number;
  choice?: string;
  text?: string;
}

const PLATFORM = "desktop";

// The same version string a bug report carries (lib/bug-report.ts reads it from
// main's diagnostics info). Cached: it cannot change while the app runs.
let versionPromise: Promise<string> | null = null;
function appVersion(): Promise<string> {
  versionPromise ??= window.electronAPI.getDiagnosticsInfo().then((i) => i.version || "unknown", () => "unknown");
  return versionPromise;
}

/** Rejects with ApiError: 400, 429 (rate limit) or 503 (feedback paused). */
export async function sendFeedback(input: { topic?: FeedbackTopic; body: string; locale: string }): Promise<void> {
  await api.post("/api/feedback", { ...input, platform: PLATFORM, app_version: await appVersion() });
}

/** Fire and forget: a failed exit note must never get in the way of the delete. */
export function sendExitReason(input: { context: ExitContext; reason: ExitReason; detail?: string }): void {
  void (async () => {
    try {
      await api.post("/api/feedback/exit", { ...input, platform: PLATFORM, app_version: await appVersion() });
    } catch { /* optional */ }
  })();
}

export async function fetchSurvey(locale?: string): Promise<ClientSurvey | null> {
  const q = new URLSearchParams({ platform: PLATFORM });
  if (locale) q.set("locale", locale);
  const res = await api.get<{ ok: boolean; survey: ClientSurvey | null }>(`/api/feedback/survey?${q}`);
  return res.survey ?? null;
}

export async function markShown(id: string): Promise<boolean> {
  const res = await api.post<{ ok: boolean }>(`/api/feedback/survey/${encodeURIComponent(id)}/shown`, { platform: PLATFORM });
  return res.ok === true;
}

export async function answerSurvey(id: string, answers: SurveyAnswer[]): Promise<void> {
  await api.post(`/api/feedback/survey/${encodeURIComponent(id)}/answer`, { answers });
}

export async function skipSurvey(id: string): Promise<void> {
  await api.post(`/api/feedback/survey/${encodeURIComponent(id)}/skip`, {});
}

interface FeedbackState {
  open: boolean;
  openFeedback: () => void;
  closeFeedback: () => void;
}

export const useFeedback = create<FeedbackState>((set) => ({
  open: false,
  openFeedback: () => set({ open: true }),
  closeFeedback: () => set({ open: false }),
}));

export function openFeedback(): void {
  useFeedback.getState().openFeedback();
}

/** `user.features.feedback === false` is the admin kill switch: no dialog, no survey requests. */
export function feedbackEnabled(user: unknown): boolean {
  const u = user as { features?: { feedback?: unknown } } | null;
  return !!u && u.features?.feedback !== false;
}
