// New album: pick a kind (Gallery by default) and a name. Creating the album
// also makes its home folder on the server, which is why the button is hidden
// for roles without create_folders.
import { useState, type FormEvent } from "react";
import { Loader2, X } from "lucide-react";
import { toast } from "sonner";
import { Modal } from "@/components/files/Modal";
import { useCreateAlbum } from "@/lib/use-albums";
import type { AlbumRow } from "@/lib/album-api";
import type { AlbumLayout } from "@/lib/album-layout";
import { useT } from "@/lib/i18n";
import type { MessageKey } from "../../../i18n/keys";
import { KindCards } from "./KindCards";

const TITLE_MAX = 120;
const DESCRIPTION_MAX = 2000;
const CREATE_KEY: Record<AlbumLayout, MessageKey> = {
  gallery: "album.action.createGallery",
  trip: "album.action.createTrip",
  story: "album.action.createStory",
  board: "album.action.createBoard",
};
const PLACEHOLDER_KEY: Record<AlbumLayout, MessageKey> = {
  gallery: "album.placeholder.nameGallery",
  trip: "album.placeholder.nameTrip",
  story: "album.placeholder.nameStory",
  board: "album.placeholder.nameBoard",
};

export function NewAlbumDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (album: AlbumRow) => void }) {
  const t = useT();
  const create = useCreateAlbum();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [layout, setLayout] = useState<AlbumLayout>("gallery");
  const close = () => { if (!create.isPending) onClose(); };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    const name = title.trim();
    if (!name || create.isPending) return;
    const desc = description.trim();
    create.mutate({ title: name, ...(desc ? { description: desc } : {}), layout }, {
      onSuccess: (album) => { onClose(); onCreated(album); },
      onError: () => toast.error(t("common.error.somethingWentWrongOnOurSide")),
    });
  };

  return (
    <Modal onClose={close} maxWidth={720} labelledBy="new-album-title">
      <form onSubmit={onSubmit} className="flex flex-col gap-4">
        <div className="flex justify-between gap-3">
          <div className="flex flex-col gap-1">
            <h2 id="new-album-title" className="m-0 text-lg font-semibold">{t("album.action.newAlbum")}</h2>
            <p className="m-0 text-[13px] text-[var(--color-text-secondary)]">{t("album.description.pickHowItLooks")}</p>
          </div>
          <button
            type="button"
            onClick={close}
            aria-label={t("common.close")}
            className="grid size-[30px] shrink-0 place-items-center rounded-lg text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-secondary)]"
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
        <KindCards value={layout} onChange={setLayout} />
        <div className="flex flex-col gap-1.5">
          <label htmlFor="new-album-name" className="text-[12.5px] font-medium">{t("common.label.name")}</label>
          <input
            id="new-album-name"
            data-autofocus
            value={title}
            maxLength={TITLE_MAX}
            placeholder={t(PLACEHOLDER_KEY[layout])}
            onChange={(e) => setTitle(e.target.value)}
            dir="auto"
            className="h-9 rounded-lg border bg-[var(--color-bg)] px-3 text-sm outline-none focus:border-[var(--color-primary)]"
            style={{ borderColor: "var(--color-border)" }}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="new-album-description" className="text-[12.5px] font-medium">{t("album.label.descriptionOptional")}</label>
          <textarea
            id="new-album-description"
            value={description}
            maxLength={DESCRIPTION_MAX}
            rows={2}
            onChange={(e) => setDescription(e.target.value)}
            dir="auto"
            className="resize-none rounded-lg border bg-[var(--color-bg)] px-3 py-2 text-sm outline-none focus:border-[var(--color-primary)]"
            style={{ borderColor: "var(--color-border)" }}
          />
        </div>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={close}
            disabled={create.isPending}
            className="inline-flex h-8 items-center rounded-lg border px-3.5 text-[13.5px] font-medium hover:bg-[var(--color-bg-secondary)]"
            style={{ borderColor: "var(--color-border)" }}
          >
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            data-create-album
            disabled={!title.trim() || create.isPending}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--color-primary)] px-3.5 text-[13.5px] font-semibold text-white hover:bg-[var(--color-primary-hover)] disabled:opacity-50"
          >
            {create.isPending && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
            {t(CREATE_KEY[layout])}
          </button>
        </div>
      </form>
    </Modal>
  );
}
