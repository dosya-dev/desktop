import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import {
  answerSurvey, feedbackEnabled, fetchSurvey, markShown, skipSurvey,
  type ClientSurvey, type SurveyAnswer,
} from "./feedback";
import { useAuth } from "./auth-context";
import { useLocale } from "./i18n";
import { useSyncStore, type SyncStatus } from "./sync-store";

const LAST_FETCH_KEY = "dosya.survey.lastFetch";
const FETCH_EVERY_MS = 6 * 60 * 60 * 1000;
const IDLE_MS = 20_000;

/** Dashboard and Files only: never sign-in, onboarding, vault unlock, the viewer or share pages. */
export const isMainScreen = (pathname: string) => pathname === "/dashboard" || pathname.startsWith("/files");

/**
 * The desktop has no global upload store (the Upload page keeps its queue in
 * local state, and that page is not a main screen anyway). What it does have
 * is the sync engine's status: a pair syncing for the first time (never synced
 * yet) or any file being uploaded counts as busy. Routine cycles on a synced pair
 * and downloads do not, or a user with a chatty sync would never see a survey.
 * Status not read yet counts as busy.
 */
export function syncBusy(status: SyncStatus | null): boolean {
  if (!status) return true;
  return status.pairs.some((p) => p.lastSyncedAt === null && p.status === "syncing")
    || status.activeTransfers.some((t) => t.direction === "upload");
}

const windowVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden";

function defaultStorage(): Storage | undefined {
  try { return window.localStorage; } catch { return undefined; }
}

export interface UseSurveyOptions {
  now?: () => number;
  idleMs?: number;
  storage?: Storage;
}

/**
 * Decides when to ask the API for a survey and when to show it. One request per
 * launch and at most every 6 h; the card appears after `idleMs` on a main screen
 * with no sync scan or upload running and the window in view, once per session.
 * The API's `shown` call has the last word: a false answer shows nothing.
 */
export function useSurvey({ now = Date.now, idleMs = IDLE_MS, storage }: UseSurveyOptions = {}) {
  const { pathname } = useLocation();
  const { locale } = useLocale();
  const { user } = useAuth();
  const enabled = feedbackEnabled(user);
  const busy = useSyncStore((s) => syncBusy(s.status));

  // The status store is ref-counted: take one subscription while this hook lives.
  useEffect(() => {
    if (!enabled) return;
    return useSyncStore.getState().init();
  }, [enabled]);

  const [visible, setVisible] = useState(windowVisible);
  const [pending, setPending] = useState<ClientSurvey | null>(null);
  const [shown, setShown] = useState<ClientSurvey | null>(null);
  const shownThisSession = useRef(false);
  const nowRef = useRef(now);
  const storageRef = useRef(storage);
  useEffect(() => { nowRef.current = now; storageRef.current = storage; });

  useEffect(() => {
    const onChange = () => setVisible(windowVisible());
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);

  // Fetch: on launch, and again when the window comes back after 6 h. The request
  // is never cancelled by a re-run: the result is kept and the show-gating below
  // decides when to render it. lastFetch is stamped only after a response, so a
  // lost request is retried.
  const mounted = useRef(false);
  const inFlight = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (!enabled || !visible || pending || shownThisSession.current || inFlight.current) return;
    const store = storageRef.current ?? defaultStorage();
    try {
      const last = Number(store?.getItem(LAST_FETCH_KEY));
      if (last && nowRef.current() - last < FETCH_EVERY_MS) return;
    } catch { /* storage blocked: fall through and ask */ }
    inFlight.current = true;
    fetchSurvey(locale)
      .then((s) => {
        try { store?.setItem(LAST_FETCH_KEY, String(nowRef.current())); } catch { /* optional */ }
        if (mounted.current && s) setPending(s);
      })
      .catch(() => { /* optional */ })
      .finally(() => { inFlight.current = false; });
  }, [enabled, visible, pending, locale]);

  // Idle wait: restarts on route change, sync activity or the window being hidden.
  const onMain = isMainScreen(pathname);
  useEffect(() => {
    if (!pending || shownThisSession.current || !onMain || busy || !visible) return;
    const timer = setTimeout(async () => {
      shownThisSession.current = true;
      let ok = false;
      try { ok = await markShown(pending.id); } catch { /* treat as not shown */ }
      setPending(null);
      if (ok) setShown(pending);
    }, idleMs);
    return () => clearTimeout(timer);
  }, [pending, onMain, busy, visible, idleMs]);

  const onAnswer = useCallback(async (answers: SurveyAnswer[]) => {
    if (!shown) return;
    const id = shown.id;
    setShown(null);
    try { await answerSurvey(id, answers); } catch { /* best effort: the card is already gone */ }
  }, [shown]);

  /** Skip, optionally keeping what was already answered (earlier questions of a multi-question survey). */
  const onSkip = useCallback(async (answers: SurveyAnswer[] = []) => {
    if (!shown) return;
    const id = shown.id;
    setShown(null);
    if (answers.length) { try { await answerSurvey(id, answers); } catch { /* best effort */ } }
    try { await skipSurvey(id); } catch { /* best effort */ }
  }, [shown]);

  return { survey: shown && onMain ? shown : null, onAnswer, onSkip, onClose: onSkip };
}
