// An album drawn as a Gallery: the album's Library feed in the Library grid,
// month by month in the album's sort, loading more as it scrolls. The
// timeline scrubber is out of scope on desktop.
// Ported in spirit from apps/web/src/components/album/layouts/gallery-body.tsx.
import { LibraryGrid } from "@/components/files/LibraryGrid";
import { libraryColumnsFor } from "@/lib/file-columns";
import { BodyEmpty, BodyError } from "./parts";
import type { AlbumBodyProps } from "./types";

const NO_UNLOCKED = new Map<string, string>();
const noop = () => {};

export function GalleryBody({
  items, selected, selectable, favourites, activeId, onOpen, onToggleSelect, onSelectMany, onFavourite, onContextMenu,
}: AlbumBodyProps) {
  if (items.error && items.months.length === 0) return <BodyError message={items.error} onRetry={items.refresh} />;
  if (!items.isLoading && items.months.length === 0) return <BodyEmpty />;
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
