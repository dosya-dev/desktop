// What the Trip, Story and Board bodies share: the Library's own photo and
// video tiles wired to the page's handlers, the error and empty states, and
// the Load more row that also loads by itself as it scrolls into view.
import { useEffect, useMemo, useRef } from "react";
import { Images, Loader2 } from "lucide-react";
import { PhotoTile, VideoCard, type ItemHandlers } from "@/components/files/LibraryGrid";
import type { ThumbSize } from "@/lib/file-url";
import { KIND_COPY, isVideoItem, type LibraryItem } from "@/lib/library-request";
import { useT } from "@/lib/i18n";
import type { AlbumBodyProps } from "./types";

const noop = () => {};

/** One handlers object for every tile; a viewer (not selectable) gets no select gesture. */
export function useTileHandlers({ selectable, onOpen, onToggleSelect, onFavourite, onContextMenu }: AlbumBodyProps): ItemHandlers {
  return useMemo(() => ({
    selectable,
    open: onOpen,
    toggle: selectable ? onToggleSelect : noop,
    favourite: onFavourite,
    contextMenu: onContextMenu,
  }), [selectable, onOpen, onToggleSelect, onFavourite, onContextMenu]);
}

interface TileOpts {
  handlers: ItemHandlers;
  selected: Set<string>;
  favourites: Set<string>;
  activeId: string | null;
  selectable: boolean;
}

/** A photo (or a video) tile as the Library draws it. A locked file shows its lock and opens nothing (the page refuses it). */
export function AlbumTile({ file, opts, natural = false, thumbSize = 256 }: { file: LibraryItem; opts: TileOpts; natural?: boolean; thumbSize?: ThumbSize }) {
  const common = {
    file,
    selected: opts.selected.has(file.id),
    anySelected: opts.selectable && opts.selected.size > 0,
    active: opts.activeId === file.id,
    isFavourite: opts.favourites.has(file.id),
    unlockToken: null,
    handlers: opts.handlers,
  };
  return isVideoItem(file) ? <VideoCard {...common} /> : <PhotoTile {...common} thumbSize={natural ? 512 : thumbSize} natural={natural} />;
}

export function BodyError({ message, onRetry }: { message: string; onRetry: () => void }) {
  const t = useT();
  return (
    <div data-album-body-error role="alert" className="flex flex-col items-center gap-3 py-20 text-center">
      <p dir="auto" className="m-0 max-w-80 text-sm text-[var(--color-text-secondary)]">{message}</p>
      <button type="button" onClick={onRetry} className="rounded-lg border px-3 py-1.5 text-xs hover:bg-[var(--color-bg-secondary)]" style={{ borderColor: "var(--color-border)" }}>
        {t("common.action.tryAgain")}
      </button>
    </div>
  );
}

export function BodyEmpty() {
  const t = useT();
  return (
    <div data-album-empty className="flex flex-col items-center gap-3 py-20 text-center">
      <Images size={32} className="text-[var(--color-text-muted)]" aria-hidden="true" />
      <p className="m-0 text-sm font-medium">{t(KIND_COPY.photos.emptyTitle)}</p>
    </div>
  );
}

/** The feed's next page: loads as it nears the viewport, and a button for when it does not. */
export function LoadMore({ hasMore, isLoadingMore, loadMore }: { hasMore: boolean; isLoadingMore: boolean; loadMore: () => void }) {
  const t = useT();
  const sentinel = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasMore || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting) && !isLoadingMore) loadMore(); }, { rootMargin: "800px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, isLoadingMore, loadMore]);
  return (
    <div ref={sentinel} className="flex justify-center pb-2 pt-4">
      {hasMore && (
        <button
          type="button"
          disabled={isLoadingMore}
          onClick={loadMore}
          className="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs hover:bg-[var(--color-bg-secondary)] disabled:opacity-50"
          style={{ borderColor: "var(--color-border)" }}
        >
          {isLoadingMore && <Loader2 size={12} className="animate-spin" aria-hidden="true" />}
          {t("common.action.loadMore")}
        </button>
      )}
    </div>
  );
}
