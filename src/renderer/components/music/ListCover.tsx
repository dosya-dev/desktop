/**
 * The cover of a playlist, an album or one song: one picture for an album, a
 * 2x2 mosaic of the first four songs' covers for a playlist that has four or
 * more, the first cover filling the frame below four, and a music note when
 * there are none. Ported from apps/web/src/components/music/list-cover.tsx.
 *
 * A song's artwork is the file's thumbnail asked for with `noraw=1`: for a
 * file with no stored thumbnail the server would otherwise redirect /thumb to
 * the original, and every tile would download a whole song. With `noraw=1` it
 * refuses (415) instead, and the tile shows the note. Never /raw.
 */
import { useState } from "react";
import { Music } from "lucide-react";
import { fileThumbUrl, type ThumbSize } from "@/lib/file-url";
import type { MusicKind } from "@/lib/music-api";

/** Where the cover sits: a table row, a small tile, a grid card, or the page header. */
export type ListCoverSize = "row" | "tile" | "card" | "hero" | "fill";

const FRAME: Record<ListCoverSize, string> = {
  row: "size-9 rounded-md",
  tile: "size-[60px]",
  card: "aspect-square w-full rounded-[10px]",
  hero: "size-44 rounded-2xl",
  fill: "size-full",
};
const THUMB: Record<ListCoverSize, ThumbSize> = { row: 128, tile: 128, card: 256, hero: 512, fill: 128 };

function Note({ size }: { size: ListCoverSize }) {
  return (
    <div className="flex size-full items-center justify-center bg-[var(--color-bg-tertiary)]" data-cover="empty">
      <Music
        className={size === "row" || size === "tile" || size === "fill" ? "size-4 text-[var(--color-text-muted)]" : "size-1/3 text-[var(--color-text-muted)]"}
        aria-hidden="true"
      />
    </div>
  );
}

/** One thumbnail; any error (415 from noraw, 404, offline) shows the note. */
function Pic({ fileId, size, thumb, noraw }: { fileId: string; size: ListCoverSize; thumb: ThumbSize; noraw: boolean }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <Note size={size} />;
  return (
    <img
      src={fileThumbUrl({ fileId, query: noraw ? "noraw=1" : undefined, size: thumb })}
      alt=""
      loading="lazy"
      draggable={false}
      className="size-full object-cover"
      onError={() => setFailed(true)}
    />
  );
}

export function ListCover({
  fileIds,
  size,
  kind,
  coverFileId,
}: {
  fileIds: string[];
  size: ListCoverSize;
  kind: MusicKind;
  /** An image the member chose as the cover (always a picture, so it needs no noraw guard). */
  coverFileId?: string | null;
}) {
  const frame = `${FRAME[size]} shrink-0 overflow-hidden bg-[var(--color-bg-tertiary)]`;
  if (coverFileId) {
    return (
      <div className={frame} data-list-cover="chosen">
        <Pic key={coverFileId} fileId={coverFileId} size={size} thumb={THUMB[size]} noraw={false} />
      </div>
    );
  }
  const mosaic = kind === "playlist" && fileIds.length >= 4;
  return (
    <div className={frame} data-list-cover={mosaic ? "mosaic" : fileIds.length > 0 ? "single" : "empty"}>
      {fileIds.length === 0 ? (
        <Note size={size} />
      ) : mosaic ? (
        <div className="grid size-full grid-cols-2 grid-rows-2">
          {fileIds.slice(0, 4).map((id, i) => (
            <div key={`${id}:${i}`} className="size-full overflow-hidden">
              <Pic fileId={id} size={size} thumb={size === "hero" ? 256 : 128} noraw />
            </div>
          ))}
        </div>
      ) : (
        <Pic key={fileIds[0]} fileId={fileIds[0]} size={size} thumb={THUMB[size]} noraw />
      )}
    </div>
  );
}
