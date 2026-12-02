import { useEffect, useState } from "react";
import { MessageSquare, X } from "lucide-react";
import { toast } from "sonner";
import { Modal } from "./files/Modal";
import { ApiError } from "../lib/api-client";
import { useAuth } from "../lib/auth-context";
import { feedbackEnabled, sendFeedback, useFeedback, type FeedbackTopic } from "../lib/feedback";
import { useLocale, useT } from "../lib/i18n";

const BODY_MAX = 2000;
const COUNTER_FROM = 1800;
const TOPICS: FeedbackTopic[] = ["idea", "annoying", "love", "other"];

/**
 * Help > Send feedback…: an optional topic chip, one free-text box, Send. Mount
 * once in App; open it with openFeedback(). A refused send (rate limit, feedback
 * paused) keeps the text and says why inline. With the kill switch on
 * (features.feedback === false) it shows a short toast instead of the form.
 */
export function FeedbackDialog() {
  const t = useT();
  const { locale } = useLocale();
  const { user } = useAuth();
  const open = useFeedback((s) => s.open);
  const closeFeedback = useFeedback((s) => s.closeFeedback);
  const enabled = feedbackEnabled(user);

  const [topic, setTopic] = useState<FeedbackTopic | null>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Fresh on every open (adjusted during render: the repo's lint rules refuse setState in effects).
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) { setTopic(null); setText(""); setSending(false); setError(null); }
  }

  // Signed out or paused: say so and close, rather than offer a form that cannot send.
  useEffect(() => {
    if (!open || enabled) return;
    closeFeedback();
    if (user) toast.info(t("feedback.error.feedbackIsPaused"));
  }, [open, enabled, user, closeFeedback, t]);

  if (!open || !enabled) return null;

  const labels: Record<FeedbackTopic, string> = {
    idea: t("feedback.label.idea"),
    annoying: t("feedback.label.somethingsAnnoying"),
    love: t("feedback.label.loveIt"),
    other: t("feedback.label.other"),
  };

  const send = async () => {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    setError(null);
    try {
      await sendFeedback({ topic: topic ?? undefined, body, locale });
      closeFeedback();
      toast.success(t("feedback.success.thanksWeGotIt"));
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      setError(
        status === 429 ? t("feedback.error.tooManyMessages")
          : status === 503 ? t("feedback.error.feedbackIsPaused")
            : t("feedback.error.couldNotSendFeedback"),
      );
      setSending(false);
    }
  };

  return (
    <Modal onClose={() => { if (!sending) closeFeedback(); }} maxWidth={480}>
      <div role="dialog" aria-modal="true" aria-labelledby="feedback-title" className="space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--color-bg-secondary)]"><MessageSquare size={16} /></span>
            <div>
              <h2 id="feedback-title" className="text-base font-semibold">{t("feedback.heading.sendFeedback")}</h2>
              <p className="text-xs text-[var(--color-text-muted)]">{t("feedback.description.tellUsWhatsWorkingWhatIsntOrWhatYouWishDosyaDid")}</p>
            </div>
          </div>
          <button type="button" aria-label={t("common.close")} onClick={() => !sending && closeFeedback()} className="rounded-md p-1 hover:bg-[var(--color-bg-secondary)]"><X size={16} /></button>
        </div>

        <div role="group" aria-label={t("feedback.accessibility.topic")} className="flex flex-wrap gap-2">
          {TOPICS.map((id) => (
            <button
              key={id}
              type="button"
              aria-pressed={topic === id}
              onClick={() => setTopic(topic === id ? null : id)}
              className="rounded-full border px-3 py-1 text-sm transition-colors"
              style={topic === id
                ? { background: "var(--color-text)", color: "var(--color-bg)", borderColor: "var(--color-text)" }
                : { borderColor: "var(--color-border)" }}
            >
              {labels[id]}
            </button>
          ))}
        </div>

        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={t("feedback.placeholder.whatIsOnYourMind")}
          rows={5}
          maxLength={BODY_MAX}
          autoFocus
          aria-label={t("feedback.accessibility.yourFeedback")}
          className="w-full rounded-lg border bg-[var(--color-bg)] px-3 py-2 text-sm"
          style={{ borderColor: "var(--color-border)" }}
        />
        <div className="flex items-start justify-between gap-3 text-xs text-[var(--color-text-muted)]">
          <p>{t("feedback.description.pleaseDontIncludePersonalDetails")}</p>
          {text.length >= COUNTER_FROM && (
            <span data-testid="feedback-counter" className="shrink-0 tabular-nums">
              {t("feedback.label.charactersCount", { count: text.length, max: BODY_MAX })}
            </span>
          )}
        </div>
        {error && <p role="alert" className="text-sm text-[var(--color-danger)]">{error}</p>}

        <div className="flex justify-end gap-2">
          <button type="button" disabled={sending} onClick={closeFeedback} className="rounded-lg border px-4 py-2 text-sm font-medium disabled:opacity-60" style={{ borderColor: "var(--color-border)" }}>{t("common.cancel")}</button>
          <button
            type="button"
            onClick={send}
            disabled={sending || !text.trim()}
            className="rounded-lg px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)] disabled:opacity-60"
            style={{ background: "var(--color-primary)" }}
          >
            {sending ? t("common.status.sending") : t("feedback.action.send")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
