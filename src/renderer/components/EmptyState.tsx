import type { HTMLAttributes, ReactNode } from "react";
import { Loader2, type LucideIcon } from "lucide-react";
import { EmptyStateArt, type EmptyStateCards } from "./EmptyStateArt";

/**
 * The one empty state, in three sizes. The size follows the space it sits in:
 *
 * - `full`: a page or tab with nothing in it. Heading, line and pill buttons
 *   on the start side, the picture on the end side; stacks when the pane is
 *   narrow (a container query, so a page beside the file panel stacks too).
 * - `compact`: flyouts, dialogs and side panels. A short picture over the
 *   title, line and a small pill.
 * - `inline`: one section of a page or a sidebar. A row card with a small
 *   tile, the title and line, and an optional small outline button.
 *
 * `error` adds the red badge to the tile and announces the state (role
 * "alert"). Errors are rendered through ErrorState, which picks the words.
 */

export type EmptyStateSize = "full" | "compact" | "inline";

export interface EmptyStateAction {
  label: string;
  onClick: () => void;
  icon?: LucideIcon;
  disabled?: boolean;
  /** Disables the button and spins an icon while the action runs. */
  busy?: boolean;
  testId?: string;
  /** Extra attributes for the button (data-* hooks for tests). */
  attrs?: Record<`data-${string}`, string | boolean>;
}

export interface EmptyStateProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
  icon: LucideIcon;
  cards?: EmptyStateCards;
  title: ReactNode;
  body?: ReactNode;
  /** The main button: a filled pill (outline in `inline`). */
  primary?: EmptyStateAction;
  /** A second, outline pill. Not shown in `inline`. */
  secondary?: EmptyStateAction;
  /** Anything else under the text (a link, a note). */
  children?: ReactNode;
  size?: EmptyStateSize;
  error?: boolean;
  /** The heading's level in `full` (default h2). */
  headingLevel?: 1 | 2 | 3;
  testId?: string;
}

const PILL = "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-active-ring,var(--color-primary))] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--color-bg)] disabled:cursor-not-allowed disabled:opacity-60";
const FILLED = "bg-[var(--color-primary)] text-[var(--color-primary-fg)] hover:bg-[var(--color-primary-hover)]";
const OUTLINE = "border border-[var(--color-border)] bg-[var(--color-bg)] text-[var(--color-text)] hover:bg-[var(--color-bg-secondary)]";
const SIZES = { full: "h-9 px-4 text-[13px]", compact: "h-9 px-4 text-[13px]", inline: "h-7 px-3 text-xs" } as const;

function ActionButton({ action, variant, size }: { action: EmptyStateAction; variant: "filled" | "outline"; size: EmptyStateSize }) {
  const Icon = action.busy ? Loader2 : action.icon;
  return (
    <button
      type="button"
      onClick={action.onClick}
      disabled={action.disabled || action.busy}
      data-testid={action.testId}
      {...action.attrs}
      className={`${PILL} ${variant === "filled" ? FILLED : OUTLINE} ${SIZES[size]}`}
    >
      {Icon && <Icon size={size === "full" ? 16 : 14} className={action.busy ? "animate-spin" : undefined} aria-hidden="true" />}
      {action.label}
    </button>
  );
}

export function EmptyState({
  icon,
  cards = "files",
  title,
  body,
  primary,
  secondary,
  children,
  size = "full",
  error = false,
  headingLevel = 2,
  testId,
  className = "",
  ...rest
}: EmptyStateProps) {
  const role = rest.role ?? (error ? "alert" : undefined);
  const common = { ...rest, role, "data-testid": testId, "data-empty-state": size, "data-empty-error": error ? "" : undefined };

  if (size === "inline") {
    const Icon = icon;
    return (
      <div {...common} className={`flex flex-col gap-2 px-1 py-2 ${className}`}>
        <div className="flex items-start gap-3">
          <div
            aria-hidden="true"
            data-empty-art="inline"
            data-empty-error-icon={error ? "" : undefined}
            className={`relative flex size-8 shrink-0 items-center justify-center rounded-lg ${error ? "bg-[var(--color-danger)]/10 text-[var(--color-danger)]" : "bg-[var(--color-bg-tertiary)] text-[var(--color-text-secondary)]"}`}
          >
            <Icon size={16} strokeWidth={1.75} />
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5 pt-[5px]">
            <p dir="auto" className="m-0 text-[13px] font-medium leading-snug text-[var(--color-text)]">{title}</p>
            {body && <p dir="auto" className="m-0 text-xs leading-snug text-[var(--color-text-secondary)]">{body}</p>}
            {children}
          </div>
        </div>
        {primary && <div className="ps-11"><ActionButton action={primary} variant="outline" size="inline" /></div>}
      </div>
    );
  }

  const buttons = (primary || secondary) && (
    <div className="flex flex-wrap items-center justify-center gap-2">
      {primary && <ActionButton action={primary} variant="filled" size="compact" />}
      {secondary && <ActionButton action={secondary} variant="outline" size="compact" />}
    </div>
  );

  if (size === "compact") {
    return (
      <div {...common} className={`flex flex-col items-center gap-3 px-5 py-7 text-center ${className}`}>
        <EmptyStateArt icon={icon} cards={cards} error={error} size="compact" />
        <div className="flex max-w-[300px] flex-col gap-1">
          <p dir="auto" className="m-0 text-[15px] font-semibold leading-snug text-[var(--color-text)]">{title}</p>
          {body && <p dir="auto" className="m-0 text-[13px] leading-snug text-[var(--color-text-secondary)]">{body}</p>}
        </div>
        {children}
        {buttons}
      </div>
    );
  }

  const Heading = `h${headingLevel}` as "h1" | "h2" | "h3";
  return (
    <div {...common} className={`flex w-full flex-col items-center px-6 pb-12 pt-[min(12vh,96px)] text-center ${className}`}>
      <EmptyStateArt icon={icon} cards={cards} error={error} size="full" />
      <div className="mt-5 flex max-w-[420px] flex-col items-center gap-1.5">
        <Heading dir="auto" className="m-0 text-xl font-semibold leading-snug tracking-tight text-balance text-[var(--color-text)]">{title}</Heading>
        {body && <p dir="auto" className="m-0 text-sm leading-relaxed text-pretty text-[var(--color-text-secondary)]">{body}</p>}
        {children}
      </div>
      {buttons && <div className="mt-5">{buttons}</div>}
    </div>
  );
}
