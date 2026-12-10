/**
 * A song table: #, Title (with the cover), Artist, Album, Added by (lists
 * only) and Time. The song that is playing is lit in the primary colour with an equaliser
 * icon. Ported from apps/web/src/components/music/song-table.tsx, read-only:
 * the list page (B4) adds reordering and removing on top.
 *
 * A row is button-like: a click, Enter or Space plays from it.
 *
 * With `onDragMove` the rows drag (native HTML5 drag and drop) and a drop
 * reports the move. Dragging is the mouse path only: the list page puts
 * Move up / Move down buttons in `rowEnd` for the keyboard.
 */
import { useState, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { AudioLines } from "lucide-react";
import { formatters, useT } from "@/lib/i18n";
import type { MusicItem } from "@/lib/music-api";
import { ListCover } from "./ListCover";
import { songTime } from "./format";

export interface SongTableProps {
  items: MusicItem[];
  currentFileId: string | null;
  /** "index" numbers rows 1..n (playlists, songs); "track" shows the tag's track number (albums). */
  numbering: "index" | "track";
  showAddedBy?: boolean;
  /** Display name for a user id (the "Added by" column). */
  nameOf?: (userId: string) => string | null;
  hiddenCount?: number;
  onPlay: (index: number) => void;
  /** Extra controls at the end of a row (the list page's row menu). */
  rowEnd?: (item: MusicItem, index: number) => ReactNode;
  /** Rows drag; a drop of row `from` onto row `to` calls this. */
  onDragMove?: (from: number, to: number) => void;
}

/** `ids` with the entry at `from` moved to `to` (both clamped); the same array when nothing moves. */
export function moved<T>(ids: readonly T[], from: number, to: number): T[] {
  const target = Math.min(Math.max(0, to), ids.length - 1);
  if (from < 0 || from >= ids.length || from === target) return ids.slice();
  const next = ids.slice();
  const [x] = next.splice(from, 1);
  next.splice(target, 0, x);
  return next;
}

/** What a song is called: its tag title, else its file name without the extension. */
export function songTitle(i: MusicItem): string {
  return i.meta?.title?.trim() || i.name.replace(/\.[^.]+$/, "");
}

export function SongTable({ items, currentFileId, numbering, showAddedBy = false, nameOf, hiddenCount = 0, onPlay, rowEnd, onDragMove }: SongTableProps) {
  const t = useT();
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);
  const { formatNumber } = formatters();
  const cols = showAddedBy
    ? "grid-cols-[2.25rem_minmax(0,3fr)_minmax(0,2fr)_minmax(0,2fr)_minmax(0,1.4fr)_4.5rem]"
    : "grid-cols-[2.25rem_minmax(0,3fr)_minmax(0,2fr)_minmax(0,2fr)_4.5rem]";

  const onRowKey = (e: KeyboardEvent<HTMLElement>, index: number) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onPlay(index);
    }
  };

  return (
    <div role="table" aria-label={t("music.label.songs")} aria-rowcount={items.length + 1} className="flex flex-col" data-testid="song-table">
      <div role="row" className={`grid ${cols} items-center gap-3 border-b px-3 py-2 text-[11px] font-semibold uppercase tracking-wide text-[var(--color-text-muted)]`} style={{ borderColor: "var(--color-border)" }}>
        <span role="columnheader" className="text-center">{t("music.label.numberColumn")}</span>
        <span role="columnheader">{t("music.label.titleColumn")}</span>
        <span role="columnheader">{t("music.label.artistColumn")}</span>
        <span role="columnheader">{t("music.label.albumColumn")}</span>
        {showAddedBy && <span role="columnheader">{t("music.label.addedByColumn")}</span>}
        <span role="columnheader" className="text-end">{t("music.label.timeColumn")}</span>
      </div>
      {items.map((item, index) => {
        const current = item.file_id === currentFileId;
        const title = songTitle(item);
        const num = numbering === "track" && item.meta?.track_no ? item.meta.track_no : index + 1;
        return (
          <div
            key={item.file_id}
            role="row"
            tabIndex={0}
            data-song-row={item.file_id}
            data-current={current ? "true" : undefined}
            aria-label={t("music.accessibility.playSongTitle", { title })}
            onClick={() => onPlay(index)}
            onKeyDown={(e) => onRowKey(e, index)}
            {...(onDragMove
              ? {
                  draggable: true,
                  onDragStart: (e: DragEvent) => { setDragFrom(index); e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", item.file_id); },
                  onDragOver: (e: DragEvent) => { if (dragFrom === null) return; e.preventDefault(); if (dragOver !== index) setDragOver(index); },
                  onDrop: (e: DragEvent) => { e.preventDefault(); if (dragFrom !== null && dragFrom !== index) onDragMove(dragFrom, index); setDragFrom(null); setDragOver(null); },
                  onDragEnd: () => { setDragFrom(null); setDragOver(null); },
                }
              : {})}
            className={`grid ${cols} cursor-default items-center gap-3 rounded-lg px-3 py-1.5 text-sm outline-none transition-colors hover:bg-[var(--color-bg-secondary)] focus-visible:ring-2 focus-visible:ring-[var(--color-primary)] ${
              current ? "bg-[var(--color-primary)]/10 text-[var(--color-primary-text)]" : ""
            } ${dragOver === index && dragFrom !== index ? "ring-2 ring-[var(--color-primary)]" : ""}`}
          >
            <span role="cell" className="flex justify-center text-xs tabular-nums text-[var(--color-text-muted)]">
              {current ? (
                <>
                  <AudioLines className="size-4 text-[var(--color-primary-text)]" aria-hidden="true" />
                  <span className="sr-only">{t("music.accessibility.currentlyPlaying")}</span>
                </>
              ) : (
                formatNumber(num)
              )}
            </span>
            <span role="cell" className="flex min-w-0 items-center gap-3">
              <ListCover fileIds={[item.file_id]} size="row" kind="album" />
              <span className="truncate font-medium" dir="auto">{title}</span>
            </span>
            <span role="cell" className="min-w-0 truncate text-[var(--color-text-secondary)]" dir="auto">{item.meta?.artist ?? ""}</span>
            <span role="cell" className="min-w-0 truncate text-[var(--color-text-secondary)]" dir="auto">{item.meta?.album ?? ""}</span>
            {showAddedBy && (
              <span role="cell" className="min-w-0 truncate text-[var(--color-text-secondary)]" dir="auto">{nameOf?.(item.added_by) ?? ""}</span>
            )}
            <span role="cell" className="flex items-center justify-end gap-1 text-xs tabular-nums text-[var(--color-text-muted)]">
              {songTime(item.meta?.duration_ms)}
              {rowEnd?.(item, index)}
            </span>
          </div>
        );
      })}
      {hiddenCount > 0 && (
        <p className="px-3 pt-3 text-xs text-[var(--color-text-muted)]" data-testid="hidden-songs">
          {t("music.label.countHiddenSongs", { count: hiddenCount })}
        </p>
      )}
    </div>
  );
}
