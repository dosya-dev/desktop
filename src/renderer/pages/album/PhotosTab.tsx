// Album > Photos: the member's timeline (their archived photos left out) with
// the All / Favourites / Videos / Live / Screenshots chips. Ported in spirit
// from apps/web/src/pages/album/photos.tsx; `?filter=` (from the Albums tab's
// Made for you tiles) picks the starting chip. With Album search on for the
// workspace, the search field sits above them (components/album/PhotoSearch.tsx)
// and its results replace them while a search is shown.
// With Memories on, the Memories strip sits above both (only when there is a
// card) and a gear in the header opens the Memories settings (always, so a
// person who turned Memories off can turn them back on).
import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Images, Settings2 } from "lucide-react";
import { AlbumFeed } from "@/components/album/AlbumFeed";
import { AlbumChips } from "@/components/album/AlbumChips";
import { PhotoSearch } from "@/components/album/PhotoSearch";
import { MemoriesStrip } from "@/components/album/memories/MemoriesStrip";
import { useAlbumMemoriesEnabled, useAlbumSearchEnabled } from "@/lib/use-album-enabled";
import { useWorkspace } from "@/lib/workspace-context";
import { KIND_COPY, copyKind, plural, type LibraryFeedKind, type LibraryFilter } from "@/lib/library-request";
import { useT } from "@/lib/i18n";
import type { MessageKey } from "../../../i18n/keys";

export type PhotoChip = "all" | "favourites" | "videos" | "live" | "screenshots";

export const PHOTO_CHIPS: { id: PhotoChip; labelKey: MessageKey }[] = [
  { id: "all", labelKey: "common.label.all" },
  { id: "favourites", labelKey: "common.label.favourites" },
  { id: "videos", labelKey: "files.heading.videos" },
  { id: "live", labelKey: "album.label.live" },
  { id: "screenshots", labelKey: "album.label.screenshots" },
];

/**
 * The library request a chip makes: All is photos and videos mixed, Videos the
 * videos kind, Favourites photos and videos mixed (a favourite video is still
 * a favourite), Live and Screenshots photos with a filter.
 */
export function chipView(chip: PhotoChip): { kind: LibraryFeedKind; filter?: LibraryFilter } {
  if (chip === "videos") return { kind: "videos" };
  if (chip === "all") return { kind: "media" };
  if (chip === "favourites") return { kind: "media", filter: "favourites" };
  return { kind: "photos", filter: chip };
}

export function chipFromParam(v: string | null): PhotoChip {
  return PHOTO_CHIPS.some((c) => c.id === v) ? (v as PhotoChip) : "all";
}

export function PhotosTab() {
  const t = useT();
  const [params] = useSearchParams();
  const [chip, setChip] = useState<PhotoChip>(() => chipFromParam(params.get("filter")));
  const [total, setTotal] = useState<number | null>(null);
  const view = chipView(chip);
  const copy = KIND_COPY[copyKind(view.kind)];
  const searchOn = useAlbumSearchEnabled();
  const memoriesOn = useAlbumMemoriesEnabled();
  const wsId = useWorkspace().active?.id ?? "";

  const feed = (
    <>
      <AlbumChips chips={PHOTO_CHIPS} value={chip} onChange={(c) => { setChip(c); setTotal(null); }} label={t("common.heading.photos")} dataAttr="data-photo-chip" />

      <AlbumFeed
        kind={view.kind}
        archived="exclude"
        filter={view.filter}
        mode="archive"
        onTotal={setTotal}
        empty={
          <div className="flex flex-col items-center gap-3 py-20 text-center">
            <Images size={32} className="text-[var(--color-text-muted)]" aria-hidden="true" />
            <p className="m-0 text-sm font-medium">{t(copy.emptyTitle)}</p>
            {(chip === "all" || chip === "videos") && <p className="m-0 max-w-80 text-xs text-[var(--color-text-secondary)]">{t(copy.emptyDescription)}</p>}
          </div>
        }
      />
    </>
  );

  return (
    <div className="flex flex-col gap-5 px-7 py-5">
      <header className="flex items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h1 className="m-0 text-2xl font-semibold">{t("common.heading.photos")}</h1>
          <p data-photos-total className="m-0 min-h-[18px] text-[13px] text-[var(--color-text-secondary)] tabular-nums">
            {total !== null ? plural(copyKind(view.kind), total) : ""}
          </p>
        </div>
        {memoriesOn && (
          <Link
            to="/album/photos/memories"
            aria-label={t("album.memories.settings")}
            title={t("album.memories.settings")}
            data-testid="memories-settings-link"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-tertiary)] hover:text-[var(--color-text)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-primary)]"
          >
            <Settings2 size={18} aria-hidden="true" />
          </Link>
        )}
      </header>

      {memoriesOn && wsId && <MemoriesStrip key={wsId} wsId={wsId} />}

      {searchOn && wsId ? <PhotoSearch key={wsId} wsId={wsId}>{feed}</PhotoSearch> : feed}
    </div>
  );
}
