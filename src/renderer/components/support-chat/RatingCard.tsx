import { useRef, useState } from "react";
import { Star } from "lucide-react";
import { useT } from "@/lib/i18n";
import type { Rating } from "@/lib/support-chat/types";

const MAX_COMMENT = 500;

/**
 * A one-line "how was it" ask under an ended conversation: stars and Skip.
 * Picking stars opens "was it solved" and an optional note. A saved rating
 * shows as a short thanks line; an unrated conversation past the 7-day window
 * shows nothing. Port of the web rating card.
 */
export function RatingCard({ name, rating, closed, onRate, onSkip }: {
  name: string | null;
  rating: Rating | null;
  closed: boolean;
  onRate: (stars: number, solved: boolean, comment: string) => Promise<void>;
  /** Hides the ask for this conversation (the active one only). */
  onSkip?: () => void;
}) {
  const t = useT();
  const [stars, setStars] = useState(0);
  const [solved, setSolved] = useState<boolean | null>(null);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const starLabel = (n: number) => t("support-chat.label.starsOutOfFive", { count: n });
  const starClass = (on: boolean) => (on ? "fill-amber-400 text-amber-400" : "text-[var(--color-text-muted)]");

  if (rating) {
    return (
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--color-text-muted)]">
        <span className="flex items-center gap-0.5" role="img" aria-label={starLabel(rating.stars)}>
          {[1, 2, 3, 4, 5].map((n) => <Star key={n} size={14} aria-hidden="true" className={starClass(n <= rating.stars)} />)}
        </span>
        <span>{rating.solved ? t("support-chat.label.solved") : t("support-chat.label.notSolved")}</span>
        <span>{t("support-chat.feedback.thanksForYourFeedback")}</span>
      </div>
    );
  }
  if (closed) return null;

  const heading = name ? t("support-chat.heading.howWasYourChatWithName", { name }) : t("support-chat.heading.howWasYourChat");

  const move = (to: number) => {
    const next = Math.min(5, Math.max(1, to));
    setStars(next);
    refs.current[next - 1]?.focus();
  };
  const onKey = (e: React.KeyboardEvent, n: number) => {
    const rtl = getComputedStyle(e.currentTarget).direction === "rtl";
    if (e.key === "ArrowRight") { e.preventDefault(); move(n + (rtl ? -1 : 1)); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); move(n + (rtl ? 1 : -1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); move(n + 1); }
    else if (e.key === "ArrowDown") { e.preventDefault(); move(n - 1); }
  };
  const submit = async () => {
    if (!stars || solved === null || busy) return;
    setBusy(true);
    try { await onRate(stars, solved, comment); } finally { setBusy(false); }
  };
  const pill = (active: boolean) =>
    `rounded-full border px-3 py-1 text-xs ${active ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-[var(--color-primary-fg)]" : "hover:bg-[var(--color-bg-secondary)]"}`;

  return (
    <div className="flex flex-col gap-2 text-sm">
      <div className="flex items-center gap-2">
        <p className="min-w-0 flex-1 truncate text-xs font-medium">{heading}</p>
        <div role="radiogroup" aria-label={heading} className="flex shrink-0 items-center">
          {[1, 2, 3, 4, 5].map((n) => (
            <button
              key={n}
              ref={(el) => { refs.current[n - 1] = el; }}
              type="button"
              role="radio"
              aria-checked={stars === n}
              aria-label={starLabel(n)}
              tabIndex={stars === n || (stars === 0 && n === 1) ? 0 : -1}
              className="rounded p-0.5"
              onClick={() => setStars(n)}
              onKeyDown={(e) => onKey(e, n)}
            >
              <Star size={18} aria-hidden="true" className={starClass(n <= stars)} />
            </button>
          ))}
        </div>
        {onSkip && (
          <button type="button" className="shrink-0 rounded px-1 text-xs text-[var(--color-text-muted)] hover:text-[var(--color-text)]" onClick={onSkip}>
            {t("support-chat.action.skip")}
          </button>
        )}
      </div>
      {stars > 0 && (
        <>
          <div className="flex items-center gap-2">
            <p className="flex-1 text-xs text-[var(--color-text-muted)]">{t("support-chat.label.wasYourIssueSolved")}</p>
            <button type="button" aria-pressed={solved === true} className={pill(solved === true)} onClick={() => setSolved(true)}>{t("common.yes")}</button>
            <button type="button" aria-pressed={solved === false} className={pill(solved === false)} onClick={() => setSolved(false)}>{t("common.no")}</button>
          </div>
          <textarea
            value={comment}
            maxLength={MAX_COMMENT}
            rows={2}
            placeholder={t("support-chat.placeholder.anythingElseOptional")}
            aria-label={t("support-chat.placeholder.anythingElseOptional")}
            className="min-h-12 resize-none rounded-lg border bg-[var(--color-bg)] px-3 py-2 text-sm outline-none focus:border-[var(--color-primary)]"
            style={{ borderColor: "var(--color-border)" }}
            onChange={(e) => setComment(e.target.value)}
          />
          <button
            type="button"
            className="self-end rounded-lg bg-[var(--color-primary)] px-3 py-1.5 text-xs font-medium text-[var(--color-primary-fg)] hover:bg-[var(--color-primary-hover)] disabled:opacity-50"
            disabled={solved === null || busy}
            onClick={() => void submit()}
          >
            {t("support-chat.action.sendRating")}
          </button>
        </>
      )}
    </div>
  );
}
