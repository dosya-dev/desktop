// What the Trip, Story and Board bodies share: the Library's own photo and
// video tiles wired to the page's handlers, the error and empty states, and
// the Load more row that also loads by itself as it scrolls into view.
import { useEffect, useMemo, useRef } from "react";
import { Images, Loader2 } from "lucide-react";
import { PhotoTile, VideoCard, type ItemHandlers } from "@/components/files/LibraryGrid";
import type { ThumbSize } from "@/lib/file-url";
import { isVideoItem, type LibraryItem } from "@/lib/library-request";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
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

/**
 * A body's failed load: the shared error state, with the album's photo cards.
 * `title` names what failed (a search), else "We couldn't load these photos"
 * over the reason in `message`.
 */
export function BodyError({ message, title, onRetry }: { message?: string; title?: string; onRetry: () => void }) {
  const t = useT();
  return (
    <div data-album-body-error>
      <ErrorState icon={Images} cards="photos" title={title ?? t("album.error.weCouldNotLoadThesePhotos")} description={message} onRetry={onRetry} />
    </div>
  );
}

/** An album with nothing in it yet. */
export function BodyEmpty() {
  const t = useT();
  return (
    <EmptyState
      data-album-empty=""
      icon={Images}
      cards="photos"
      title={t("album.empty.nothingInThisAlbumYet")}
      body={t("album.empty.photosAddedToThisAlbumShowUpHere")}
    />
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
