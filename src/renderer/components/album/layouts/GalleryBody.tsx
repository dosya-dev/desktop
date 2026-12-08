// An album drawn as a Gallery: the album's Library feed in the Library grid,
// month by month in the album's sort, loading more as it scrolls. The
// timeline scrubber is out of scope on desktop.
// Ported in spirit from apps/web/src/components/album/layouts/gallery-body.tsx.
import { Images } from "lucide-react";
import { LibraryGrid } from "@/components/files/LibraryGrid";
import { libraryColumnsFor } from "@/lib/file-columns";
import { KIND_COPY } from "@/lib/library-request";
import { useT } from "@/lib/i18n";
import type { AlbumBodyProps } from "./types";

const NO_UNLOCKED = new Map<string, string>();
const noop = () => {};

export function GalleryBody({
  items, selected, selectable, favourites, activeId, onOpen, onToggleSelect, onSelectMany, onFavourite, onContextMenu,
}: AlbumBodyProps) {
  const t = useT();
  if (items.error && items.months.length === 0) {
    return (
      <div data-album-body-error role="alert" className="flex flex-col items-center gap-3 py-20 text-center">
        <p dir="auto" className="m-0 max-w-80 text-sm text-[var(--color-text-secondary)]">{items.error}</p>
        <button type="button" onClick={items.refresh} className="rounded-lg border px-3 py-1.5 text-xs hover:bg-[var(--color-bg-secondary)]" style={{ borderColor: "var(--color-border)" }}>
          {t("common.action.tryAgain")}
        </button>
      </div>
    );
  }
  if (!items.isLoading && items.months.length === 0) {
    return (
      <div data-album-empty className="flex flex-col items-center gap-3 py-20 text-center">
        <Images size={32} className="text-[var(--color-text-muted)]" aria-hidden="true" />
        <p className="m-0 text-sm font-medium">{t(KIND_COPY.photos.emptyTitle)}</p>
      </div>
    );
  }
  return (
    <LibraryGrid
      kind="photos"
      months={items.months}
      total={items.total}
      loaded={items.files.length}
      hasMore={items.hasMore}
      isLoading={items.isLoading}
      isLoadingMore={items.isLoadingMore}
      error={items.error}
      search=""
      selected={selected}
      favourites={favourites}
      unlockedFiles={NO_UNLOCKED}
      activeId={activeId}
      tileSize="small"
      layout="grid"
      columns={libraryColumnsFor("photos")}
      onLoadMore={items.loadMore}
      hasPrevious={items.hasPrevious}
      isLoadingPrevious={items.isLoadingPrevious}
      onLoadPrevious={items.loadPrevious}
      viewKey={items.viewKey}
      onRetry={items.refresh}
      onUploadClick={noop}
      onOpen={onOpen}
      onToggleSelect={onToggleSelect}
      onSelectMany={onSelectMany}
      onFavourite={onFavourite}
      onContextMenu={onContextMenu}
      selectable={selectable}
    />
  );
}
