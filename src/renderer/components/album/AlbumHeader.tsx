// One album's header: "‹ Albums", the title (renamed in place by an owner or
// editor) with its kind badge, the description, the count line, the member
// avatars (or "Only you see this album" for a private album's owner), and
// Share / Change kind / Add photos and Delete, each for the roles web allows.
// The page decides the roles; this only draws what it is told.
//
// Album share links (when the workspace has them on): "Share link…" for an
// owner or editor whose role holds create_share_links, "Link activity" for
// anyone on the album once a link exists, a "Shared by link" badge while a
// link is live, and a banner when a link is paused because the album's
// folder is in Trash.
import { useRef, useState, type KeyboardEvent } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, ChevronLeft, ImagePlus, Images, LayoutGrid, Link2, Lock, MessageSquare, Pencil, Share2, Trash2 } from "lucide-react";
import type { AlbumLink, AlbumMember, AlbumRow } from "@/lib/album-api";
import type { AlbumLayout } from "@/lib/album-layout";
import { useT } from "@/lib/i18n";
import { KindBadge } from "./KindBadge";
import { initialsOf } from "./AlbumMembersDialog";
import { BTN_OUTLINE, BTN_PRIMARY } from "./buttons";

const MAX_AVATARS = 4;
const TITLE_MAX = 120;

export interface AlbumHeaderProps {
  album: AlbumRow;
  layout: AlbumLayout;
  members: AlbumMember[];
  /** user id → name, for the avatars' initials and tooltips. */
  names: Map<string, string>;
  /** The count line ("12 photos · Newest first"); empty while the first page loads. */
  meta: string;
  folderTrashed: boolean;
  canManage: boolean;
  canAdd: boolean;
  isOwner: boolean;
  onRename: (title: string) => void;
  onShare: () => void;
  onChangeKind: () => void;
  onAddPhotos: () => void;
  onDelete: () => void;
  /** Album share links are on for this workspace and member (useAlbumLinksEnabled). */
  linksOn?: boolean;
  /** The role holds create_share_links. */
  canCreateShareLinks?: boolean;
  /** The album's links (empty while links are off). */
  links?: AlbumLink[];
  onShareLink?: () => void;
  onLinkActivity?: () => void;
}

const NO_LINKS: AlbumLink[] = [];

export function AlbumHeader({
  album, layout, members, names, meta, folderTrashed, canManage, canAdd, isOwner,
  onRename, onShare, onChangeKind, onAddPhotos, onDelete,
  linksOn = false, canCreateShareLinks = false, links = NO_LINKS, onShareLink, onLinkActivity,
}: AlbumHeaderProps) {
  const t = useT();
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState("");
  // One edit ends once: Enter or blur saves, Escape cancels. The input's blur
  // as it unmounts must not save a second time, or save what Escape dropped.
  const settled = useRef(true);

  const start = () => { settled.current = false; setDraft(album.title); setRenaming(true); };
  const commit = () => {
    if (settled.current) return;
    settled.current = true;
    setRenaming(false);
    const title = draft.trim();
    if (title && title !== album.title) onRename(title);
  };
  const cancel = () => { settled.current = true; setRenaming(false); };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") { e.preventDefault(); commit(); }
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancel(); }
  };

  const users = members.filter((m) => m.principal_type === "user");
  const everyone = members.some((m) => m.principal_type === "workspace");
  const canShareLink = linksOn && canManage && canCreateShareLinks;
  const showActivity = linksOn && links.length > 0;
  const liveLinks = linksOn ? links.filter((l) => l.live).length : 0;
  // Paused = would serve again once the folder is back: not revoked and not expired.
  const nowSec = Math.floor(Date.now() / 1000);
  const linkPaused = linksOn && folderTrashed && links.some((l) => !l.revoked && !(l.expires_at !== null && l.expires_at <= nowSec));

  return (
    <header className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <Link data-album-back to="/album" className="inline-flex w-fit items-center gap-0.5 text-[12.5px] text-[var(--color-text-secondary)] hover:text-[var(--color-text)]">
            <ChevronLeft size={14} className="rtl:rotate-180" aria-hidden="true" />
            {t("album.label.albums")}
          </Link>
          {renaming ? (
            <input
              aria-label={t("common.action.rename")}
              autoFocus
              value={draft}
              maxLength={TITLE_MAX}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={onKey}
              onBlur={commit}
              dir="auto"
              data-album-title-input
              className="w-full min-w-0 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-0.5 text-2xl font-semibold outline-none focus:border-[var(--color-primary)]"
            />
          ) : (
            <div className="flex min-w-0 items-center gap-2.5">
              <h1 className="m-0 truncate text-2xl font-semibold" dir="auto">{album.title}</h1>
              <KindBadge layout={layout} tone="outline" className="shrink-0" />
              {liveLinks > 0 && (
                <span data-album-link-badge className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--color-primary)]/10 px-2.5 py-0.5 text-xs font-semibold text-[var(--color-primary)]">
                  <Link2 size={12} aria-hidden="true" />{t("album.links.badge", { count: liveLinks })}
                </span>
              )}
              {canManage && (
                <button
                  type="button"
                  data-action="rename"
                  onClick={start}
                  aria-label={t("common.action.rename")}
                  title={t("common.action.rename")}
                  className="grid size-7 shrink-0 place-items-center rounded-lg text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-secondary)]"
                >
                  <Pencil size={14} aria-hidden="true" />
                </button>
              )}
            </div>
          )}
          {album.description && <p data-album-description className="m-0 max-w-prose text-sm text-[var(--color-text-secondary)]" dir="auto">{album.description}</p>}
          <span data-album-count className="min-h-[18px] text-[13px] text-[var(--color-text-secondary)] tabular-nums">{meta}</span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {users.length > 0 || everyone ? (
            <div data-album-members aria-label={t("common.label.members")} className="me-1 flex items-center -space-x-2 rtl:space-x-reverse">
              {everyone && (
                <span title={t("album.label.everyoneInThisWorkspace")} className="flex size-8 items-center justify-center rounded-full border-2 border-[var(--color-bg)] bg-[var(--color-primary)]/15 text-[var(--color-primary)]">
                  <Images size={14} aria-hidden="true" />
                </span>
              )}
              {users.slice(0, MAX_AVATARS).map((m) => (
                <span key={m.principal_id} title={names.get(m.principal_id)} className="flex size-8 items-center justify-center rounded-full border-2 border-[var(--color-bg)] bg-[var(--color-bg-tertiary)] text-[11px] font-semibold">
                  {initialsOf(names.get(m.principal_id))}
                </span>
              ))}
              {users.length > MAX_AVATARS && (
                <span className="flex size-8 items-center justify-center rounded-full border-2 border-[var(--color-bg)] bg-[var(--color-bg-tertiary)] text-[11px] font-semibold tabular-nums">+{users.length - MAX_AVATARS}</span>
              )}
            </div>
          ) : isOwner && (
            <span data-tag="private" className="me-1 inline-flex items-center gap-1 rounded-full bg-[var(--color-bg-secondary)] px-2.5 py-1 text-xs font-semibold text-[var(--color-text-secondary)]">
              <Lock size={12} aria-hidden="true" /> {t("album.label.onlyYouSeeThisAlbum")}
            </span>
          )}
          {canManage && (
            <button type="button" data-action="share" onClick={onShare} className={BTN_OUTLINE}>
              <Share2 size={14} aria-hidden="true" />{t("common.action.share")}
            </button>
          )}
          {canShareLink && (
            <button type="button" data-action="share-link" onClick={onShareLink} className={BTN_OUTLINE}>
              <Link2 size={14} aria-hidden="true" />{t("album.links.share")}
            </button>
          )}
          {showActivity && (
            <button type="button" data-action="link-activity" onClick={onLinkActivity} className={BTN_OUTLINE}>
              <MessageSquare size={14} aria-hidden="true" />{t("album.links.activity")}
            </button>
          )}
          {canManage && (
            <button type="button" data-action="change-kind" onClick={onChangeKind} className={BTN_OUTLINE}>
              <LayoutGrid size={14} aria-hidden="true" />{t("album.action.changeKind")}
            </button>
          )}
          {canAdd && (
            <button type="button" data-action="add-photos" onClick={onAddPhotos} className={BTN_PRIMARY}>
              <ImagePlus size={14} aria-hidden="true" />{t("album.action.addPhotos")}
            </button>
          )}
          {isOwner && (
            <button
              type="button"
              data-action="delete-album"
              onClick={onDelete}
              aria-label={t("album.action.deleteAlbum")}
              title={t("album.action.deleteAlbum")}
              className="grid size-8 place-items-center rounded-lg text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-secondary)] hover:text-[var(--color-danger)]"
            >
              <Trash2 size={15} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
      {folderTrashed && (
        <div role="status" data-album-trashed-banner className="flex items-start gap-2.5 rounded-xl border border-[var(--color-warning)]/30 bg-[var(--color-warning)]/10 px-4 py-3 text-sm">
          <AlertTriangle size={16} className="mt-0.5 shrink-0 text-[var(--color-warning)]" aria-hidden="true" />
          <span>{t("album.description.thisAlbumsFolderIsInTrash")}</span>
        </div>
      )}
      {linkPaused && (
        <div role="status" data-album-link-paused className="flex items-start gap-2.5 rounded-xl border border-[var(--color-warning)]/30 bg-[var(--color-warning)]/10 px-4 py-3 text-sm">
          <Link2 size={16} className="mt-0.5 shrink-0 text-[var(--color-warning)]" aria-hidden="true" />
          <span>{t("album.links.paused")}</span>
        </div>
      )}
    </header>
  );
}
