import type { LucideIcon } from "lucide-react";

/**
 * The small picture above every page-size empty and error state: the screen's
 * icon on a rounded tile in the theme's primary colour, with two little tilted
 * cards peeking out behind it. Sized to sit above a heading, not to fill the
 * pane - the words carry the meaning. An error adds the red "!" to the tile.
 *
 * Decoration only, hidden from screen readers. Every colour is a theme token
 * (see EmptyState.theme.test.tsx), so it repaints with the eight themes in
 * both modes.
 */

/** What the two cards show: photo tiles, file cards, or list rows (people, songs, notifications). */
export type EmptyStateCards = "photos" | "files" | "rows";

const CHIP = "border border-[var(--color-border)] bg-[var(--card,var(--color-bg-secondary))]";
const LINE = "rounded-full bg-[var(--color-border)]";
const FILL = "bg-[var(--color-bg-tertiary)]";

export interface EmptyStateArtProps {
  icon: LucideIcon;
  cards?: EmptyStateCards;
  /** Adds the red "!" badge: something failed. */
  error?: boolean;
  /** `full` sits above a page's heading, `compact` above a flyout's. */
  size?: "full" | "compact";
  className?: string;
}

export function EmptyStateArt({ icon: Icon, cards = "files", error = false, size = "full", className = "" }: EmptyStateArtProps) {
  const big = size === "full";
  return (
    <div
      aria-hidden="true"
      data-empty-art={size}
      className={`relative shrink-0 ${big ? "h-[92px] w-[168px]" : "h-[72px] w-[132px]"} ${className}`}
    >
      <Card cards={cards} big={big} tone="a" className={`-rotate-[10deg] ${big ? "start-1 top-4" : "start-1 top-3"}`} />
      <Card cards={cards} big={big} tone="b" className={`rotate-[9deg] ${big ? "end-1 top-2" : "end-1 top-1.5"}`} />
      <div className="absolute inset-x-0 bottom-0 flex justify-center">
        <div
          className={`relative flex items-center justify-center bg-[var(--color-primary)] text-[var(--color-primary-fg)] shadow-[0_8px_20px_color-mix(in_srgb,var(--color-text)_16%,transparent)] ${big ? "size-16 rounded-[20px]" : "size-12 rounded-[15px]"}`}
        >
          <Icon size={big ? 26 : 20} strokeWidth={1.75} />
          {error && <Badge big={big} small={!big} />}
        </div>
      </div>
    </div>
  );
}

/** The red "!" on a tile's corner, ringed in the page colour so it reads on any surface. */
export function Badge({ big, small = false }: { big?: boolean; small?: boolean }) {
  const sizing = small
    ? "-end-1 -top-1 size-4 border-2 text-[10px]"
    : big
      ? "-end-1.5 -top-1.5 size-[22px] border-[3px] text-xs"
      : "-end-1 -top-1 size-[18px] border-2 text-[11px]";
  return (
    <span
      data-empty-badge=""
      className={`absolute flex items-center justify-center rounded-full border-[var(--color-bg)] bg-[var(--color-danger)] font-bold leading-none text-[var(--destructive-foreground)] ${sizing}`}
    >
      !
    </span>
  );
}

function Card({ cards, big, tone, className }: { cards: EmptyStateCards; big: boolean; tone: "a" | "b"; className: string }) {
  return (
    <div className={`absolute flex flex-col rounded-xl shadow-sm ${big ? "w-[72px] gap-1.5 p-1.5" : "w-14 gap-1 p-1.5"} ${CHIP} ${className}`}>
      {cards === "photos" ? (
        <div className={`rounded-md ${tone === "a" ? "bg-[var(--color-warning)]/45" : "bg-[var(--color-primary)]/20"} ${big ? "h-9" : "h-7"}`} />
      ) : cards === "rows" ? (
        <div className="flex items-center gap-1">
          <span className={`shrink-0 rounded-full ${FILL} ${big ? "size-3.5" : "size-3"}`} />
          <span className={`h-1 flex-1 ${LINE}`} />
        </div>
      ) : (
        <div className={`rounded-md ${FILL} ${big ? "size-5" : "size-4"}`} />
      )}
      <div className={`h-1 w-full ${LINE}`} />
      <div className={`h-1 w-3/5 ${LINE}`} />
    </div>
  );
}
