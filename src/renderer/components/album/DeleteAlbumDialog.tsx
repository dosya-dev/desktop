// Delete album: "Are you sure?" with "Keep the folder and its files" ticked
// by default, as on web. Owner only (the page hides the button otherwise).
import { useState } from "react";
import { Loader2 } from "lucide-react";
import { Modal } from "@/components/files/Modal";
import { useT } from "@/lib/i18n";
import { BTN_DANGER, BTN_OUTLINE } from "./buttons";

export function DeleteAlbumDialog({ title, busy, onConfirm, onClose }: {
  title: string;
  busy: boolean;
  onConfirm: (keepFolder: boolean) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [keepFolder, setKeepFolder] = useState(true);
  return (
    <Modal onClose={() => { if (!busy) onClose(); }} maxWidth={448} role="alertdialog" labelledBy="delete-album-title" describedBy="delete-album-description">
      <div data-delete-album-dialog className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <h2 id="delete-album-title" className="m-0 text-lg font-semibold">{t("common.heading.areYouSure")}</h2>
          <p id="delete-album-description" className="m-0 text-sm text-[var(--color-text-secondary)]">{t("album.description.youAreDeletingTheAlbumTitle", { title })}</p>
        </div>
        <label className="flex items-center gap-2.5 text-sm">
          <input type="checkbox" data-keep-folder checked={keepFolder} onChange={(e) => setKeepFolder(e.target.checked)} className="size-4 accent-[var(--color-primary)]" />
          {t("album.label.keepTheFolderAndItsFiles")}
        </label>
        <div className="flex justify-end gap-2">
          <button type="button" data-autofocus onClick={onClose} disabled={busy} className={BTN_OUTLINE}>{t("common.cancel")}</button>
          <button type="button" data-action="confirm-delete-album" onClick={() => onConfirm(keepFolder)} disabled={busy} className={BTN_DANGER}>
            {busy && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
            {t("album.action.deleteAlbum")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
