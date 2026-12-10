// Photos stored in the album's own folder cannot just leave the album: the
// album shows everything in its folder, so the server refuses with
// in_home_folder and removes nothing. This dialog offers the two real ways
// out, and does nothing to the files until one is chosen:
//
// - Move out of this album: the Files folder picker (the album's own folder
//   left out), then PUT /api/files/:id/move for each, a few at a time. Any
//   pointer the album also held for those files is dropped afterwards.
// - Delete: "Are you sure?", then POST /api/files/batch-delete (500 a request).
//
// Both take a Live Photo's twin video along (liveTwinIds), so a pair is never split.
// Ported from apps/web/src/components/album/remove-from-album-dialog.tsx.
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { FolderInput, Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api-client";
import { Modal } from "@/components/files/Modal";
import { FolderPickerModal, type PickerFolder } from "@/components/files/FolderPickerModal";
import { removeAlbumItems } from "@/lib/album-api";
import { chunk } from "@/lib/duplicates";
import { liveTwinIds, type LivePairFields } from "@/lib/live-photos";
import { useT } from "@/lib/i18n";
import { BTN_DANGER, BTN_OUTLINE, BTN_PRIMARY } from "./buttons";

const MOVE_CONCURRENCY = 4;

/** Runs `fn` over `ids`, a few at a time; returns the ids that succeeded. */
async function eachBounded(ids: string[], fn: (id: string) => Promise<unknown>): Promise<{ ok: string[]; failed: number }> {
  const ok: string[] = [];
  let failed = 0;
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      const id = ids[next++];
      try { await fn(id); ok.push(id); } catch { failed++; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MOVE_CONCURRENCY, ids.length) }, worker));
  return { ok, failed };
}

type Step = "choose" | "pick" | "confirm-delete";

export interface RemoveFromAlbumDialogProps {
  workspaceId: string;
  albumId: string;
  homeFolderId: string | null;
  /** The photos the server named as living in the home folder. */
  fileIds: string[];
  /** The rows the album has loaded, so a Live Photo still's twin goes with it. */
  files: readonly LivePairFields[];
  onClose: () => void;
  /** After the photos were moved out or trashed. */
  onDone: () => void;
}

export function RemoveFromAlbumDialog({ workspaceId, albumId, homeFolderId, fileIds, files, onClose, onDone }: RemoveFromAlbumDialogProps) {
  const t = useT();
  const [step, setStep] = useState<Step>("choose");
  const [target, setTarget] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const count = fileIds.length;

  const { data: tree, isLoading: treeLoading, isError: treeFailed, error: treeError, refetch: refetchTree } = useQuery({
    queryKey: ["folders-tree", workspaceId],
    queryFn: () => api.get<{ ok: boolean; folders: PickerFolder[] }>(`/api/folders/tree?workspace_id=${workspaceId}`),
    enabled: step === "pick",
  });

  const close = () => { if (!busy) onClose(); };
  const finish = () => { setBusy(false); onDone(); };

  const moveTo = async (folderId: string | null) => {
    setBusy(true);
    const move = (id: string) => api.put(`/api/files/${encodeURIComponent(id)}/move`, { folder_id: folderId });
    const res = await eachBounded(fileIds, move);
    // The twin follows only a still that actually moved.
    const twins = await eachBounded(liveTwinIds(files, new Set(res.ok)), move);
    // A file can sit in the folder AND be pointed at; once it is out of the folder, drop the pointer too.
    for (const part of chunk([...res.ok, ...twins.ok])) {
      await removeAlbumItems(workspaceId, albumId, part).catch(() => 0);
    }
    if (res.failed > 0 || twins.failed > 0) toast.error(t("files.error.somethingWentWrong"));
    finish();
  };

  const trash = async () => {
    setBusy(true);
    let failed = false;
    for (const part of chunk([...fileIds, ...liveTwinIds(files, new Set(fileIds))])) {
      try { await api.post("/api/files/batch-delete", { workspace_id: workspaceId, file_ids: part }); } catch { failed = true; }
    }
    if (failed) toast.error(t("files.error.somethingWentWrong"));
    finish();
  };

  if (step === "pick") {
    return (
      <FolderPickerModal
        title={t("files.label.moveTo")}
        actionLabel={t("album.action.moveOutOfThisAlbum")}
        folders={tree?.folders ?? []}
        selectedId={target}
        excludeId={homeFolderId ?? undefined}
        isPending={busy}
        loading={treeLoading}
        failed={treeFailed}
        error={treeError}
        onRetry={() => { void refetchTree(); }}
        onSelect={setTarget}
        onConfirm={() => void moveTo(target)}
        onClose={() => { if (!busy) setStep("choose"); }}
      />
    );
  }

  return (
    <Modal onClose={close} maxWidth={448} role={step === "confirm-delete" ? "alertdialog" : "dialog"} labelledBy="remove-from-album-title">
      <div data-remove-from-album-dialog data-step={step} className="flex flex-col gap-4">
        {step === "confirm-delete" ? (
          <>
            <div className="flex flex-col gap-1">
              <h2 id="remove-from-album-title" className="m-0 text-lg font-semibold">{t("common.heading.areYouSure")}</h2>
              <p className="m-0 text-sm text-[var(--color-text-secondary)]">{t("album.description.youAreMovingCountPhotosToTrash", { count })}</p>
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" data-autofocus onClick={() => setStep("choose")} disabled={busy} className={BTN_OUTLINE}>{t("common.cancel")}</button>
              <button type="button" data-action="confirm-delete" onClick={() => void trash()} disabled={busy} className={BTN_DANGER}>
                {busy ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Trash2 size={14} aria-hidden="true" />}
                {t("common.action.moveToTrash")}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="flex flex-col gap-1">
              <h2 id="remove-from-album-title" className="m-0 text-lg font-semibold">{t("album.heading.storedInThisAlbumsFolder")}</h2>
              <p className="m-0 text-sm text-[var(--color-text-secondary)]">{t("album.description.countPhotosAreStoredInThisAlbumsFolder", { count })}</p>
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" onClick={close} disabled={busy} className={BTN_OUTLINE}>{t("common.cancel")}</button>
              <button type="button" data-action="delete" onClick={() => setStep("confirm-delete")} disabled={busy} className={BTN_OUTLINE}>
                <Trash2 size={14} aria-hidden="true" />{t("common.delete")}
              </button>
              <button type="button" data-action="move-out" onClick={() => { setTarget(null); setStep("pick"); }} disabled={busy} className={BTN_PRIMARY}>
                <FolderInput size={14} aria-hidden="true" />{t("album.action.moveOutOfThisAlbum")}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
