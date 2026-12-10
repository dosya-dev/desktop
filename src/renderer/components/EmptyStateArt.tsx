import type { LucideIcon } from "lucide-react";

/**
 * The picture beside every empty and error state, drawn from the Vault and
 * Music intros (components/vault/VaultIntro.tsx): a rounded panel, two tilted
 * cards leaning on a big tile in the theme's primary colour with the screen's
 * icon on it. An error adds the red "!" badge to the tile's corner.
 *
 * Decoration only: the heading and text beside it carry the meaning, so the
 * whole picture is hidden from screen readers. Every colour is a theme token
 * (see EmptyState.theme.test.tsx), so it repaints with the eight themes in
 * both modes.
 */

/** What the two cards show: photo tiles, file cards, or list rows (people, songs, notifications). */
export type EmptyStateCards = "photos" | "files" | "rows";

const PANEL = "border border-[var(--color-border)] bg-[var(--card,var(--color-bg-secondary))]";
const CHIP = "border border-[var(--color-border)] bg-[var(--color-bg)]";
const LINE = "rounded-full bg-[var(--color-border)]";
const FILL = "bg-[var(--color-bg-tertiary)]";

export interface EmptyStateArtProps {
  icon: LucideIcon;
  cards?: EmptyStateCards;
  /** Adds the red "!" badge: something failed. */
  error?: boolean;
  /** `full` is the big panel beside a page's text, `compact` the short one over a flyout's. */
  size?: "full" | "compact";
  className?: string;
}

export function EmptyStateArt({ icon: Icon, cards = "files", error = false, size = "full", className = "" }: EmptyStateArtProps) {
  const big = size === "full";
  return (
    <div
      aria-hidden="true"
      data-empty-art={size}
      className={`relative w-full overflow-hidden ${big ? "h-[280px] rounded-[28px]" : "h-[150px] rounded-3xl"} ${PANEL} ${className}`}
    >
      <Card cards={cards} big={big} tone="a" className={`-rotate-[9deg] ${big ? "start-6 top-10" : "start-4 top-5"}`} />
      <Card cards={cards} big={big} tone="b" className={`rotate-[8deg] ${big ? "end-5 top-6" : "end-3 top-3"}`} />
      <div className={`absolute inset-0 flex items-center justify-center ${big ? "pt-8" : "pt-4"}`}>
        <div
          className={`relative flex items-center justify-center bg-[var(--color-primary)] text-[var(--color-primary-fg)] shadow-[0_12px_28px_color-mix(in_srgb,var(--color-text)_22%,transparent)] ${big ? "size-32 rounded-[32px]" : "size-[84px] rounded-[24px]"}`}
        >
          <span className={`absolute border border-[var(--color-primary-fg)]/20 ${big ? "inset-[7px] rounded-[26px]" : "inset-[5px] rounded-[19px]"}`} />
          <Icon size={big ? 50 : 34} strokeWidth={1.6} />
          {error && <Badge big={big} />}
        </div>
      </div>
    </div>
  );
}

/** The red "!" on the tile's top end corner. Ringed in the panel colour so it reads off the tile. */
export function Badge({ big, small = false }: { big?: boolean; small?: boolean }) {
  const sizing = small
    ? "-end-1.5 -top-1.5 size-[22px] border-2 text-xs"
    : big
      ? "-end-2.5 -top-2.5 size-[38px] border-[3px] text-xl"
      : "-end-2 -top-2 size-7 border-[3px] text-sm";
  return (
    <span
      data-empty-badge
      className={`absolute flex items-center justify-center rounded-full border-[var(--card,var(--color-bg-secondary))] bg-[var(--color-danger)] font-bold leading-none text-[var(--destructive-foreground)] ${sizing}`}
    >
      !
    </span>
  );
}

function Card({ cards, big, tone, className }: { cards: EmptyStateCards; big: boolean; tone: "a" | "b"; className: string }) {
  return (
    <div className={`absolute flex flex-col rounded-2xl ${big ? "w-28 gap-2.5 p-2.5" : "w-[88px] gap-2 p-2"} ${CHIP} ${className}`}>
      {cards === "photos" && <Photo big={big} tone={tone} />}
      {cards === "files" && (
        <>
          <div className={`rounded-[9px] ${FILL} ${big ? "size-[34px]" : "size-6"}`} />
          <div className={`h-1.5 w-full ${LINE}`} />
        </>
      )}
      {cards === "rows" && (
        <>
          <Row big={big} />
          <Row big={big} />
        </>
      )}
      <div className={`h-1.5 w-3/5 ${LINE}`} />
    </div>
  );
}

function Photo({ big, tone }: { big: boolean; tone: "a" | "b" }) {
  // Two different tints so the cards read as two pictures; both from the theme.
  const tint = tone === "a" ? "bg-[var(--color-warning)]/60" : "bg-[var(--color-primary)]/25";
  return (
    <div className={`relative overflow-hidden rounded-[10px] ${tint} ${big ? "h-[70px]" : "h-12"}`}>
      <span className="absolute end-[16%] top-[16%] size-3.5 rounded-full bg-[var(--color-bg)]/70" />
      <span className="absolute -bottom-[30%] -start-[10%] h-[70%] w-4/5 rounded-full bg-[var(--color-text)]/15" />
    </div>
  );
}

function Row({ big }: { big: boolean }) {
  return (
    <div className="flex items-center gap-2">
      <span className={`shrink-0 rounded-full ${FILL} ${big ? "size-[26px]" : "size-5"}`} />
      <span className={`h-1.5 flex-1 ${LINE}`} />
    </div>
  );
}
