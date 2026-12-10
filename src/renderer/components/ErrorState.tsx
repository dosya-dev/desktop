import { CloudOff, type LucideIcon } from "lucide-react";
import { ApiError, NetworkError } from "@/lib/api-client";
import { t as tStatic, useT } from "@/lib/i18n";
import { EmptyState, type EmptyStateAction } from "./EmptyState";
import type { EmptyStateCards } from "./EmptyStateArt";

/**
 * A short, user-facing reason for a failed load, or undefined when we have
 * nothing better than the title. Offline and server-side failures get our own
 * words; a 4xx keeps the server's message (it is written for people: "You no
 * longer have access to this folder"). A 5xx never shows its text - that is
 * for us, not the user.
 */
export function errorReason(err: unknown): string | undefined {
  if (err instanceof NetworkError) return tStatic("common.error.canTReachTheServerCheckYourConnectionAnd");
  if (err instanceof ApiError) {
    if (err.status === 0) return tStatic("common.error.canTReachTheServerCheckYourConnectionAnd");
    if (err.status >= 500) return tStatic("common.error.somethingWentWrongOnOurSide");
    return err.message || undefined;
  }
  return undefined;
}

/** True for the answers that mean "this thing is gone or not yours", where a retry cannot help. */
export function isNotFoundError(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 404 || err.status === 403);
}

export interface ErrorStateProps {
  /** What failed, as a heading. Defaults to "We couldn't load this". */
  title?: string;
  /** One line under the title. When absent, derived from `error` (see errorReason). */
  description?: string;
  /** The failure itself, used only to derive the description. */
  error?: unknown;
  /** Shows "Try again". Omit for failures a retry cannot fix. */
  onRetry?: () => void;
  /** Disables the button and spins its icon while a refetch is in flight. */
  retrying?: boolean;
  /** Flyouts, side panels and dialogs: the COMPACT empty state (short picture over the text). */
  compact?: boolean;
  /** With `compact`: the INLINE row card, for one section of a page or a sidebar. */
  inline?: boolean;
  /** The screen's own icon on the picture's tile (defaults to a cloud). */
  icon?: LucideIcon;
  /** What the picture's cards show. */
  cards?: EmptyStateCards;
  /** A second button beside Try again (full and compact only). */
  secondary?: EmptyStateAction;
  className?: string;
  testId?: string;
}

/**
 * The one error state for a failed load. Every screen that can fail to load
 * renders this instead of its empty copy (an empty folder and an unreachable
 * server must never look the same) or nothing at all. It is the EmptyState
 * with the red badge and Try again, in the same three sizes.
 */
export function ErrorState({ title, description, error, onRetry, retrying = false, compact = false, inline = false, icon = CloudOff, cards = "files", secondary, className = "", testId }: ErrorStateProps) {
  const t = useT();
  const heading = title ?? t("common.error.couldNotLoad");
  const reason = description ?? (error !== undefined ? errorReason(error) : undefined);
  const size = compact ? (inline ? "inline" : "compact") : "full";
  return (
    <EmptyState
      error
      size={size}
      icon={icon}
      cards={cards}
      title={heading}
      body={reason}
      primary={onRetry && { label: t("common.action.tryAgain"), onClick: onRetry, busy: retrying, attrs: { "data-error-retry": true } }}
      secondary={secondary}
      data-error-state={size}
      testId={testId}
      className={className}
    />
  );
}
