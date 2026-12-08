// The pill row under a tab's title (Photos filters, Archive kinds). Same
// look as the kind chips on the Albums tab.
import type { MessageKey } from "../../../i18n/keys";
import { useT } from "@/lib/i18n";

export function AlbumChips<T extends string>({ chips, value, onChange, label, dataAttr }: {
  chips: { id: T; labelKey: MessageKey }[];
  value: T;
  onChange: (id: T) => void;
  label: string;
  dataAttr: `data-${string}`;
}) {
  const t = useT();
  return (
    <div role="group" aria-label={label} className="flex gap-1.5 overflow-x-auto">
      {chips.map((c) => {
        const on = c.id === value;
        return (
          <button
            key={c.id}
            type="button"
            aria-pressed={on}
            {...{ [dataAttr]: c.id }}
            onClick={() => onChange(c.id)}
            className={`inline-flex h-[30px] shrink-0 items-center rounded-full px-3 text-[13px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-[var(--color-primary)] ${
              on
                ? "bg-[var(--color-text)] text-[var(--color-bg)]"
                : "text-[var(--color-text-secondary)] ring-1 ring-inset ring-[var(--color-border)] hover:bg-[var(--color-bg-secondary)]"
            }`}
          >
            {t(c.labelKey)}
          </button>
        );
      })}
    </div>
  );
}
