import { useState } from "react";
import { MessageSquare, X } from "lucide-react";
import type { ClientQuestion, ClientSurvey, SurveyAnswer } from "../lib/feedback";
import { useSurvey } from "../lib/use-survey";
import { useT } from "../lib/i18n";

const TEXT_MAX = 2000;
const SCORES = Array.from({ length: 11 }, (_, i) => i);

type Draft = { score?: number; choice?: string; other?: string; text?: string };

function toAnswer(q: ClientQuestion, d: Draft): SurveyAnswer | null {
  if (q.type === "score") return d.score === undefined ? null : { question_id: q.id, score: d.score };
  if (q.type === "choice") {
    if (!d.choice) return null;
    if (d.choice === "other") {
      const text = d.other?.trim();
      return text ? { question_id: q.id, choice: "other", text } : null;
    }
    return { question_id: q.id, choice: d.choice };
  }
  const text = d.text?.trim();
  return text ? { question_id: q.id, text } : null;
}

interface Props {
  survey: ClientSurvey;
  onAnswer: (answers: SurveyAnswer[]) => void;
  onSkip: (answers: SurveyAnswer[]) => void;
  onClose: (answers: SurveyAnswer[]) => void;
}

/**
 * Bottom-end survey card. Never blocks anything: Skip and the close button are
 * always there. Answers are kept until the last question, then sent together;
 * skipping part-way sends what was already answered first.
 */
export function SurveyCard({ survey, onAnswer, onSkip, onClose }: Props) {
  const t = useT();
  const [index, setIndex] = useState(0);
  const [done, setDone] = useState<SurveyAnswer[]>([]);
  const [draft, setDraft] = useState<Draft>({});

  const total = survey.questions.length;
  const q = survey.questions[index];
  if (!q) return null;
  const current = toAnswer(q, draft);
  const last = index === total - 1;

  const advance = () => {
    if (!current) return;
    const all = [...done, current];
    if (last) { onAnswer(all); return; }
    setDone(all);
    setDraft({});
    setIndex(index + 1);
  };

  const fieldClass = "w-full rounded-lg border bg-[var(--color-bg)] px-3 py-2 text-sm";
  const fieldStyle = { borderColor: "var(--color-border)" };
  const progress = t("feedback.label.questionProgress", { current: index + 1, total });

  return (
    <section
      aria-label={t("feedback.label.quickQuestion")}
      className="fixed bottom-4 end-4 z-40 w-[min(330px,calc(100vw-2rem))] rounded-2xl border bg-[var(--color-bg)] p-4 shadow-xl"
      style={{ borderColor: "var(--color-border)" }}
    >
      <div className="flex items-center justify-between text-xs text-[var(--color-text-muted)]">
        <span className="flex items-center gap-1.5 font-semibold text-[var(--color-primary-text)]">
          <MessageSquare size={14} aria-hidden="true" />
          {t("feedback.label.quickQuestion")}
        </span>
        <span className="flex items-center gap-2.5">
          {total > 1 && (
            <>
              <span className="flex gap-1" aria-hidden="true">
                {survey.questions.map((sq, i) => (
                  <i key={sq.id} className="block h-1 w-4 rounded-full" style={{ background: i <= index ? "var(--color-primary)" : "var(--color-border)" }} />
                ))}
              </span>
              <span>{progress}</span>
            </>
          )}
          <button
            type="button"
            aria-label={t("feedback.accessibility.dismiss")}
            onClick={() => onClose(done)}
            className="rounded p-0.5 hover:text-[var(--color-text)]"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </span>
      </div>

      <h4 className="mt-2.5 text-[15px] font-semibold leading-snug">{q.prompt}</h4>

      <div className="mt-3">
        {q.type === "score" && (
          <>
            <div role="group" aria-label={t("feedback.accessibility.score")} className="grid grid-cols-11 gap-1">
              {SCORES.map((n) => (
                <button
                  key={n}
                  type="button"
                  data-score={n}
                  aria-pressed={draft.score === n}
                  onClick={() => setDraft({ score: n })}
                  className="rounded-md border py-1.5 text-xs font-medium tabular-nums transition-colors"
                  style={draft.score === n
                    ? { background: "var(--color-primary)", color: "var(--color-primary-fg)", borderColor: "var(--color-primary)" }
                    : { borderColor: "var(--color-border)" }}
                >
                  {n}
                </button>
              ))}
            </div>
            <div className="mt-1.5 flex justify-between text-[11px] text-[var(--color-text-muted)]">
              <span>{t("feedback.label.notLikely")}</span>
              <span>{t("feedback.label.veryLikely")}</span>
            </div>
          </>
        )}

        {q.type === "choice" && (
          <div role="radiogroup" aria-label={q.prompt} className="space-y-1.5">
            {(q.options ?? []).map((o) => (
              <ChoiceRow key={o.id} label={o.label} selected={draft.choice === o.id} onSelect={() => setDraft({ choice: o.id })} />
            ))}
            {q.allow_other && (
              <>
                <ChoiceRow label={t("feedback.label.other")} selected={draft.choice === "other"} onSelect={() => setDraft({ choice: "other", other: draft.other })} />
                {draft.choice === "other" && (
                  <input
                    type="text"
                    autoFocus
                    maxLength={TEXT_MAX}
                    value={draft.other ?? ""}
                    onChange={(e) => setDraft({ choice: "other", other: e.target.value })}
                    aria-label={t("feedback.label.other")}
                    className={fieldClass}
                    style={fieldStyle}
                  />
                )}
              </>
            )}
          </div>
        )}

        {q.type === "text" && (
          <textarea
            value={draft.text ?? ""}
            onChange={(e) => setDraft({ text: e.target.value })}
            placeholder={t("feedback.placeholder.whatIsOnYourMind")}
            rows={3}
            maxLength={TEXT_MAX}
            aria-label={q.prompt}
            className={fieldClass}
            style={fieldStyle}
          />
        )}

        {(q.type === "text" || (q.type === "choice" && draft.choice === "other")) && (
          <p className="mt-1.5 text-xs text-[var(--color-text-muted)]">{t("feedback.description.pleaseDontIncludePersonalDetails")}</p>
        )}
      </div>

      <div className="mt-3.5 flex items-center justify-between">
        <button
          type="button"
          onClick={() => onSkip(done)}
          className="text-[13px] font-medium text-[var(--color-text-muted)] underline underline-offset-4 hover:text-[var(--color-text)]"
        >
          {t("feedback.action.skip")}
        </button>
        <button
          type="button"
          disabled={!current}
          onClick={advance}
          className="rounded-lg px-3 py-1.5 text-sm font-medium text-[var(--color-primary-fg)] disabled:opacity-60"
          style={{ background: "var(--color-primary)" }}
        >
          {last ? t("feedback.action.send") : t("feedback.action.next")}
        </button>
      </div>
    </section>
  );
}

function ChoiceRow({ label, selected, onSelect }: { label: string; selected: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      className="flex w-full items-center gap-2.5 rounded-lg border px-3 py-2 text-start text-[13px] transition-colors hover:bg-[var(--color-bg-secondary)]"
      style={{ borderColor: selected ? "var(--color-primary)" : "var(--color-border)", fontWeight: selected ? 600 : undefined }}
    >
      <span
        className="size-[15px] shrink-0 rounded-full border-[1.5px]"
        style={selected ? { borderWidth: 4.5, borderColor: "var(--color-primary)" } : { borderColor: "var(--color-text-muted)" }}
        aria-hidden="true"
      />
      <span>{label}</span>
    </button>
  );
}

/** Mounted once inside the router and auth providers; renders the card when the hook says it is time. */
export function SurveyHost() {
  const { survey, onAnswer, onSkip, onClose } = useSurvey();
  if (!survey) return null;
  return <SurveyCard key={survey.id} survey={survey} onAnswer={onAnswer} onSkip={onSkip} onClose={onClose} />;
}
