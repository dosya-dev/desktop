// Album > Archive: the photos (and videos) this member archived. Archiving is
// per member - it hides a photo from their own Photos timeline and nobody
// else's - so the tab says so, and Unarchive puts them back. Ported in spirit
// from apps/web/src/pages/album/archive.tsx.
import { useState } from "react";
import { Archive } from "lucide-react";
import { AlbumFeed } from "@/components/album/AlbumFeed";
import { AlbumChips } from "@/components/album/AlbumChips";
import { plural, type LibraryKind } from "@/lib/library-request";
import { useT } from "@/lib/i18n";
import type { MessageKey } from "../../../i18n/keys";

type ArchiveKind = Extract<LibraryKind, "photos" | "videos">;
const ARCHIVE_CHIPS: { id: ArchiveKind; labelKey: MessageKey }[] = [
  { id: "photos", labelKey: "common.heading.photos" },
  { id: "videos", labelKey: "files.heading.videos" },
];

export function ArchiveTab() {
  const t = useT();
  const [kind, setKind] = useState<ArchiveKind>("photos");
  const [total, setTotal] = useState<number | null>(null);

  return (
    <div className="flex flex-col gap-5 px-7 py-5">
      <header className="flex flex-col gap-0.5">
        <h1 className="m-0 text-2xl font-semibold">{t("album.label.archive")}</h1>
        <p data-archive-explainer className="m-0 max-w-prose text-[13px] text-[var(--color-text-secondary)]">
          {t("album.description.archivedPhotosAreHiddenFromYourPhotosTimelineOnly")}
        </p>
        <p className="m-0 min-h-[18px] text-xs text-[var(--color-text-secondary)] tabular-nums">{total !== null && total > 0 ? plural(kind, total) : ""}</p>
      </header>

      <AlbumChips chips={ARCHIVE_CHIPS} value={kind} onChange={(k) => { setKind(k); setTotal(null); }} label={t("album.label.archive")} dataAttr="data-archive-chip" />

      <AlbumFeed
        kind={kind}
        archived="only"
        mode="unarchive"
        onTotal={setTotal}
        empty={
          <div className="flex flex-col items-center gap-3 py-20 text-center">
            <Archive size={32} className="text-[var(--color-text-muted)]" aria-hidden="true" />
            <p className="m-0 text-sm text-[var(--color-text-secondary)]">{t("album.empty.nothingArchivedYet")}</p>
          </div>
        }
      />
    </div>
  );
}
