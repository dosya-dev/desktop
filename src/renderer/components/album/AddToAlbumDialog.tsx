// Add the selected photos to an album: the albums the member may add to
// (owner, editor or contributor; a viewer cannot), then a "New album" field
// that creates one holding exactly these photos (only for roles that may
// create folders: an album is a folder, and the server refuses the rest).
// Ported in spirit from apps/web/src/components/album/add-to-album-dialog.tsx.
import { useState, type FormEvent } from "react";
import { Images, Loader2, Plus } from "lucide-react";
import { toast } from "sonner";
import { Modal } from "@/components/files/Modal";
import { FilePreviewImage } from "@/components/files/FilePreviewImage";
import { useAddAlbumItems, useAlbums, useCreateAlbum } from "@/lib/use-albums";
import { usePermissions } from "@/lib/use-permissions";
import type { AlbumAccess } from "@/lib/album-api";
import { plural } from "@/lib/library-request";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { useT } from "@/lib/i18n";

const CAN_ADD: ReadonlySet<AlbumAccess> = new Set<AlbumAccess>(["owner", "editor", "contributor"]);

export interface AddToAlbumDialogProps {
  fileIds: string[];
  onClose: () => void;
  /** After the photos landed in an album. */
  onDone: () => void;
}

export function AddToAlbumDialog({ fileIds, onClose, onDone }: AddToAlbumDialogProps) {
  const t = useT();
  const albums = useAlbums();
  const addItems = useAddAlbumItems();
  const createAlbum = useCreateAlbum();
  const { can } = usePermissions();
  const canCreate = can("create_folders");
  const [title, setTitle] = useState("");
  const busy = addItems.isPending || createAlbum.isPending;
  const targets = (albums.data ?? []).filter((a) => CAN_ADD.has(a.access));

  const finish = (albumTitle: string) => {
    toast.success(t("album.status.addedToTitle", { title: albumTitle }));
    onDone();
    onClose();
  };
  const fail = () => toast.error(t("files.error.somethingWentWrong"));
  const addTo = (id: string, albumTitle: string) => {
    addItems.mutate({ id, fileIds }, { onSuccess: () => finish(albumTitle), onError: fail });
  };
  const onCreate = (e: FormEvent) => {
    e.preventDefault();
    const name = title.trim();
    if (!name || busy || !canCreate) return;
    createAlbum.mutate({ title: name, fileIds }, { onSuccess: () => finish(name), onError: fail });
  };

  return (
    <Modal onClose={() => { if (!busy) onClose(); }} maxWidth={448} labelledBy="add-to-album-title">
      <div className="flex flex-col gap-4">
        <h2 id="add-to-album-title" className="m-0 text-lg font-semibold">{t("album.action.addToAlbum")}</h2>

        {albums.isLoading ? (
          <div className="flex justify-center py-4" aria-busy="true"><Loader2 size={16} className="animate-spin text-[var(--color-text-muted)]" aria-hidden="true" /></div>
        ) : albums.isError && !albums.data ? (
          <ErrorState compact testId="add-to-album-error" icon={Images} cards="photos" title={t("album.error.weCouldNotLoadYourAlbums")} error={albums.error} onRetry={() => { void albums.refetch(); }} retrying={albums.isFetching} />
        ) : targets.length === 0 ? (
          <EmptyState
            size="compact"
            data-add-to-album-empty=""
            icon={Images}
            cards="photos"
            title={(albums.data ?? []).length === 0 ? t("album.empty.noAlbumsYet") : t("album.empty.noAlbumsYouCanAddTo")}
            body={canCreate ? t("album.empty.makeYourFirstOneBelowAndThesePhotosGoStraightIn", { count: fileIds.length }) : undefined}
            className="!p-0"
          />
        ) : (
          <ul className="m-0 -mx-1 flex max-h-72 list-none flex-col gap-0.5 overflow-y-auto p-0">
            {targets.map((a) => (
              <li key={a.id}>
                <button
                  type="button"
                  disabled={busy}
                  data-add-target={a.id}
                  onClick={() => addTo(a.id, a.title)}
                  className="flex w-full items-center gap-3 rounded-lg px-1 py-1.5 text-start hover:bg-[var(--color-bg-secondary)] focus-visible:outline-2 focus-visible:outline-[var(--color-primary)] disabled:opacity-60"
                >
                  <span className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-md bg-[var(--color-bg-secondary)]">
                    {a.cover ? (
                      <FilePreviewImage fileId={a.cover.file_id} fileName="cover.jpg" size={128} className="size-full object-cover"
                        fallback={<Images size={20} className="text-[var(--color-text-muted)]" aria-hidden="true" />} />
                    ) : <Images size={20} className="text-[var(--color-text-muted)]" aria-hidden="true" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium" dir="auto">{a.title}</span>
                    <span className="block text-xs text-[var(--color-text-secondary)] tabular-nums">{plural("photos", a.count)}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}

        {canCreate && (
          <form onSubmit={onCreate} className="flex flex-col gap-2 border-t pt-4" style={{ borderColor: "var(--color-border)" }}>
            <label htmlFor="album-new-title" className="text-xs font-medium text-[var(--color-text-secondary)]">{t("album.label.newAlbum")}</label>
            <div className="flex gap-2">
              <input
                id="album-new-title"
                value={title}
                maxLength={120}
                placeholder={t("album.placeholder.albumName")}
                onChange={(e) => setTitle(e.target.value)}
                dir="auto"
                className="h-9 min-w-0 flex-1 rounded-lg border bg-transparent px-3 text-sm"
                style={{ borderColor: "var(--color-border)" }}
              />
              <button
                type="submit"
                data-create-new-album
                disabled={!title.trim() || busy}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[var(--color-primary)] px-3.5 text-sm font-semibold text-white hover:bg-[var(--color-primary-hover)] disabled:opacity-50"
              >
                {createAlbum.isPending ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />}
                {t("common.action.create")}
              </button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}
