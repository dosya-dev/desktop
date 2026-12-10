// Add photos to an album: a picker over the member's Photos timeline
// (archived ones left out), where every click selects, and one button that
// adds the selection as pointers. Nothing is moved or copied. Mounted only
// while open, so the timeline is not fetched behind a closed dialog.
// Ported from apps/web/src/components/album/add-photos-dialog.tsx.
import { useCallback, useState } from "react";
import { Images, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { EmptyState } from "@/components/EmptyState";
import { Modal } from "@/components/files/Modal";
import { LibraryGrid } from "@/components/files/LibraryGrid";
import { useLibrary } from "@/lib/use-library";
import { useAddAlbumItems } from "@/lib/use-albums";
import { useWorkspace } from "@/lib/workspace-context";
import { libraryColumnsFor } from "@/lib/file-columns";
import { KIND_COPY, type LibraryItem } from "@/lib/library-request";
import { useT } from "@/lib/i18n";
import { BTN_OUTLINE, BTN_PRIMARY } from "./buttons";

const NONE = new Set<string>();
const NO_UNLOCKED = new Map<string, string>();
const noop = () => {};

export function AddPhotosDialog({ albumId, albumTitle, onClose }: { albumId: string; albumTitle: string; onClose: () => void }) {
  const t = useT();
  const ws = useWorkspace().active?.id ?? "";
  const lib = useLibrary(ws ? { workspaceId: ws, kind: "media", sort: "taken_desc", q: "", archived: "exclude" } : null);
  const add = useAddAlbumItems();
  const [selected, setSelected] = useState<Set<string>>(() => new Set());

  const toggle = useCallback((id: string) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  }), []);
  const selectMany = useCallback((ids: string[]) => setSelected((prev) => new Set([...prev, ...ids])), []);
  // A locked photo is never picked: it would land in the album unseen.
  const pick = (f: LibraryItem) => { if (f.lock_mode !== "full_lock") toggle(f.id); };
  const close = () => { if (!add.isPending) onClose(); };

  const onAdd = () => {
    const ids = [...selected];
    if (ids.length === 0) return;
    add.mutate({ id: albumId, fileIds: ids }, {
      onSuccess: () => {
        toast.success(t("album.status.addedToTitle", { title: albumTitle }));
        onClose();
      },
      onError: () => toast.error(t("files.error.somethingWentWrong")),
    });
  };

  return (
    <Modal onClose={close} maxWidth={1000} labelledBy="add-photos-title">
      <div data-add-photos-dialog className="flex max-h-[80vh] flex-col gap-4">
        <h2 id="add-photos-title" className="m-0 text-lg font-semibold">{t("album.action.addPhotos")}</h2>
        <div className="-mx-1 min-h-[200px] flex-1 overflow-y-auto px-1">
          {/* The grid shows its own error with Try again; only a load that worked can be empty. */}
          {!lib.isLoading && !lib.error && lib.months.length === 0 ? (
            <EmptyState size="compact" icon={Images} cards="photos" title={t(KIND_COPY.photos.emptyTitle)} body={t(KIND_COPY.photos.emptyDescription)} className="mx-auto max-w-sm" />
          ) : (
            <LibraryGrid
              kind="photos"
              months={lib.months}
              total={lib.total}
              loaded={lib.files.length}
              hasMore={lib.hasMore}
              isLoading={lib.isLoading}
              isLoadingMore={lib.isLoadingMore}
              error={lib.error}
              search=""
              selected={selected}
              favourites={NONE}
              unlockedFiles={NO_UNLOCKED}
              activeId={null}
              tileSize="small"
              layout="grid"
              columns={libraryColumnsFor("photos")}
              onLoadMore={lib.loadMore}
              hasPrevious={lib.hasPrevious}
              isLoadingPrevious={lib.isLoadingPrevious}
              onLoadPrevious={lib.loadPrevious}
              viewKey={lib.viewKey}
              onRetry={lib.refresh}
              onUploadClick={noop}
              onOpen={pick}
              onToggleSelect={toggle}
              onSelectMany={selectMany}
              onFavourite={noop}
              onContextMenu={(e) => e.preventDefault()}
            />
          )}
        </div>
        <div className="flex items-center justify-end gap-2">
          <span className="me-auto text-sm text-[var(--color-text-secondary)] tabular-nums">
            {selected.size > 0 ? t("common.label.totalselectedSelected", { totalSelected: selected.size }) : ""}
          </span>
          <button type="button" onClick={close} disabled={add.isPending} className={BTN_OUTLINE}>{t("common.cancel")}</button>
          <button type="button" data-action="add-selected" onClick={onAdd} disabled={selected.size === 0 || add.isPending} className={BTN_PRIMARY}>
            {add.isPending && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
            {t("album.action.addPhotos")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
