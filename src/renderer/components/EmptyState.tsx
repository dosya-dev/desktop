import type { HTMLAttributes, ReactNode } from "react";
import { Loader2, type LucideIcon } from "lucide-react";
import { Badge, EmptyStateArt, type EmptyStateCards } from "./EmptyStateArt";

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
const SIZES = { full: "h-10 px-5 text-sm", compact: "h-9 px-4 text-[13px]", inline: "h-8 px-3 text-xs" } as const;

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
      <div {...common} className={`flex items-center gap-3.5 rounded-[20px] border border-[var(--color-border)] bg-[var(--card,var(--color-bg-secondary))] p-3 ${className}`}>
        <div aria-hidden="true" data-empty-art="inline" className="relative flex size-12 shrink-0 items-center justify-center rounded-[14px] bg-[var(--color-primary)] text-[var(--color-primary-fg)]">
          <Icon size={22} strokeWidth={1.6} />
          {error && <Badge small />}
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <p dir="auto" className="m-0 text-sm font-bold text-[var(--color-text)]">{title}</p>
          {body && <p dir="auto" className="m-0 text-[13px] leading-snug text-[var(--color-text-secondary)]">{body}</p>}
          {children}
        </div>
        {primary && <ActionButton action={primary} variant="outline" size="inline" />}
      </div>
    );
  }

  const buttons = (primary || secondary) && (
    <div className="flex flex-wrap items-center gap-2">
      {primary && <ActionButton action={primary} variant="filled" size={size} />}
      {secondary && <ActionButton action={secondary} variant="outline" size={size} />}
    </div>
  );

  if (size === "compact") {
    return (
      <div {...common} className={`flex flex-col gap-3.5 p-4 ${className}`}>
        <EmptyStateArt icon={icon} cards={cards} error={error} size="compact" />
        <div className="flex flex-col gap-1">
          <p dir="auto" className="m-0 text-[17px] font-bold leading-snug text-[var(--color-text)]">{title}</p>
          {body && <p dir="auto" className="m-0 text-sm leading-snug text-[var(--color-text-secondary)]">{body}</p>}
        </div>
        {children}
        {buttons}
      </div>
    );
  }

  const Heading = `h${headingLevel}` as "h1" | "h2" | "h3";
  return (
    <div {...common} className={`@container flex w-full items-center justify-center px-6 py-10 ${className}`}>
      <div className="grid w-full max-w-[920px] grid-cols-1 items-center gap-8 @3xl:grid-cols-2 @3xl:gap-11">
        <div className="flex flex-col items-start gap-3.5">
          <Heading dir="auto" className="m-0 text-[30px] font-bold leading-tight tracking-tight text-[var(--color-text)]">{title}</Heading>
          {body && <p dir="auto" className="m-0 max-w-[440px] text-[15px] leading-relaxed text-[var(--color-text-secondary)]">{body}</p>}
          {children}
          {buttons && <div className="mt-1.5">{buttons}</div>}
        </div>
        <EmptyStateArt icon={icon} cards={cards} error={error} size="full" />
      </div>
    </div>
  );
}
