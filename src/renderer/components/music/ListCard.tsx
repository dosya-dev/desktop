/**
 * Grid cards of the Music pages: a playlist or music album (ListCard), an
 * album the song tags describe (TagAlbumCard), and the Only you / Shared chip.
 * Ported from apps/web/src/components/music/{list-card,chips}.tsx and the
 * TagAlbumCard of apps/web/src/pages/music/albums.tsx.
 */
import { Link } from "react-router-dom";
import { Lock } from "lucide-react";
import { formatters, useT } from "@/lib/i18n";
import type { MusicAlbumType, MusicList, TagAlbum } from "@/lib/music-api";
import type { MessageKey } from "../../../i18n/keys";
import type { T } from "../../../i18n/translator";
import { ListCover } from "./ListCover";
import { listDuration } from "./format";

/** The album types the API accepts, in the order the album dialog lists them. */
export const ALBUM_TYPES: ReadonlyArray<{ id: MusicAlbumType; labelKey: MessageKey }> = [
  { id: "album", labelKey: "music.label.typeAlbum" },
  { id: "ep", labelKey: "music.label.typeEp" },
  { id: "single", labelKey: "music.label.typeSingle" },
  { id: "live", labelKey: "music.label.typeLive" },
  { id: "mixtape", labelKey: "music.label.typeMixtape" },
  { id: "compilation", labelKey: "music.label.typeCompilation" },
];

/** "EP · 2026": the type, then the release year when there is one. */
export function albumLabel(list: MusicList, t: T): string {
  const type = ALBUM_TYPES.find((x) => x.id === list.album_type);
  const typeLabel = type ? t(type.labelKey) : t("music.label.album");
  const year = list.release_date?.slice(0, 4);
  return year ? t("music.label.typeAndYear", { type: typeLabel, year }) : typeLabel;
}

/** The grid every card page uses: two across in a narrow window, up to six. */
export const CARD_GRID = "grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6";

/** Private: the member's own list with nobody else on it. */
export const isOnlyMine = (l: MusicList) => l.access === "owner" && !l.is_shared;

const CARD_LINK =
  "group flex min-w-0 flex-col gap-2 rounded-[10px] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--color-primary)]";

export function ListChips({ list }: { list: MusicList }) {
  const t = useT();
  if (isOnlyMine(list)) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-[var(--color-bg-tertiary)] px-2 py-0.5 text-[11px] font-semibold" data-tag="private">
        <Lock className="size-3" aria-hidden="true" /> {t("music.label.onlyYou")}
      </span>
    );
  }
  if (!list.is_shared && list.access === "owner") return null;
  return (
    <span className="rounded-full bg-[var(--color-primary)]/10 px-2 py-0.5 text-[11px] font-semibold text-[var(--color-primary-text)]" data-tag="shared">
      {t("music.label.shared")}
      {list.member_count > 0 ? ` · ${formatters().formatNumber(list.member_count)}` : ""}
    </span>
  );
}

export function ListCard({ list }: { list: MusicList }) {
  const t = useT();
  const type = ALBUM_TYPES.find((x) => x.id === list.album_type);
  const meta =
    list.kind === "album"
      ? [type ? t(type.labelKey) : null, list.release_date?.slice(0, 4), t("music.label.countSongs", { count: list.song_count })]
          .filter(Boolean)
          .join(" · ")
      : t("music.label.songsAndDuration", {
          songs: t("music.label.countSongs", { count: list.song_count }),
          duration: listDuration(list.duration_ms, t),
        });
  return (
    <Link to={`/music/lists/${encodeURIComponent(list.id)}`} data-list-card={list.id} className={CARD_LINK}>
      <span className="block transition-[filter] group-hover:brightness-105">
        <ListCover fileIds={list.cover_file_ids} coverFileId={list.cover_file_id} size="card" kind={list.kind} />
      </span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate text-sm font-semibold" dir="auto">{list.title}</span>
        {list.kind === "album" && list.artist && (
          <span className="truncate text-xs text-[var(--color-text-muted)]" dir="auto">{list.artist}</span>
        )}
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--color-text-muted)] tabular-nums">
          <span>{meta}</span>
          <ListChips list={list} />
        </span>
      </span>
    </Link>
  );
}

export function TagAlbumCard({ album }: { album: TagAlbum }) {
  const t = useT();
  return (
    <Link to={`/music/albums/tags/${encodeURIComponent(album.key)}`} data-tag-album={album.key} className={CARD_LINK}>
      <span className="block transition-[filter] group-hover:brightness-105">
        <ListCover fileIds={[album.cover_file_id]} size="card" kind="album" />
      </span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate text-sm font-semibold" dir="auto">{album.album || t("music.label.unknownAlbum")}</span>
        <span className="truncate text-xs text-[var(--color-text-muted)]" dir="auto">{album.artist}</span>
        <span className="text-xs text-[var(--color-text-muted)] tabular-nums">
          {[album.year, t("music.label.countSongs", { count: album.song_count })].filter(Boolean).join(" · ")}
        </span>
      </span>
    </Link>
  );
}
