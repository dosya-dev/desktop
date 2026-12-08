// Change kind: pick another layout for an album. Only `layout` is sent; the
// photos stay as they are. Picking the current kind just closes.
// Ported from apps/web/src/components/album/change-layout-dialog.tsx.
import { useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Modal } from "@/components/files/Modal";
import { useUpdateAlbum } from "@/lib/use-albums";
import type { AlbumRow } from "@/lib/album-api";
import { layoutOf, type AlbumLayout } from "@/lib/album-layout";
import { useT } from "@/lib/i18n";
import { KindCards } from "./KindCards";
import { BTN_OUTLINE, BTN_PRIMARY } from "./buttons";

export function ChangeKindDialog({ album, onClose }: { album: AlbumRow; onClose: () => void }) {
  const t = useT();
  const update = useUpdateAlbum();
  const current = layoutOf(album);
  const [picked, setPicked] = useState<AlbumLayout>(current);
  const close = () => { if (!update.isPending) onClose(); };

  const save = () => {
    if (update.isPending) return;
    if (picked === current) { onClose(); return; }
    update.mutate({ id: album.id, patch: { layout: picked } }, {
      onSuccess: () => onClose(),
      onError: () => toast.error(t("files.error.somethingWentWrong")),
    });
  };

  return (
    <Modal onClose={close} maxWidth={720} labelledBy="change-kind-title">
      <div data-change-kind-dialog className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <h2 id="change-kind-title" className="m-0 text-lg font-semibold">{t("album.label.changeHowAlbumLooks")}</h2>
          <p className="m-0 text-[13px] text-[var(--color-text-secondary)]">{t("album.description.pickHowItLooks")}</p>
        </div>
        <KindCards value={picked} onChange={setPicked} />
        <div className="flex justify-end gap-2">
          <button type="button" onClick={close} disabled={update.isPending} className={BTN_OUTLINE}>{t("common.cancel")}</button>
          <button type="button" data-action="save-kind" onClick={save} disabled={update.isPending} className={BTN_PRIMARY}>
            {update.isPending && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
            {t("common.save")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
