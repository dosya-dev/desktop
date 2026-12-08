// A small pill with the album kind's icon and name, over a cover. Unknown kind reads as Gallery.
import { BookOpen, LayoutDashboard, LayoutGrid, Map as MapIcon, type LucideIcon } from "lucide-react";
import { layoutOf, type AlbumLayout } from "@/lib/album-layout";
import { useT } from "@/lib/i18n";
import type { MessageKey } from "../../../i18n/keys";

export const KIND_ICON: Record<AlbumLayout, LucideIcon> = {
  gallery: LayoutGrid,
  trip: MapIcon,
  story: BookOpen,
  board: LayoutDashboard,
};
export const KIND_NAME_KEY: Record<AlbumLayout, MessageKey> = {
  gallery: "album.label.kindGallery",
  trip: "album.label.kindTrip",
  story: "album.label.kindStory",
  board: "album.label.kindBoard",
};

/** `overlay` sits on a cover photo; `outline` sits on the page (an album's header). */
export function KindBadge({ layout, className = "", tone = "overlay" }: { layout: string | null | undefined; className?: string; tone?: "overlay" | "outline" }) {
  const t = useT();
  const l = layoutOf({ layout });
  const Icon = KIND_ICON[l];
  return (
    <span
      data-kind-badge={l}
      className={`inline-flex h-[22px] items-center gap-1 rounded-full ps-1.5 pe-2 text-[11px] font-semibold ${
        tone === "overlay" ? "bg-black/60 text-white" : "border border-[var(--color-border)] text-[var(--color-text)]"
      } ${className}`}
    >
      <Icon size={11} strokeWidth={2.3} aria-hidden="true" />
      {t(KIND_NAME_KEY[l])}
    </span>
  );
}
