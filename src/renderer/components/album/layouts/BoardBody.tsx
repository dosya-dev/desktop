// An album drawn as a Board: a tight mosaic of the photos at their own shapes,
// in CSS columns, in the order the feed comes (upload order, newest first: the
// page asks for `uploaded_desc` and its header says "newest first"). No day or
// month headings; dates stay out of the way.
// Ported from apps/web/src/components/album/layouts/board-body.tsx.
import { useEffect, useMemo } from "react";
import { AlbumTile, BodyEmpty, BodyError, LoadMore, useTileHandlers } from "./parts";
import type { AlbumBodyProps } from "./types";

const SKELETON_HEIGHTS = ["h-40", "h-56", "h-32", "h-48", "h-64", "h-36", "h-52", "h-44"];

export function BoardBody(props: AlbumBodyProps) {
  const { items, selected, selectable, favourites, activeId, onFilesChange } = props;
  const handlers = useTileHandlers(props);
  const files = useMemo(() => items.months.flatMap((m) => m.files), [items.months]);
  useEffect(() => { onFilesChange?.(files); }, [files, onFilesChange]);

  if (items.error && items.months.length === 0) return <BodyError message={items.error} onRetry={items.refresh} />;
  if (items.isLoading && items.months.length === 0) {
    return (
      <div className="columns-[180px] gap-1.5" aria-busy="true" data-album-loading>
        {SKELETON_HEIGHTS.map((h, i) => <div key={i} className={`mb-1.5 w-full break-inside-avoid animate-pulse rounded-[10px] bg-[var(--color-bg-tertiary)] ${h}`} />)}
      </div>
    );
  }
  if (files.length === 0) return <BodyEmpty />;

  const opts = { handlers, selected, favourites, activeId, selectable };
  return (
    <div className={items.isPlaceholder ? "opacity-60" : undefined} data-board-body>
      <div data-board-grid className="columns-[180px] gap-1.5">
        {files.map((f) => (
          <div key={f.id} className="mb-1.5 break-inside-avoid [&>div]:rounded-[10px]">
            <AlbumTile file={f} opts={opts} natural />
          </div>
        ))}
      </div>
      <LoadMore hasMore={items.hasMore} isLoadingMore={items.isLoadingMore} loadMore={items.loadMore} />
    </div>
  );
}
