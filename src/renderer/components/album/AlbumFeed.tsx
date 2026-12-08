// What the Photos and Archive tabs share: one library feed drawn by the
// Library grid, selection with its floating bar, the Add to album dialog,
// favourites, a right-click menu and the file viewer. The tab decides the feed
// (kind, archived, filter) and what the archive action is. Ported in spirit
// from apps/web/src/components/album/feed.tsx.
//
// Archived or unarchived photos leave the list at once (hidden locally) while
// the library refetches behind them, so the grid never shows a photo that is
// no longer in this view. A write that fails keeps tiles and selection.
import { useCallback, useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { Archive, ArchiveRestore, ImagePlus, Loader2, Star, X } from "lucide-react";
import { toast } from "sonner";
import { useQueryClient } from "@tanstack/react-query";
import { LibraryGrid } from "@/components/files/LibraryGrid";
import { FileViewer } from "@/components/files/FileViewer";
import { CtxItem } from "@/components/files/FileContextMenu";
import { AlbumFileMenu, type AlbumMenuAt } from "@/components/album/AlbumFileMenu";
import { useFileActionDialogs } from "@/components/files/useFileActionDialogs";
import { menuPoint } from "@/components/ui/Menu";
import { AddToAlbumDialog } from "@/components/album/AddToAlbumDialog";
import { useLibrary } from "@/lib/use-library";
import { useArchivePhotos, useUnarchivePhotos } from "@/lib/use-albums";
import { useWorkspace } from "@/lib/workspace-context";
import { useFavourites } from "@/lib/use-favourites";
import { libraryColumnsFor } from "@/lib/file-columns";
import { LIBRARY_QUERY_ROOT, copyKind, type LibraryFeedKind, type LibraryFilter, type LibraryItem } from "@/lib/library-request";
import { useDir, useT } from "@/lib/i18n";

export interface AlbumFeedProps {
  kind: LibraryFeedKind;
  archived: "exclude" | "only";
  filter?: LibraryFilter;
  /** Archive on the Photos tab, Unarchive on the Archive tab. */
  mode: "archive" | "unarchive";
  /** Drawn when the feed is empty (after loading). */
  empty: ReactNode;
  /** Reports the feed's total once known, for the tab's header. */
  onTotal?: (total: number) => void;
}

/** Keyed by workspace and feed, so selection, viewer and hidden rows never carry over to another one. */
export function AlbumFeed(props: AlbumFeedProps) {
  const wsId = useWorkspace().active?.id ?? "";
  return <Feed key={`${wsId}|${props.kind}|${props.archived}|${props.filter ?? ""}`} wsId={wsId} {...props} />;
}

const NO_UNLOCKED = new Map<string, string>();
const noop = () => {};

function Feed({ wsId, kind, archived, filter, mode, empty, onTotal }: AlbumFeedProps & { wsId: string }) {
  const t = useT();
  const dir = useDir();
  const lib = useLibrary(wsId ? { workspaceId: wsId, kind, sort: "taken_desc", q: "", archived, ...(filter ? { filter } : {}) } : null);
  const qc = useQueryClient();
  const archive = useArchivePhotos();
  const unarchive = useUnarchivePhotos();

  const favouriteStore = useFavourites(wsId);
  const favourites = favouriteStore.ids;
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [gone, setGone] = useState<Set<string>>(() => new Set());
  const [viewing, setViewing] = useState<LibraryItem | null>(null);
  /** The photos the Add to album dialog is for: the selection, or the one a right click was on. */
  const [dialogIds, setDialogIds] = useState<string[] | null>(null);
  const [menu, setMenu] = useState<AlbumMenuAt | null>(null);

  const dialogs = useFileActionDialogs({
    wsId,
    onView: (f) => onOpen(f),
    onGone: (gIds) => {
      setGone((prev) => new Set([...prev, ...gIds]));
      setSelected((prev) => new Set([...prev].filter((x) => !gIds.includes(x))));
    },
  });

  const months = useMemo(() => {
    if (gone.size === 0) return lib.months;
    return lib.months
      .map((m) => ({ ...m, files: m.files.filter((f) => !gone.has(f.id)), count: Math.max(0, m.count - m.files.filter((f) => gone.has(f.id)).length) }))
      .filter((m) => m.files.length > 0);
  }, [lib.months, gone]);
  const files = useMemo(() => months.flatMap((m) => m.files), [months]);
  const total = Math.max(0, lib.total - (lib.files.length - files.length));
  useEffect(() => { if (!lib.isLoading) onTotal?.(total); }, [total, lib.isLoading, onTotal]);

  const toggle = useCallback((id: string) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  }), []);
  const clear = useCallback(() => setSelected(new Set()), []);

  const busy = archive.isPending || unarchive.isPending;
  const archiveToggle = (fileIds: string[]) => {
    const m = mode === "archive" ? archive : unarchive;
    m.mutate({ fileIds }, {
      onSuccess: () => {
        setGone((prev) => new Set([...prev, ...fileIds]));
        setSelected((prev) => new Set([...prev].filter((x) => !fileIds.includes(x))));
      },
      onError: () => toast.error(t("files.error.somethingWentWrong")),
    });
  };

  const favFail = () => toast.error(t("files.error.somethingWentWrong"), { description: t("files.error.couldNotUpdateFavourites") });
  // The favourites feed is a server-side filter, so a change must refetch it.
  const refreshFavourites = () => { if (filter === "favourites") void qc.invalidateQueries({ queryKey: [LIBRARY_QUERY_ROOT] }); };
  const onFavourite = (id: string) => { favouriteStore.toggle(id).then(refreshFavourites, favFail); };
  const onFavouriteSelected = () => {
    Promise.all([...selected].filter((id) => !favourites.has(id)).map((id) => favouriteStore.set(id, true))).then(() => { refreshFavourites(); clear(); }, favFail);
  };

  const onOpen = (f: LibraryItem) => {
    // A locked file opens from Files, where its unlock prompt lives.
    if (f.lock_mode === "full_lock") return;
    setViewing(f);
  };

  const menuTargets = (f: LibraryItem) => (selected.has(f.id) ? [...selected] : f.lock_mode === "full_lock" ? [] : [f.id]);
  const failed = lib.error && months.length === 0;
  const idle = !lib.isLoading && !failed && months.length === 0;
  const ids = [...selected];
  const viewable = useMemo(() => files.filter((f) => f.lock_mode !== "full_lock"), [files]);

  return (
    <>
      {failed ? (
        <div data-album-feed-error role="alert" className="flex flex-col items-center gap-3 py-20 text-center">
          <p className="m-0 text-sm font-medium">{t("files.error.yourLibraryCouldNotBeLoaded")}</p>
          <button type="button" onClick={lib.refresh} className="rounded-lg border px-3 py-1.5 text-xs hover:bg-[var(--color-bg-secondary)]" style={{ borderColor: "var(--color-border)" }}>
            {t("common.action.tryAgain")}
          </button>
        </div>
      ) : idle ? (
        <div data-album-empty>{empty}</div>
      ) : (
        <LibraryGrid
          kind={copyKind(kind)}
          months={months}
          total={total}
          loaded={files.length}
          hasMore={lib.hasMore}
          isLoading={lib.isLoading}
          isLoadingMore={lib.isLoadingMore}
          error={lib.error}
          search=""
          selected={selected}
          favourites={favourites}
          unlockedFiles={NO_UNLOCKED}
          activeId={viewing?.id ?? null}
          tileSize="small"
          layout="grid"
          columns={libraryColumnsFor(copyKind(kind))}
          onLoadMore={lib.loadMore}
          hasPrevious={lib.hasPrevious}
          isLoadingPrevious={lib.isLoadingPrevious}
          onLoadPrevious={lib.loadPrevious}
          viewKey={lib.viewKey}
          onRetry={lib.refresh}
          onUploadClick={noop}
          onOpen={onOpen}
          onToggleSelect={toggle}
          onSelectMany={(sel) => setSelected((prev) => new Set([...prev, ...sel]))}
          onFavourite={onFavourite}
          onContextMenu={(e: ReactMouseEvent, f: LibraryItem) => {
            e.preventDefault();
            e.stopPropagation();
            const at = menuPoint(e as ReactMouseEvent<HTMLElement>, dir);
            setMenu({ ...at, file: f });
          }}
        />
      )}

      {selected.size > 0 && (
        <div className="pointer-events-none sticky bottom-4 z-30 flex justify-center px-4" data-album-selection-bar>
          <div
            role="toolbar"
            aria-label={t("common.label.totalselectedSelected", { totalSelected: selected.size })}
            className="pointer-events-auto flex items-center gap-1 rounded-full border bg-[var(--color-bg)] p-1.5 ps-4 text-sm shadow-lg"
            style={{ borderColor: "var(--color-border)" }}
          >
            <span className="me-2 whitespace-nowrap font-semibold tabular-nums">{t("common.label.totalselectedSelected", { totalSelected: selected.size })}</span>
            <button type="button" data-action="add-to-album" disabled={busy} onClick={() => setDialogIds(ids)} className="inline-flex h-8 items-center gap-1.5 rounded-full px-3 hover:bg-[var(--color-bg-secondary)] disabled:opacity-50">
              <ImagePlus size={15} aria-hidden="true" />{t("album.action.addToAlbum")}
            </button>
            <button type="button" data-action={mode} disabled={busy} onClick={() => archiveToggle(ids)} className="inline-flex h-8 items-center gap-1.5 rounded-full px-3 hover:bg-[var(--color-bg-secondary)] disabled:opacity-50">
              {busy ? <Loader2 size={15} className="animate-spin" aria-hidden="true" /> : mode === "archive" ? <Archive size={15} aria-hidden="true" /> : <ArchiveRestore size={15} aria-hidden="true" />}
              {mode === "archive" ? t("album.action.archive") : t("album.action.unarchive")}
            </button>
            <button type="button" data-action="favourite" disabled={busy} onClick={onFavouriteSelected} className="inline-flex h-8 items-center gap-1.5 rounded-full px-3 hover:bg-[var(--color-bg-secondary)] disabled:opacity-50">
              <Star size={15} aria-hidden="true" />{t("files.label.addToFavourites")}
            </button>
            <button type="button" data-action="clear" onClick={clear} aria-label={t("common.action.clear")} title={t("common.action.clear")} className="inline-flex size-8 items-center justify-center rounded-full hover:bg-[var(--color-bg-secondary)]">
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {menu && (
        <AlbumFileMenu
          at={menu}
          onClose={() => setMenu(null)}
          canLock={lib.canLock}
          canHide={lib.canHide}
          isFavourite={favourites.has(menu.file.id)}
          handlers={{
            ...dialogs.handlersFor(menu.file),
            onView: () => onOpen(menu.file),
            onFavourite: () => onFavourite(menu.file.id),
          }}
          extra={
            <>
              <CtxItem id="add-to-album" icon={<ImagePlus size={14} />} label={t("album.action.addToAlbum")} onClick={() => { setMenu(null); { const ids = menuTargets(menu.file); if (ids.length) setDialogIds(ids); } }} />
              <CtxItem
                id={mode}
                icon={mode === "archive" ? <Archive size={14} /> : <ArchiveRestore size={14} />}
                label={mode === "archive" ? t("album.action.archive") : t("album.action.unarchive")}
                disabled={busy}
                onClick={() => { setMenu(null); archiveToggle(menuTargets(menu.file)); }}
              />
            </>
          }
        />
      )}

      {dialogIds && <AddToAlbumDialog fileIds={dialogIds} onClose={() => setDialogIds(null)} onDone={clear} />}
      {dialogs.element}
      {viewing && (
        <FileViewer
          file={viewing}
          files={viewable}
          workspaceId={wsId}
          onClose={() => setViewing(null)}
          onNavigate={(f) => setViewing(f as LibraryItem)}
        />
      )}
    </>
  );
}
