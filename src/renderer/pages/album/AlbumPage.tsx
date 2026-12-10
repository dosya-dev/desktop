// Album > one album (/album/:id): the header (AlbumHeader), the photos drawn
// by the album's kind (layoutOf: Gallery, Trip, Story or Board, each a body
// on the same AlbumBodyProps),
// selection with Remove from album, the Files right-click menu with Remove
// from album, Share, Change kind, Add photos, Delete and the viewer.
// Ported in spirit from apps/web/src/pages/album/album-detail.tsx; Upload
// into the album's folder is out of scope on desktop.
//
// Roles: owner and editor manage (rename, Share, Change kind, Add photos,
// select and Remove); a contributor may add; a viewer only views. Only the
// owner deletes. A fully locked photo opens nothing here (its unlock prompt
// lives in Files). Photos stored in the album's own folder cannot just leave
// it, so Remove sends those through the move-or-delete dialog.
//
// Share links (album_links_enabled): "Share link…" opens AlbumLinkDialog for
// an owner or editor with create_share_links; "Link activity" opens the
// read-only LinkActivityPanel (delete and block where the link's server `can.moderate` allows).
import { useCallback, useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { ImageMinus, Images, Loader2, X } from "lucide-react";
import { toast } from "sonner";
import { FileViewer } from "@/components/files/FileViewer";
import { CtxItem } from "@/components/files/FileContextMenu";
import { useFileActionDialogs } from "@/components/files/useFileActionDialogs";
import { menuPoint } from "@/components/ui/Menu";
import { AlbumFileMenu, type AlbumMenuAt } from "@/components/album/AlbumFileMenu";
import { AlbumHeader } from "@/components/album/AlbumHeader";
import { AddPhotosDialog } from "@/components/album/AddPhotosDialog";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState, isNotFoundError } from "@/components/ErrorState";
import { AlbumMembersDialog, useWorkspaceRoster } from "@/components/album/AlbumMembersDialog";
import { ChangeKindDialog } from "@/components/album/ChangeKindDialog";
import { DeleteAlbumDialog } from "@/components/album/DeleteAlbumDialog";
import { RemoveFromAlbumDialog } from "@/components/album/RemoveFromAlbumDialog";
import { AlbumLinkDialog } from "@/components/album/AlbumLinkDialog";
import { LinkActivityPanel } from "@/components/album/LinkActivityPanel";
import { GalleryBody } from "@/components/album/layouts/GalleryBody";
import { TripBody, splitLocked } from "@/components/album/layouts/TripBody";
import { StoryBody } from "@/components/album/layouts/StoryBody";
import { BoardBody } from "@/components/album/layouts/BoardBody";
import type { AlbumBodyProps } from "@/components/album/layouts/types";
import {
  albumsQueryKey, useAlbum, useAlbumItems, useAlbumPlaces, useDeleteAlbum, useRemoveAlbumItems, useUpdateAlbum,
} from "@/lib/use-albums";
import { InHomeFolderError, type AlbumAccess } from "@/lib/album-api";
import { layoutOf, type AlbumLayout } from "@/lib/album-layout";
import { tripSummary } from "@/lib/album-places";
import { useFavourites } from "@/lib/use-favourites";
import { useAlbumLinksEnabled } from "@/lib/use-album-enabled";
import { useAlbumLinks } from "@/lib/use-album-links";
import { usePermissions } from "@/lib/use-permissions";
import { useWorkspace } from "@/lib/workspace-context";
import { LIBRARY_QUERY_ROOT, plural, type LibraryItem } from "@/lib/library-request";
import { useDir, useT } from "@/lib/i18n";

const MANAGE: ReadonlySet<AlbumAccess> = new Set<AlbumAccess>(["owner", "editor"]);
const ADD: ReadonlySet<AlbumAccess> = new Set<AlbumAccess>(["owner", "editor", "contributor"]);
const noop = () => {};

export function AlbumPage() {
  const { id = "" } = useParams<{ id: string }>();
  const wsId = useWorkspace().active?.id ?? "";
  // Keyed, so selection, dialogs and the rename field never carry over to another album.
  return <AlbumDetail key={`${wsId}|${id}`} albumId={id} wsId={wsId} />;
}

type Dialog = "share" | "kind" | "add" | "delete" | "link" | "activity" | null;

function AlbumDetail({ albumId, wsId }: { albumId: string; wsId: string }) {
  const t = useT();
  const dir = useDir();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const detail = useAlbum(albumId);
  const album = detail.data?.album;
  const access = detail.data?.access;
  const members = useMemo(() => detail.data?.members ?? [], [detail.data?.members]);
  const home = detail.data?.home_folder;
  const layout = layoutOf(album ?? {});
  // Board is upload order, shown as "newest first"; the other kinds follow the album's sort.
  const items = useAlbumItems(album ? albumId : null, layout === "board" ? "uploaded_desc" : (album?.sort_mode ?? "taken_desc"));
  // The Trip header's days and places; the same cached query the Trip body reads, with locked photos out of their places.
  const tripPlaces = useAlbumPlaces(layout === "trip" ? albumId : null);
  const trip = useMemo(() => {
    const split = splitLocked(tripPlaces.data?.sections ?? []);
    return tripSummary(split.places, [...(tripPlaces.data?.noLocation ?? []), ...split.locked]);
  }, [tripPlaces.data]);
  const favouriteStore = useFavourites(wsId);
  const update = useUpdateAlbum();
  const remove = useRemoveAlbumItems();
  const del = useDeleteAlbum();

  const canManage = !!access && MANAGE.has(access);
  const canAdd = !!access && ADD.has(access);
  const isOwner = access === "owner";
  const linksOn = useAlbumLinksEnabled();
  const canCreateShareLinks = usePermissions().can("create_share_links");
  const albumLinks = useAlbumLinks(albumId, linksOn && !!album);
  const links = albumLinks.data ?? [];

  // Names for the member avatars; only asked for when someone is on the album.
  const roster = useWorkspaceRoster(members.some((m) => m.principal_type === "user"));
  const names = useMemo(() => new Map(roster.members.map((m) => [m.user_id, m.name])), [roster.members]);

  // ?activity=<linkId>: an album link notice (packages/shared action-path.ts) opens Link activity on that link.
  const [searchParams] = useSearchParams();
  const activityParam = searchParams.get("activity");
  const [dialog, setDialog] = useState<Dialog>(() => (activityParam ? "activity" : null));
  useEffect(() => {
    if (activityParam) setDialog("activity");
  }, [activityParam]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [homeIds, setHomeIds] = useState<string[] | null>(null);
  const [viewing, setViewing] = useState<LibraryItem | null>(null);
  const [menu, setMenu] = useState<AlbumMenuAt | null>(null);
  // The files the body shows, in its order. Tagged with the layout, so a kind
  // change never keeps another body's list; Gallery reports nothing.
  const [bodyFiles, setBodyFiles] = useState<{ layout: AlbumLayout; files: LibraryItem[] } | null>(null);
  // The same files again (a feed that hands over a fresh array) keep the state as it is, so no render loop.
  const onFilesChange = useCallback((f: LibraryItem[]) => setBodyFiles((prev) => (
    prev?.layout === layout && prev.files.length === f.length && prev.files.every((x, i) => x === f[i]) ? prev : { layout, files: f }
  )), [layout]);
  const files = bodyFiles?.layout === layout ? bodyFiles.files : items.files;

  const refreshAll = useCallback(() => {
    void qc.invalidateQueries({ queryKey: albumsQueryKey(wsId) });
    void qc.invalidateQueries({ queryKey: [LIBRARY_QUERY_ROOT, wsId] });
  }, [qc, wsId]);

  const toggle = useCallback((fid: string) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(fid)) next.delete(fid); else next.add(fid);
    return next;
  }), []);
  const selectMany = useCallback((ids: string[]) => setSelected((prev) => new Set([...prev, ...ids])), []);
  const clear = useCallback(() => setSelected(new Set()), []);

  const onOpen = (f: LibraryItem) => {
    // A locked file opens from Files, where its unlock prompt lives.
    if (f.lock_mode === "full_lock") return;
    setViewing(f);
  };
  const fail = () => toast.error(t("files.error.somethingWentWrong"));
  const onFavourite = (fid: string) => { favouriteStore.toggle(fid).catch(fail); };

  const dialogs = useFileActionDialogs({
    wsId,
    onView: onOpen,
    onGone: (gone) => setSelected((prev) => new Set([...prev].filter((x) => !gone.includes(x)))),
    onChanged: refreshAll,
  });

  // Gone or not ours (404/403): say so, no retry. Anything else is a failed read that can be asked again.
  if (detail.isError && !detail.data && !isNotFoundError(detail.error)) {
    return <ErrorState testId="album-error" icon={Images} cards="photos" title={t("album.error.weCouldNotLoadThisAlbum")} error={detail.error} onRetry={() => { void detail.refetch(); }} retrying={detail.isFetching} />;
  }
  if (detail.isError && !detail.data) {
    return (
      <EmptyState
        data-album-not-found=""
        icon={Images}
        cards="photos"
        title={t("album.empty.albumNotFound")}
        body={t("album.empty.itMayHaveBeenDeletedOrYouNoLongerHaveAccess")}
        primary={{ label: t("album.action.backToAlbums"), onClick: () => navigate("/album") }}
      />
    );
  }
  if (!album || !access || !home) {
    return (
      <div className="flex flex-col gap-5 px-7 py-5" aria-busy="true" data-album-loading>
        <div className="h-9 w-72 animate-pulse rounded-lg bg-[var(--color-bg-tertiary)]" />
        <div className="grid grid-cols-[repeat(auto-fill,minmax(148px,1fr))] gap-1.5">
          {Array.from({ length: 12 }, (_, i) => <div key={i} className="aspect-square animate-pulse rounded-lg bg-[var(--color-bg-tertiary)]" />)}
        </div>
      </div>
    );
  }

  const onRemove = (ids: string[]) => {
    remove.mutate({ id: albumId, fileIds: ids }, {
      onSuccess: () => {
        toast.success(t("album.status.removedFromAlbum"));
        setSelected((prev) => new Set([...prev].filter((x) => !ids.includes(x))));
      },
      onError: (err) => {
        // Part of a big selection may have gone before the failure, so the album refreshes either way.
        refreshAll();
        if (!(err instanceof InHomeFolderError)) { fail(); return; }
        // Every pointer outside the folder is already removed; the ones stored
        // in the folder wait for the member's choice, and only they stay selected.
        const inFolder = new Set(err.fileIds);
        setSelected((prev) => new Set([...prev].filter((x) => inFolder.has(x) || !ids.includes(x))));
        setHomeIds(err.fileIds);
      },
    });
  };

  const onRename = (title: string) => update.mutate({ id: albumId, patch: { title } }, { onError: fail });
  const onDelete = (keepFolder: boolean) => {
    del.mutate({ id: albumId, keepFolder }, { onSuccess: () => navigate("/album"), onError: fail });
  };

  const meta = items.months.length > 0 || !items.isLoading
    ? [
      ...(layout === "trip" && trip.range ? [trip.range] : []),
      plural("photos", items.total),
      ...(layout === "trip" && trip.places > 0 ? [t("album.label.countPlaces", { count: trip.places })] : []),
      ...(layout === "board" ? [t("album.label.newestFirst")] : []),
    ].join(" · ")
    : "";

  const bodyProps: AlbumBodyProps = {
    albumId,
    items,
    selected,
    selectable: canManage,
    favourites: favouriteStore.ids,
    activeId: viewing?.id ?? null,
    onOpen,
    onToggleSelect: canManage ? toggle : noop,
    onSelectMany: canManage ? selectMany : noop,
    onFavourite,
    onContextMenu: (e: ReactMouseEvent, f: LibraryItem) => {
      e.preventDefault();
      e.stopPropagation();
      setMenu({ ...menuPoint(e as ReactMouseEvent<HTMLElement>, dir), file: f });
    },
    onFilesChange,
  };
  const body = layout === "trip" ? <TripBody {...bodyProps} />
    : layout === "story" ? <StoryBody {...bodyProps} album={album} canEdit={canManage} />
    : layout === "board" ? <BoardBody {...bodyProps} />
    : <GalleryBody {...bodyProps} />;

  return (
    <div className="flex flex-col gap-5 px-7 py-5">
      <AlbumHeader
        album={album}
        layout={layout}
        members={members}
        names={names}
        meta={meta}
        folderTrashed={home.state === "trashed"}
        canManage={canManage}
        canAdd={canAdd}
        isOwner={isOwner}
        onRename={onRename}
        onShare={() => setDialog("share")}
        onChangeKind={() => setDialog("kind")}
        onAddPhotos={() => setDialog("add")}
        onDelete={() => setDialog("delete")}
        linksOn={linksOn}
        canCreateShareLinks={canCreateShareLinks}
        links={links}
        onShareLink={() => setDialog("link")}
        onLinkActivity={() => setDialog("activity")}
      />

      <div data-album-body={layout}>{body}</div>

      {canManage && selected.size > 0 && (
        <div className="pointer-events-none sticky bottom-4 z-30 flex justify-center px-4" data-album-selection-bar>
          <div
            role="toolbar"
            aria-label={t("common.label.totalselectedSelected", { totalSelected: selected.size })}
            className="pointer-events-auto flex items-center gap-1 rounded-full border border-[var(--color-border)] bg-[var(--color-bg)] p-1.5 ps-4 text-sm shadow-lg"
          >
            <span className="me-2 whitespace-nowrap font-semibold tabular-nums">{t("common.label.totalselectedSelected", { totalSelected: selected.size })}</span>
            <button type="button" data-action="remove-from-album" disabled={remove.isPending} onClick={() => onRemove([...selected])} className="inline-flex h-8 items-center gap-1.5 rounded-full px-3 hover:bg-[var(--color-bg-secondary)] disabled:opacity-50">
              {remove.isPending ? <Loader2 size={15} className="animate-spin" aria-hidden="true" /> : <ImageMinus size={15} aria-hidden="true" />}
              {t("album.action.removeFromAlbum")}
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
          canLock={items.canLock}
          canHide={items.canHide}
          isFavourite={favouriteStore.ids.has(menu.file.id)}
          handlers={{
            ...dialogs.handlersFor(menu.file),
            onView: () => onOpen(menu.file),
            onFavourite: () => onFavourite(menu.file.id),
          }}
          extra={canManage ? (
            <CtxItem
              id="remove-from-album"
              icon={<ImageMinus size={14} />}
              label={t("album.action.removeFromAlbum")}
              disabled={remove.isPending}
              onClick={() => { setMenu(null); onRemove(selected.has(menu.file.id) ? [...selected] : [menu.file.id]); }}
            />
          ) : undefined}
        />
      )}

      {canManage && dialog === "share" && (
        <AlbumMembersDialog albumId={albumId} ownerId={album.created_by} members={members} onClose={() => setDialog(null)} />
      )}
      {linksOn && canManage && canCreateShareLinks && dialog === "link" && (
        <AlbumLinkDialog albumId={albumId} onClose={() => setDialog(null)} />
      )}
      {linksOn && links.length > 0 && dialog === "activity" && (
        <LinkActivityPanel albumId={albumId} links={links} initialLinkId={activityParam} onClose={() => setDialog(null)} />
      )}
      {canManage && dialog === "kind" && <ChangeKindDialog album={album} onClose={() => setDialog(null)} />}
      {canAdd && dialog === "add" && <AddPhotosDialog albumId={albumId} albumTitle={album.title} onClose={() => setDialog(null)} />}
      {isOwner && dialog === "delete" && (
        <DeleteAlbumDialog title={album.title} busy={del.isPending} onConfirm={onDelete} onClose={() => setDialog(null)} />
      )}
      {homeIds && (
        <RemoveFromAlbumDialog
          workspaceId={wsId}
          albumId={albumId}
          homeFolderId={home.id}
          fileIds={homeIds}
          files={files}
          onClose={() => setHomeIds(null)}
          onDone={() => { setHomeIds(null); clear(); refreshAll(); }}
        />
      )}
      {dialogs.element}

      {viewing && (
        <FileViewer
          file={viewing}
          files={files.filter((f) => f.lock_mode !== "full_lock")}
          workspaceId={wsId}
          onClose={() => setViewing(null)}
          onNavigate={(f) => setViewing(f as LibraryItem)}
        />
      )}
    </div>
  );
}
