import { useState } from "react";
import type { ExitReason } from "../lib/feedback";
import { useT } from "../lib/i18n";

const DETAIL_MAX = 2000;
const REASONS: ExitReason[] = ["too_expensive", "too_slow", "missing_feature", "switching", "not_using", "other"];

export interface ExitReasonAnswer { reason: ExitReason; detail?: string }

/**
 * Optional "what's the main reason?" step shown before the account delete's
 * confirmation. `onContinue(null)` means Skip. Skip is always enabled and
 * nothing here waits on the network: this only collects the answer, the caller
 * sends it after the delete has succeeded.
 */
export function ExitReasonStep({ onContinue, continueLabel, busy = false, onCancel }: {
  onContinue: (answer: ExitReasonAnswer | null) => void;
  continueLabel: string;
  /** The caller is already working (e.g. sending a code): Skip and Continue are disabled. */
  busy?: boolean;
  /** Shows a Cancel that leaves the flow without doing anything. */
  onCancel?: () => void;
}) {
  const t = useT();
  const [reason, setReason] = useState<ExitReason | null>(null);
  const [detail, setDetail] = useState("");

  const labels: Record<ExitReason, string> = {
    too_expensive: t("feedback.label.tooExpensive"),
    too_slow: t("feedback.label.tooSlow"),
    missing_feature: t("feedback.label.missingAFeatureINeed"),
    switching: t("feedback.label.movingToAnotherService"),
    not_using: t("feedback.label.iDontUseItEnough"),
    other: t("feedback.label.other"),
  };
  const title = t("feedback.heading.beforeYouGoWhatsTheMainReason");

  // Picking Other asks what it was, so an Other with no words is less likely. Still optional.
  const detailLabel = reason === "other" ? t("feedback.label.whatWasItOptional") : t("feedback.label.anythingElseOptional");

  const submit = () => {
    if (!reason || busy) return;
    const text = detail.trim();
    onContinue(text ? { reason, detail: text } : { reason });
  };

  return (
    <div className="space-y-4">
      <div>
        <p className="text-sm font-medium">{title}</p>
        <p className="mt-0.5 text-xs text-[var(--color-text-muted)]">{t("feedback.description.optionalItHelpsUsFixTheRightThing")}</p>
      </div>

      <div role="radiogroup" aria-label={title} className="space-y-2">
        {REASONS.map((id) => (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={reason === id}
            onClick={() => setReason(id)}
            className="flex w-full items-center gap-2.5 rounded-lg border px-3 py-2 text-start text-sm transition-colors hover:bg-[var(--color-bg-secondary)]"
            style={{ borderColor: reason === id ? "var(--color-text)" : "var(--color-border)" }}
          >
            <span
              aria-hidden
              className="size-4 shrink-0 rounded-full border"
              style={reason === id ? { borderWidth: 4, borderColor: "var(--color-text)" } : { borderColor: "var(--color-border)" }}
            />
            {labels[id]}
          </button>
        ))}
      </div>

      <div className="space-y-1.5">
        <label className="text-xs font-medium" htmlFor="exit-reason-detail">{detailLabel}</label>
        <textarea
          id="exit-reason-detail"
          value={detail}
          onChange={(e) => setDetail(e.target.value)}
          rows={2}
          maxLength={DETAIL_MAX}
          className="w-full rounded-lg border bg-[var(--color-bg)] px-3 py-2 text-sm"
          style={{ borderColor: "var(--color-border)" }}
        />
        <p className="text-xs text-[var(--color-text-muted)]">{t("feedback.description.pleaseDontIncludePersonalDetails")}</p>
      </div>

      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-4">
          {onCancel ? (
            <button type="button" onClick={onCancel} data-testid="exit-reason-cancel" className="text-sm text-[var(--color-text-muted)] underline underline-offset-4 hover:text-[var(--color-text)]">
              {t("common.cancel")}
            </button>
          ) : null}
          <button type="button" onClick={() => onContinue(null)} disabled={busy} className="text-sm text-[var(--color-text-muted)] underline underline-offset-4 hover:text-[var(--color-text)] disabled:opacity-50">
            {t("feedback.action.skip")}
          </button>
        </div>
        <button
          type="button"
          onClick={submit}
          disabled={!reason || busy}
          className="rounded-lg border px-4 py-2 text-sm font-medium disabled:opacity-60"
          style={{ borderColor: "var(--color-border)" }}
        >
          {continueLabel}
        </button>
      </div>
    </div>
  );
}
