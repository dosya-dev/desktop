/**
 * The small building blocks the Music pages share: buttons, skeletons, the
 * empty state, "Load more", and SongGroup (Play / Shuffle over a song table)
 * for an artist or a tag album.
 */
import { useMemo, type ReactNode } from "react";
import { Play, Shuffle, type LucideIcon } from "lucide-react";
import { EmptyState, type EmptyStateAction, type EmptyStateSize } from "@/components/EmptyState";
import type { EmptyStateCards } from "@/components/EmptyStateArt";
import { useT } from "@/lib/i18n";
import type { LibrarySong } from "@/lib/music-api";
import { useMusicPlayer } from "@/stores/music-player";
import { songToItem, songToTrack } from "./queue-tracks";
import { SongTable } from "./SongTable";

export const BTN_PRIMARY =
  "inline-flex h-9 items-center gap-2 rounded-full bg-[var(--color-primary)] px-4 text-sm font-semibold text-[var(--color-primary-fg)] transition-colors hover:bg-[var(--color-primary-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-primary)] disabled:opacity-50";
export const BTN_OUTLINE =
  "inline-flex h-9 items-center gap-2 rounded-full border px-4 text-sm font-medium transition-colors hover:bg-[var(--color-bg-secondary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-primary)] disabled:opacity-50";

/** A text field, select or textarea in a Music dialog. */
export const FIELD =
  "w-full rounded-lg border bg-[var(--color-bg)] px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)] disabled:opacity-50";
export const BTN_DANGER =
  "inline-flex h-9 items-center gap-2 rounded-full border border-[var(--color-danger)] px-4 text-sm font-semibold text-[var(--color-danger)] transition-colors hover:bg-[var(--color-bg-secondary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-danger)] disabled:opacity-50";

/** The padding every Music page sits in. */
export const PAGE = "flex flex-col gap-6 pb-10";

export function Skeleton({ className = "" }: { className?: string }) {
  return <div className={`animate-pulse rounded-lg bg-[var(--color-bg-tertiary)] motion-reduce:animate-none ${className}`} />;
}

export function CardSkeletons({ count = 6, round = false }: { count?: number; round?: boolean }) {
  return (
    <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6" aria-busy="true">
      {Array.from({ length: count }, (_, i) => (
        <Skeleton key={i} className={`aspect-square ${round ? "!rounded-full" : ""}`} />
      ))}
    </div>
  );
}

export function RowSkeletons({ count = 6 }: { count?: number }) {
  return (
    <div className="flex flex-col gap-2" aria-busy="true">
      {Array.from({ length: count }, (_, i) => <Skeleton key={i} className="h-11" />)}
    </div>
  );
}

/**
 * Music's empty state: the shared EmptyState (components/EmptyState.tsx) with
 * list-row cards. `full` for a tab with nothing in it, `compact` for a dialog
 * or panel, `inline` for one section of a page.
 */
export function MusicEmpty({
  icon, title, description, children, size = "full", primary, secondary, testId, cards = "rows",
}: {
  icon: LucideIcon;
  title: string;
  description?: string;
  children?: ReactNode;
  size?: EmptyStateSize;
  primary?: EmptyStateAction;
  secondary?: EmptyStateAction;
  testId?: string;
  cards?: EmptyStateCards;
}) {
  return (
    <EmptyState
      data-music-empty=""
      size={size}
      icon={icon}
      cards={cards}
      title={title}
      body={description}
      primary={primary}
      secondary={secondary}
      testId={testId}
    >
      {children}
    </EmptyState>
  );
}

/** "Load more" under a paged grid, or "Try again" after a page failed. */
export function LoadMore({ hasMore, failed, loading, onClick, testId }: { hasMore: boolean; failed: boolean; loading: boolean; onClick: () => void; testId: string }) {
  const t = useT();
  if (!hasMore && !failed) return null;
  return (
    <div className="flex flex-col items-center gap-2">
      {failed && <p role="alert" className="text-sm text-[var(--color-text-secondary)]">{t("common.error.somethingWentWrong")}</p>}
      <button type="button" className={BTN_OUTLINE} style={{ borderColor: "var(--color-border)" }} onClick={onClick} disabled={loading} data-testid={testId}>
        {failed ? t("common.action.tryAgain") : t("common.action.loadMore")}
      </button>
    </div>
  );
}

/**
 * Play / Shuffle and the song table of an artist or a tag album. `songs`
 * arrive in the order they should play; a row plays that whole order from
 * itself.
 */
export function SongGroup({ songs, numbering }: { songs: LibrarySong[]; numbering: "index" | "track" }) {
  const t = useT();
  const currentFileId = useMusicPlayer((s) => s.queue[s.index]?.fileId ?? null);
  const items = useMemo(() => songs.map(songToItem), [songs]);
  const tracks = useMemo(() => songs.map(songToTrack), [songs]);

  const playFrom = (index: number) => useMusicPlayer.getState().playQueue(tracks, index);
  const onShuffle = () => {
    if (tracks.length === 0) return;
    useMusicPlayer.setState({ shuffle: true });
    useMusicPlayer.getState().playQueue(tracks, Math.floor(Math.random() * tracks.length));
  };

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="inline-flex size-11 items-center justify-center rounded-full bg-[var(--color-primary)] text-[var(--color-primary-fg)] transition-colors hover:bg-[var(--color-primary-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-primary)] disabled:opacity-50"
          onClick={() => playFrom(0)}
          disabled={tracks.length === 0}
          aria-label={t("music.action.play")}
          title={t("music.action.play")}
          data-action="play"
        >
          <Play className="size-5 fill-current rtl:-scale-x-100" aria-hidden="true" />
        </button>
        <button type="button" className={BTN_OUTLINE} style={{ borderColor: "var(--color-border)" }} onClick={onShuffle} disabled={tracks.length === 0} data-action="shuffle">
          <Shuffle className="size-4" aria-hidden="true" /> {t("music.action.shuffle")}
        </button>
      </div>
      <SongTable items={items} currentFileId={currentFileId} numbering={numbering} onPlay={playFrom} />
    </>
  );
}
