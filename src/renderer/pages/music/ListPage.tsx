/**
 * Music > one playlist or music album (/music/lists/:id), the Desktop app ·
 * Playlist board: the cover, title and details; Play, Shuffle, Share and the
 * "Keep on this Mac" switch (KeepSwitch); the song table (#, Title, Artist, Album, Added
 * by, Time) with the playing row lit; and Up next on the right, read from the
 * player queue. Ported from apps/web/src/pages/music/list-detail.tsx.
 *
 * What a member can do follows their access: everybody listens; contributors
 * add songs (and upload, on an album); editors also reorder (drag, or Move
 * up / Move down from the keyboard), remove and edit the details; only the
 * owner shares or deletes (an album asks whether its folder stays).
 *
 * A reorder shows at once and is sent as the visible songs in their new
 * order (the server keeps the songs this member cannot open in their slots).
 * If the list changed under the member (StaleOrderError) the page reloads it
 * and says so.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Disc3, ListMusic, Loader2, Pencil, Play, Plus, Share2, Shuffle, Trash2, Upload, X } from "lucide-react";
import { toast } from "sonner";
import { Modal } from "@/components/files/Modal";
import { AddSongsDialog } from "@/components/music/AddSongsDialog";
import { albumLabel, ListChips } from "@/components/music/ListCard";
import { ListCover } from "@/components/music/ListCover";
import { KeepSwitch } from "@/components/music/KeepSwitch";
import { ListFormDialog } from "@/components/music/ListFormDialog";
import { ShareDialog } from "@/components/music/ShareDialog";
import { SongTable, moved, songTitle } from "@/components/music/SongTable";
import { UpNextPanel } from "@/components/music/UpNextPanel";
import { listDuration } from "@/components/music/format";
import { itemToTrack } from "@/components/music/queue-tracks";
import { BTN_DANGER, BTN_OUTLINE, MusicEmpty, PAGE, RowSkeletons, Skeleton } from "@/components/music/ui";
import { isAudio } from "@/lib/file-type";
import { ErrorState, isNotFoundError } from "@/components/ErrorState";
import { useT } from "@/lib/i18n";
import { ensureMusicHomeFolder, StaleOrderError, type MusicAccess, type MusicItem, type MusicList } from "@/lib/music-api";
import { addAlbumSongs } from "@/lib/music-album-upload";
import {
  MUSIC_QUERY_ROOT, musicQueryKey, useDeleteMusicList, useMusicItems, useMusicList, useMusicRoster, useRemoveMusicItems, useReorderMusicItems,
} from "@/lib/use-music";
import { useWorkspace } from "@/lib/workspace-context";
import { useMusicPlayer } from "@/stores/music-player";

const EDIT: ReadonlySet<MusicAccess> = new Set<MusicAccess>(["owner", "editor"]);
const CONTRIBUTE: ReadonlySet<MusicAccess> = new Set<MusicAccess>(["owner", "editor", "contributor"]);

export function ListPage() {
  const { id = "" } = useParams<{ id: string }>();
  const ws = useWorkspace().active?.id ?? "";
  // Keyed, so dialogs and a half-made reorder never carry over to another list or workspace.
  return <ListDetail key={`${ws}|${id}`} listId={id} ws={ws} />;
}

// size-6: 24px, the WCAG 2.2 minimum target (2.5.8); p-1 around a 14px icon was 22px.
const ICON_BTN =
  "inline-flex size-6 items-center justify-center rounded text-[var(--color-text-muted)] hover:bg-[var(--color-bg-secondary)] hover:text-[var(--color-text)] focus-visible:outline-2 focus-visible:outline-[var(--color-primary)] disabled:opacity-30";

function ListDetail({ listId, ws }: { listId: string; ws: string }) {
  const t = useT();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const detail = useMusicList(listId);
  const itemsQuery = useMusicItems(listId);
  const reorder = useReorderMusicItems();
  const remove = useRemoveMusicItems();
  const del = useDeleteMusicList();
  const currentFileId = useMusicPlayer((s) => s.queue[s.index]?.fileId ?? null);

  const list = detail.data?.list;
  const access = list?.access;
  const canEdit = !!access && EDIT.has(access);
  const canAdd = !!access && CONTRIBUTE.has(access);
  const isOwner = access === "owner";
  const isAlbum = list?.kind === "album";

  // Names for the "Added by" column; a role that may not list members just sees it blank.
  const roster = useMusicRoster(!!list);
  const names = useMemo(() => new Map(roster.members.map((m) => [m.user_id, m.name])), [roster.members]);

  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const uploadInput = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // The order the member just chose, shown until the server has it (or has refused it).
  const [pendingOrder, setPendingOrder] = useState<string[] | null>(null);

  const fetched = itemsQuery.data?.items;
  const items = useMemo(() => {
    if (!fetched) return [];
    if (!pendingOrder) return fetched;
    const byId = new Map(fetched.map((i) => [i.file_id, i]));
    const ordered = pendingOrder.map((fid) => byId.get(fid)).filter((i): i is MusicItem => !!i);
    return ordered.length === fetched.length ? ordered : fetched;
  }, [fetched, pendingOrder]);
  const existing = useMemo(() => new Set(items.map((i) => i.file_id)), [items]);

  // Gone or not ours: say so, no retry. Anything else is a failed read that can be asked again.
  if (detail.isError && !detail.data && !isNotFoundError(detail.error)) {
    return <ErrorState testId="list-error" icon={ListMusic} cards="rows" title={t("music.error.couldNotLoadThisList")} error={detail.error} onRetry={() => { void detail.refetch(); }} retrying={detail.isFetching} />;
  }
  if ((detail.isError && !detail.data) || (detail.isSuccess && !list)) {
    return <MusicEmpty icon={ListMusic} title={t("music.empty.playlistNotFound")} description={t("music.description.listNotFound")} />;
  }
  if (!list) {
    return (
      <div className={PAGE} aria-busy="true">
        <div className="flex gap-6"><Skeleton className="size-44 !rounded-2xl" /><Skeleton className="h-10 w-72" /></div>
        <RowSkeletons />
      </div>
    );
  }

  const tracks = items.map((i) => itemToTrack(i, listId));
  const playFrom = (index: number) => useMusicPlayer.getState().playQueue(tracks, index);
  const onShuffle = () => {
    if (tracks.length === 0) return;
    useMusicPlayer.setState({ shuffle: true });
    useMusicPlayer.getState().playQueue(tracks, Math.floor(Math.random() * tracks.length));
  };

  const onReorder = (ids: string[]) => {
    setPendingOrder(ids);
    reorder.mutate({ id: listId, fileIds: ids }, {
      onSuccess: () => {
        // Write the order into the cache so the old one never flashes back while the refetch is on its way.
        qc.setQueryData<{ items: MusicItem[]; hiddenCount: number }>([MUSIC_QUERY_ROOT, ws, "items", listId], (old) => {
          if (!old) return old;
          const byId = new Map(old.items.map((i) => [i.file_id, i]));
          const next = ids.map((fid) => byId.get(fid)).filter((i): i is MusicItem => !!i);
          return next.length === old.items.length ? { ...old, items: next } : old;
        });
        setPendingOrder((cur) => (cur === ids ? null : cur));
      },
      onError: (err) => {
        setPendingOrder((cur) => (cur === ids ? null : cur));
        void qc.invalidateQueries({ queryKey: musicQueryKey(ws) });
        toast.error(err instanceof StaleOrderError ? t("music.status.playlistChanged") : t("common.error.somethingWentWrong"));
      },
    });
  };
  const moveRow = (from: number, to: number) => {
    if (to < 0 || to >= items.length || from === to) return;
    onReorder(moved(items.map((i) => i.file_id), from, to));
  };
  const onRemove = (fileId: string) => {
    remove.mutate({ id: listId, fileIds: [fileId] }, { onError: () => toast.error(t("common.error.somethingWentWrong")) });
  };

  const onPickUpload = async (files: FileList | null) => {
    const all = files ? Array.from(files) : [];
    if (uploadInput.current) uploadInput.current.value = "";
    const audio = all.filter((f) => isAudio(f.name));
    if (audio.length < all.length) toast.error(t("music.error.onlyAudioFiles"));
    if (audio.length === 0) return;
    const refresh = () => { void qc.invalidateQueries({ queryKey: musicQueryKey(ws) }); };
    try {
      const folderId = await ensureMusicHomeFolder(ws, listId);
      const r = await addAlbumSongs({ workspaceId: ws, listId, folderId, picks: audio.map((file) => ({ file })), onAdded: refresh });
      if (r.failedUploads > 0 || r.addFailed) toast.error(t("music.status.someUploadsFailed"));
    } catch {
      toast.error(t("common.error.somethingWentWrong"));
    } finally {
      refresh();
    }
  };

  const onDelete = (keepFolder: boolean) => {
    del.mutate({ id: listId, keepFolder }, {
      onSuccess: () => { if (mounted.current) navigate(isAlbum ? "/music/albums" : "/music/playlists"); },
      onError: () => toast.error(t("common.error.somethingWentWrong")),
    });
  };

  const songsLine = `${t("music.label.countSongs", { count: list.song_count })}, ${listDuration(list.duration_ms, t)}`;
  const meta = [
    songsLine,
    isAlbum ? list.genre : null,
    list.owner_name ? t("music.label.madeByOwner", { owner: list.owner_name }) : isOwner ? t("music.label.byYou") : null,
  ].filter(Boolean).join(" · ");
  const canUpload = isAlbum && canAdd && detail.data?.home_folder?.can_upload !== false;
  const hiddenCount = itemsQuery.data?.hiddenCount ?? 0;

  const rowEnd = canEdit
    ? (item: MusicItem, index: number) => {
        const title = songTitle(item);
        const stop = (e: { stopPropagation(): void }) => e.stopPropagation();
        return (
          <span role="group" aria-label={title} className="ms-1 flex items-center" data-row-actions={item.file_id}>
            <button type="button" className={ICON_BTN} aria-label={t("music.action.moveUp")} title={t("music.action.moveUp")} disabled={index === 0 || reorder.isPending}
              onClick={(e) => { stop(e); moveRow(index, index - 1); }} onKeyDown={stop} data-action="move-up">
              <ArrowUp className="size-3.5" aria-hidden="true" />
            </button>
            <button type="button" className={ICON_BTN} aria-label={t("music.action.moveDown")} title={t("music.action.moveDown")} disabled={index === items.length - 1 || reorder.isPending}
              onClick={(e) => { stop(e); moveRow(index, index + 1); }} onKeyDown={stop} data-action="move-down">
              <ArrowDown className="size-3.5" aria-hidden="true" />
            </button>
            <button type="button" className={ICON_BTN} aria-label={t("common.action.removeFromList")} title={t("common.action.removeFromList")}
              onClick={(e) => { stop(e); onRemove(item.file_id); }} onKeyDown={stop} data-action="remove">
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </span>
        );
      }
    : undefined;

  return (
    <div className={PAGE} data-music-page="list" data-access={list.access}>
      <header className="flex flex-col gap-5 sm:flex-row sm:items-end">
        <ListCover fileIds={list.cover_file_ids} coverFileId={list.cover_file_id} size="hero" kind={list.kind} />
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold uppercase tracking-widest text-[var(--color-text-muted)]">{isAlbum ? albumLabel(list, t) : t("music.label.playlist")}</span>
            <ListChips list={list} />
          </div>
          <h1 className="truncate text-4xl font-bold tracking-tight" dir="auto">{list.title}</h1>
          {isAlbum && list.artist && <p className="truncate text-lg font-medium text-[var(--color-text-secondary)]" dir="auto">{list.artist}</p>}
          {list.description && <p className="max-w-prose text-sm text-[var(--color-text-secondary)]" dir="auto">{list.description}</p>}
          <p className="text-sm text-[var(--color-text-secondary)] tabular-nums" dir="auto" data-testid="list-meta">{meta}</p>
        </div>
      </header>

      <div className="flex flex-wrap items-center gap-2" data-testid="list-actions">
        <button
          type="button"
          className="inline-flex size-11 items-center justify-center rounded-full bg-[var(--color-primary)] text-[var(--color-primary-fg)] transition-colors hover:bg-[var(--color-primary-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-primary)] disabled:opacity-50"
          onClick={() => playFrom(0)}
          disabled={tracks.length === 0}
          aria-label={t("music.action.play")}
          title={t("music.action.play")}
          data-action="play"
        >
          <Play className="size-5 fill-current rtl:-scale-x-100" aria-hidden="true" />
        </button>
        <button type="button" className={BTN_OUTLINE} style={{ borderColor: "var(--color-border)" }} onClick={onShuffle} disabled={tracks.length === 0} data-action="shuffle">
          <Shuffle className="size-4" aria-hidden="true" /> {t("music.action.shuffle")}
        </button>
        {canAdd && (
          <button type="button" className={BTN_OUTLINE} style={{ borderColor: "var(--color-border)" }} onClick={() => setAdding(true)} data-action="add-songs">
            <Plus className="size-4" aria-hidden="true" /> {t("music.action.addSongs")}
          </button>
        )}
        {canUpload && (
          <>
            <button type="button" className={BTN_OUTLINE} style={{ borderColor: "var(--color-border)" }} onClick={() => uploadInput.current?.click()} data-action="upload-songs">
              <Upload className="size-4" aria-hidden="true" /> {t("common.action.upload")}
            </button>
            <input ref={uploadInput} type="file" multiple accept="audio/*" className="sr-only" tabIndex={-1} aria-label={t("common.action.upload")} data-testid="list-upload-input" onChange={(e) => { void onPickUpload(e.target.files); }} />
          </>
        )}
        {isOwner && (
          <button type="button" className={BTN_OUTLINE} style={{ borderColor: "var(--color-border)" }} onClick={() => setSharing(true)} data-action="share">
            <Share2 className="size-4" aria-hidden="true" /> {t("files.action.share")}
          </button>
        )}
        {canEdit && (
          <button type="button" className={BTN_OUTLINE} style={{ borderColor: "var(--color-border)" }} onClick={() => setEditing(true)} data-action="edit">
            <Pencil className="size-4" aria-hidden="true" /> {isAlbum ? t("music.action.editAlbum") : t("music.heading.editPlaylist")}
          </button>
        )}
        {isOwner && (
          <button type="button" className={BTN_OUTLINE} style={{ borderColor: "var(--color-border)" }} onClick={() => setDeleting(true)} data-action="delete">
            <Trash2 className="size-4" aria-hidden="true" /> {isAlbum ? t("music.action.deleteAlbum") : t("music.action.deletePlaylist")}
          </button>
        )}
        {/* Keep on this Mac (the offline cache in main, src/main/music-cache.ts). */}
        <KeepSwitch listId={listId} ws={ws} items={items} ready={itemsQuery.isSuccess} />
      </div>

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_17rem]">
        <div className="flex min-w-0 flex-col gap-4">
          {itemsQuery.isLoading ? (
            <RowSkeletons />
          ) : itemsQuery.isError && !itemsQuery.data ? (
            <ErrorState testId="list-songs-error" icon={ListMusic} cards="rows" title={t("music.error.couldNotLoadTheSongs")} error={itemsQuery.error} onRetry={() => { void itemsQuery.refetch(); }} retrying={itemsQuery.isFetching} />
          ) : items.length === 0 && hiddenCount === 0 ? (
            <MusicEmpty
              icon={isAlbum ? Disc3 : ListMusic}
              title={isAlbum ? t("music.empty.noSongsInThisAlbum") : t("music.empty.noSongsInThisPlaylist")}
              description={t("music.description.songsStayInFiles")}
              primary={canAdd ? { label: t("music.action.addSongs"), icon: Plus, onClick: () => setAdding(true), testId: "list-empty-add" } : undefined}
            />
          ) : (
            <SongTable
              items={items}
              currentFileId={currentFileId}
              numbering="index"
              showAddedBy
              nameOf={(uid) => names.get(uid) ?? null}
              hiddenCount={hiddenCount}
              onPlay={playFrom}
              rowEnd={rowEnd}
              onDragMove={canEdit && !reorder.isPending ? moveRow : undefined}
            />
          )}
        </div>
        <UpNextPanel />
      </div>

      {sharing && isOwner && <ShareDialog list={list} onClose={() => setSharing(false)} />}
      {adding && <AddSongsDialog listId={listId} existingIds={existing} onClose={() => setAdding(false)} />}
      {editing && <ListFormDialog kind={list.kind} list={list} onClose={() => setEditing(false)} />}

      {deleting && (
        <Modal onClose={() => { if (!del.isPending) setDeleting(false); }} role="alertdialog" labelledBy="music-delete-title" describedBy="music-delete-desc">
          <div className="flex flex-col gap-4" data-testid="delete-list-dialog">
            <h2 id="music-delete-title" className="text-lg font-semibold">{t("common.heading.areYouSure")}</h2>
            <p id="music-delete-desc" className="text-sm text-[var(--color-text-secondary)]" dir="auto">
              {isAlbum ? t("music.description.youAreDeletingTheAlbumTitle", { title: list.title }) : t("music.description.youAreDeletingThePlaylistTitle", { title: list.title })}
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" className={BTN_OUTLINE} style={{ borderColor: "var(--color-border)" }} onClick={() => setDeleting(false)} disabled={del.isPending}>
                {t("common.cancel")}
              </button>
              {isAlbum ? (
                <>
                  <button type="button" className={BTN_DANGER} onClick={() => onDelete(false)} disabled={del.isPending} data-action="delete-album-and-folder">
                    {t("music.action.deleteAlbumAndFolder")}
                  </button>
                  <button type="button" className={BTN_DANGER} onClick={() => onDelete(true)} disabled={del.isPending} data-action="delete-album-keep-folder">
                    {del.isPending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
                    {t("music.action.deleteAlbumKeepFolder")}
                  </button>
                </>
              ) : (
                <button type="button" className={BTN_DANGER} onClick={() => onDelete(true)} disabled={del.isPending} data-action="confirm-delete-list">
                  {del.isPending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
                  {t("music.action.deletePlaylist")}
                </button>
              )}
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
