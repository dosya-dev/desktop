// What Album search's results and a search place page share: the Library's own
// tiles (open-only, no selection), the Archived badge on a photo in the
// member's own archive, the Files right-click menu with Add to album and
// Archive or Unarchive, and the file viewer walking the visible list.
//
// A row's `archived` is absent when its archive state is not known (a
// person's photos read on this device): no badge, and the menu offers no
// archive action for it. After an archive or unarchive, `onArchived` lets the
// page mark the row so the badge and the action follow at once.
import { useCallback, useMemo, useState, type MouseEvent as ReactMouseEvent } from "react";
import { Archive, ArchiveRestore, ImagePlus } from "lucide-react";
import { toast } from "sonner";
import { FileViewer } from "@/components/files/FileViewer";
import { CtxItem } from "@/components/files/FileContextMenu";
import { useFileActionDialogs } from "@/components/files/useFileActionDialogs";
import type { ItemHandlers } from "@/components/files/LibraryGrid";
import { menuPoint } from "@/components/ui/Menu";
import { AlbumFileMenu, type AlbumMenuAt } from "@/components/album/AlbumFileMenu";
import { AddToAlbumDialog } from "@/components/album/AddToAlbumDialog";
import { AlbumTile } from "@/components/album/layouts/parts";
import type { SearchItem } from "@/lib/album-api";
import type { LibraryItem } from "@/lib/library-request";
import { useArchivePhotos, useUnarchivePhotos } from "@/lib/use-albums";
import { useFavourites } from "@/lib/use-favourites";
import { useDir, useT } from "@/lib/i18n";

const EMPTY_SET = new Set<string>();
const noop = () => {};

/** The Archived label on a search tile. */
export function ArchivedBadge({ fileId }: { fileId: string }) {
  const t = useT();
  return (
    <span
      data-testid={`archived-badge-${fileId}`}
      className="pointer-events-none absolute start-1.5 top-1.5 z-[2] inline-flex items-center gap-1 rounded-full bg-black/55 px-2 py-0.5 text-[10px] font-semibold text-white backdrop-blur-sm"
    >
      <Archive size={11} aria-hidden="true" /> {t("album.label.archived")}
    </span>
  );
}

/** One group of tiles; a search's ranked results are one group without a heading. */
export interface SearchGroup {
  key: string;
  label: string | null;
  files: SearchItem[];
}

export function SearchGrid({ wsId, groups, onArchived, onChanged }: {
  wsId: string;
  groups: SearchGroup[];
  /** The rows just archived (true) or unarchived (false). */
  onArchived?: (ids: string[], archived: boolean) => void;
  /** A Files action changed something (rename, delete, move): read the results again. */
  onChanged?: () => void;
}) {
  const t = useT();
  const dir = useDir();
  const favouriteStore = useFavourites(wsId);
  const favourites = favouriteStore.ids;
  const archive = useArchivePhotos();
  const unarchive = useUnarchivePhotos();
  const [viewing, setViewing] = useState<SearchItem | null>(null);
  const [menu, setMenu] = useState<AlbumMenuAt | null>(null);
  const [albumIds, setAlbumIds] = useState<string[] | null>(null);

  const files = useMemo(() => groups.flatMap((g) => g.files), [groups]);

  const onOpen = useCallback((f: LibraryItem) => {
    // A locked file opens from Files, where its unlock prompt lives.
    if (f.lock_mode === "full_lock") return;
    setViewing(f as SearchItem);
  }, []);
  const onFavourite = useCallback((id: string) => {
    favouriteStore.toggle(id).catch(() => toast.error(t("files.error.somethingWentWrong"), { description: t("files.error.couldNotUpdateFavourites") }));
  }, [favouriteStore, t]);
  const onContextMenu = useCallback((e: ReactMouseEvent, f: LibraryItem) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ ...menuPoint(e as ReactMouseEvent<HTMLElement>, dir), file: f });
  }, [dir]);

  const dialogs = useFileActionDialogs({ wsId, onView: onOpen, onChanged });
  const handlers = useMemo<ItemHandlers>(() => ({ selectable: false, open: onOpen, toggle: noop, favourite: onFavourite, contextMenu: onContextMenu }), [onOpen, onFavourite, onContextMenu]);
  const opts = { handlers, selected: EMPTY_SET, favourites, activeId: viewing?.id ?? null, selectable: false };

  const setArchived = (f: SearchItem, to: boolean) => {
    setMenu(null);
    const write = to ? archive : unarchive;
    write.mutate({ fileIds: [f.id] }, {
      onSuccess: () => onArchived?.([f.id], to),
      onError: () => toast.error(t("files.error.somethingWentWrong")),
    });
  };

  const menuFile = menu?.file as SearchItem | undefined;

  return (
    <>
      <div className="flex flex-col gap-6">
        {groups.map((g) => (
          <section key={g.key} className="flex flex-col gap-2">
            {g.label && <h2 className="m-0 text-base font-semibold" dir="auto">{g.label}</h2>}
            <div data-search-grid className="grid grid-cols-[repeat(auto-fill,minmax(112px,1fr))] gap-1">
              {g.files.map((f) => (
                <div key={f.id} data-search-tile={f.id} className="relative">
                  <AlbumTile file={f} opts={opts} />
                  {f.archived === true && <ArchivedBadge fileId={f.id} />}
                </div>
              ))}
            </div>
          </section>
        ))}
      </div>
      {menu && menuFile && (
        <AlbumFileMenu
          at={menu}
          onClose={() => setMenu(null)}
          canLock={false}
          canHide={false}
          isFavourite={favourites.has(menuFile.id)}
          handlers={{ ...dialogs.handlersFor(menuFile), onView: () => onOpen(menuFile), onFavourite: () => onFavourite(menuFile.id) }}
          extra={
            <>
              {menuFile.lock_mode !== "full_lock" && (
                <CtxItem id="add-to-album" icon={<ImagePlus size={14} />} label={t("album.action.addToAlbum")} onClick={() => { setMenu(null); setAlbumIds([menuFile.id]); }} />
              )}
              {menuFile.archived === false && (
                <CtxItem id="archive" icon={<Archive size={14} />} label={t("album.action.archive")} disabled={archive.isPending} onClick={() => setArchived(menuFile, true)} />
              )}
              {menuFile.archived === true && (
                <CtxItem id="unarchive" icon={<ArchiveRestore size={14} />} label={t("album.action.unarchive")} disabled={unarchive.isPending} onClick={() => setArchived(menuFile, false)} />
              )}
            </>
          }
        />
      )}
      {albumIds && <AddToAlbumDialog fileIds={albumIds} onClose={() => setAlbumIds(null)} onDone={() => setAlbumIds(null)} />}
      {dialogs.element}
      {viewing && (
        <FileViewer
          file={viewing}
          files={files.filter((f) => f.lock_mode !== "full_lock")}
          workspaceId={wsId}
          onClose={() => setViewing(null)}
          onNavigate={(f) => setViewing(f as SearchItem)}
        />
      )}
    </>
  );
}
