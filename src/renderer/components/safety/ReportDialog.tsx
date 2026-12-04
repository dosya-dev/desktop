import { useId, useRef, useState } from "react";
import { Flag, X } from "lucide-react";
import { toast } from "sonner";
import { Modal } from "@/components/files/Modal";
import { useT } from "@/lib/i18n";
import { richText } from "@/lib/rich-text";
import { Bdi, autoDir } from "@/lib/bidi-ui";
import { ApiError } from "@/lib/api-client";
import {
  REPORT_DETAILS_MAX, REPORT_REASONS, REPORT_REASON_LABEL, submitReport,
  type ReportReason, type ReportTarget,
} from "@/lib/safety-api";
import { useDialogFocus } from "./use-dialog-focus";

/**
 * "Report" for a file, folder, comment or received share (App Review
 * Guideline 1.2). One reason from the API's fixed list, optional details,
 * Submit. The report goes to the team's abuse queue; the person reported is
 * never told who sent it.
 */
export function ReportDialog({ target, onClose }: { target: ReportTarget; onClose: () => void }) {
  const t = useT();
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const [reason, setReason] = useState<ReportReason | null>(null);
  const [details, setDetails] = useState("");
  const [sending, setSending] = useState(false);
  useDialogFocus(panel, onClose);

  const submit = async () => {
    if (!reason || sending) return;
    setSending(true);
    try {
      await submitReport(target, reason, details);
      toast.success(t("safety.label.thanksForReportingOurTeamWillReviewIt"));
      onClose();
    } catch (e) {
      setSending(false);
      toast.error(e instanceof ApiError ? autoDir(e.message) : t("safety.error.weCouldNotSendYourReportPleaseTryAgain"));
    }
  };

  const titleId = `${id}-title`;
  const descId = `${id}-description`;
  return (
    <Modal onClose={onClose} maxWidth={460}>
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        data-testid="report-dialog"
      >
        <form
          onSubmit={(e) => { e.preventDefault(); void submit(); }}
          className="space-y-4"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--color-danger)]/10">
                <Flag size={16} className="text-[var(--color-danger)]" />
              </div>
              <div className="min-w-0">
                <h2 id={titleId} className="text-lg font-semibold text-[var(--color-text)]">{t("safety.heading.reportContent")}</h2>
                <p id={descId} className="mt-0.5 line-clamp-3 text-sm text-[var(--color-text-secondary)]">
                  {richText(t, "safety.description.youAreReportingNameWeReviewEveryReport", {}, {
                    name: <strong className="font-semibold text-[var(--color-text)]"><Bdi>{target.name}</Bdi></strong>,
                  })}
                </p>
              </div>
            </div>
            <button
              type="button"
              aria-label={t("common.close")}
              onClick={onClose}
              className="shrink-0 rounded-md p-1 text-[var(--color-text-muted)] hover:bg-[var(--color-bg-secondary)]"
            >
              <X size={16} />
            </button>
          </div>

          <fieldset>
            <legend className="mb-2 text-sm font-medium text-[var(--color-text)]">{t("safety.label.whyAreYouReportingThis")}</legend>
            <div className="max-h-64 space-y-0.5 overflow-y-auto">
              {REPORT_REASONS.map((r) => (
                <label
                  key={r}
                  className="flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm hover:bg-[var(--color-bg-secondary)]"
                >
                  <input
                    type="radio"
                    name={`${id}-reason`}
                    value={r}
                    checked={reason === r}
                    onChange={() => setReason(r)}
                    data-testid={`report-reason-${r}`}
                    className="accent-[var(--color-primary)]"
                  />
                  {t(REPORT_REASON_LABEL[r])}
                </label>
              ))}
            </div>
          </fieldset>

          <div>
            <label htmlFor={`${id}-details`} className="mb-1 block text-sm font-medium text-[var(--color-text)]">
              {t("safety.label.detailsOptional")}
            </label>
            <textarea
              id={`${id}-details`}
              data-testid="report-details"
              value={details}
              onChange={(e) => setDetails(e.target.value.slice(0, REPORT_DETAILS_MAX))}
              maxLength={REPORT_DETAILS_MAX}
              rows={3}
              placeholder={t("safety.placeholder.anythingThatHelpsUsUnderstandTheProblem")}
              className="w-full resize-none rounded-lg border bg-transparent px-3 py-2 text-sm outline-none focus:border-[var(--color-primary)]"
              style={{ borderColor: "var(--color-border)" }}
            />
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border px-4 py-2 text-sm text-[var(--color-text)] hover:bg-[var(--color-bg-secondary)] focus:border-[var(--color-primary)] focus:outline-none focus:ring-1 focus:ring-[var(--color-primary)]"
              style={{ borderColor: "var(--color-border)" }}
            >
              {t("common.cancel")}
            </button>
            <button
              type="submit"
              data-testid="report-submit"
              disabled={!reason || sending}
              className="rounded-lg bg-[var(--color-primary)] px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)] hover:bg-[var(--color-primary-hover)] focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)]/40 disabled:opacity-50"
            >
              {sending ? t("common.status.sending") : t("safety.action.submitReport")}
            </button>
          </div>
        </form>
      </div>
    </Modal>
  );
}
