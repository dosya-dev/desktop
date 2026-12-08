// The Files right-click menu for one file, as a component both the Files
// browser and the Album feeds render, so the two never drift apart. It owns
// the items, their order and what each needs (permission, a handler); the
// caller owns what each one does (open a dialog, navigate, call the API).
// An item whose handler is left out is not drawn. `extra` is drawn after the
// first group (Album puts Add to album and Archive there).
import type { ReactNode } from "react";
import {
  Copy, Download, ExternalLink, Eye, EyeOff, Flag, History, Info, Lock, MessageCircle, Move, Pencil, Share2, SquarePen, Star, Trash2, Upload,
} from "lucide-react";
import { isOfficeFile } from "@/lib/file-type";
import { canEditText } from "@/lib/text-edit";
import { useT } from "@/lib/i18n";

export function CtxItem({ icon, label, danger, onClick, id, disabled }: {
  icon: ReactNode; label: string; danger?: boolean; onClick: () => void; id?: string; disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      data-menu={id}
      disabled={disabled}
      onClick={onClick}
      className={`flex w-full items-center gap-2 px-3 py-1.5 text-sm hover:bg-[var(--color-bg-secondary)] focus:outline-none focus-visible:bg-[var(--color-bg-secondary)] disabled:opacity-50 ${
        danger ? "text-[var(--color-danger)]" : ""
      }`}
    >
      {icon}
      {label}
    </button>
  );
}

export function Divider() {
  return <div role="separator" className="my-1 h-px bg-[var(--color-border)]" />;
}

export interface FileMenuFile {
  id: string;
  name: string;
  extension?: string | null;
  mime_type?: string;
  size_bytes?: number;
  lock_mode?: string;
  is_hidden?: number;
}

export interface FileMenuHandlers {
  onView?: () => void;
  onOpenInEditor?: () => void;
  onEditText?: () => void;
  onDownload?: () => void;
  onShare?: () => void;
  onComments?: () => void;
  onFavourite?: () => void;
  onInfo?: () => void;
  onRename?: () => void;
  onCopy?: () => void;
  onMove?: () => void;
  onOpenInSystemApp?: () => void;
  onUploadVersion?: () => void;
  onVersionHistory?: () => void;
  onLock?: () => void;
  onHide?: () => void;
  onDelete?: () => void;
  onReport?: () => void;
}

export interface FileMenuProps {
  file: FileMenuFile;
  /** Wraps every handler: close the menu, then run it. */
  close: () => void;
  handlers: FileMenuHandlers;
  can: (permission: string) => boolean;
  canLock: boolean;
  canHide: boolean;
  /** delete_any_file, or delete_own_files for the member's own upload. */
  canDelete: boolean;
  isFavourite: boolean;
  /** Drawn after the Favourite / Info group. */
  extra?: ReactNode;
}

export function FileMenuItems({ file, close, handlers: h, can, canLock, canHide, canDelete, isFavourite, extra }: FileMenuProps) {
  const t = useT();
  const run = (fn?: () => void) => () => { close(); fn?.(); };
  return (
    <>
      {h.onView && <CtxItem id="open" icon={<Eye size={14} />} label={t("files.view")} onClick={run(h.onView)} />}
      {h.onOpenInEditor && isOfficeFile(file.name) && (
        <CtxItem id="editor" icon={<SquarePen size={14} />} label={t("files.label.openInEditor")} onClick={run(h.onOpenInEditor)} />
      )}
      {/* Markdown and plain text: the in-app text editor. Saving is an upload of a new version, hence upload_files. */}
      {h.onEditText && canEditText({ name: file.name, size_bytes: file.size_bytes ?? 0, lock_mode: file.lock_mode }) && can("upload_files") && (
        <CtxItem id="text-editor" icon={<SquarePen size={14} />} label={t("files.label.openInEditor")} onClick={run(h.onEditText)} />
      )}
      {h.onDownload && can("download_files") && <CtxItem id="download" icon={<Download size={14} />} label={t("common.action.download")} onClick={run(h.onDownload)} />}
      {h.onShare && can("create_share_links") && <CtxItem id="share" icon={<Share2 size={14} />} label={t("files.action.share")} onClick={run(h.onShare)} />}
      {h.onComments && <CtxItem id="comments" icon={<MessageCircle size={14} />} label={t("files.label.comments")} onClick={run(h.onComments)} />}
      {h.onFavourite && (
        <CtxItem id="favourite" icon={<Star size={14} />} label={isFavourite ? t("files.label.removeFavourite") : t("files.label.addToFavourites")} onClick={run(h.onFavourite)} />
      )}
      {h.onInfo && <CtxItem id="info" icon={<Info size={14} />} label={t("files.action.getInfo")} onClick={run(h.onInfo)} />}
      {extra && (<><Divider />{extra}</>)}
      <Divider />
      {h.onRename && can("rename_files") && <CtxItem id="rename" icon={<Pencil size={14} />} label={t("common.action.rename")} onClick={run(h.onRename)} />}
      {h.onCopy && can("upload_files") && <CtxItem id="copy" icon={<Copy size={14} />} label={t("files.label.copyTo")} onClick={run(h.onCopy)} />}
      {h.onMove && can("upload_files") && <CtxItem id="move" icon={<Move size={14} />} label={t("files.label.moveTo")} onClick={run(h.onMove)} />}
      <Divider />
      {h.onOpenInSystemApp && <CtxItem id="system-app" icon={<ExternalLink size={14} />} label={t("files.label.openInSystemApp")} onClick={run(h.onOpenInSystemApp)} />}
      {h.onUploadVersion && can("upload_files") && <CtxItem id="new-version" icon={<Upload size={14} />} label={t("files.label.uploadNewVersion")} onClick={run(h.onUploadVersion)} />}
      {h.onVersionHistory && <CtxItem id="versions" icon={<History size={14} />} label={t("files.label.versionHistory")} onClick={run(h.onVersionHistory)} />}
      {h.onLock && canLock && (
        <CtxItem id="lock" icon={<Lock size={14} />} label={file.lock_mode && file.lock_mode !== "none" ? t("common.action.unlock") : t("common.action.lock")} onClick={run(h.onLock)} />
      )}
      {h.onHide && canHide && (
        <CtxItem id="hide" icon={file.is_hidden ? <Eye size={14} /> : <EyeOff size={14} />} label={file.is_hidden ? t("files.action.unhide") : t("files.action.hide")} onClick={run(h.onHide)} />
      )}
      <Divider />
      {h.onDelete && canDelete && <CtxItem id="delete" icon={<Trash2 size={14} />} label={t("common.delete")} danger onClick={run(h.onDelete)} />}
      {h.onReport && <CtxItem id="report" icon={<Flag size={14} />} label={t("safety.action.report")} onClick={run(h.onReport)} />}
    </>
  );
}
