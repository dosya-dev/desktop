// Ported from apps/web/src/components/file-viewer.tsx (read-only) - keep in sync with the web copy.
// The desktop viewer is read-only: the Pintura image/video editor from the web
// version is intentionally absent. Markdown and plain text get an Edit button
// (when the caller passes onEdit) that opens the full-window text editor.
// Downloads go through the file:download IPC (save dialog) instead of an <a download>.
import { useState, useEffect, useCallback, useMemo, useRef, type ReactNode } from "react";
import {
  X, Download, ChevronLeft, ChevronRight, Clock, SquarePen,
} from "lucide-react";
import { toast } from "sonner";
import { autoDir, ltrDir, useAutoDir } from "@/lib/bidi-ui";
import { api } from "@/lib/api-client";
import { fileRawUrl } from "@/lib/file-url";
import { humanSize, extOf, isImage, isVideo, isAudio, isPdf, isVcard, isCalendar, isOfficeFile, isBook, isArchive } from "@/lib/file-type";
import { isTextReadable, langFromExtension, looksBinary } from "@/lib/text-detect";
import { canEditText } from "@/lib/text-edit";
import { parseCsvTable } from "@/lib/csv-table";
import { parseMarkdown, isLinkableUrl, type InlineToken, type MdBlock } from "@/lib/markdown";
import { highlightToHtml } from "@/lib/text-highlight";
import { useInFileFind } from "@/lib/use-in-file-find";
import { isSimple, useMenuActions } from "@/lib/menu-bus";
import { FilePreviewImage } from "@/components/files/FilePreviewImage";
import { TextFindBar } from "@/components/files/TextFindBar";
import { VCardView } from "@/components/files/VCardView";
import { CalendarView } from "@/components/files/CalendarView";
import { OfficePreview } from "@/components/files/OfficePreview";
import { BookViewer } from "@/components/files/BookViewer";
import { ArchiveViewer } from "@/components/files/ArchiveViewer";
import { AudioPlayer } from "@/components/files/audio/AudioPlayer";
import { VideoPlayer } from "@/components/files/VideoPlayer";
import { fileIconSrc } from "@/components/files/FileIcon";
import { collapseLiveTwins, isLiveStill, isLiveTwin } from "@/lib/live-photos";
import { LivePhotoStage } from "@/components/files/LivePhotoStage";
import { LiveBadge } from "@/components/files/LiveBadge";
import { PeopleChips } from "@/components/personas/PeopleChips";
import { intlLocale } from "@/lib/locale-state";
import { currentDir, t as tNow, useDir, useT } from "@/lib/i18n";

// ── Types ─────────────────────────────────────────────────

/** The file shape the viewer needs - matches the Files page's API rows. */
export interface ViewerFile {
  id: string;
  name: string;
  size_bytes: number;
  mime_type: string;
  extension: string | null;
  region: string;
  created_at: number;
  updated_at: number;
  current_version?: number;
  lock_mode: string;
  is_hidden: number;
  /**
   * Who `is_hidden` hides this from - "none" | "everyone" | "users" | "roles".
   * Optional for the same reason `origin` is: not every producer of a
   * ViewerFile-shaped row selects it.
   */
  hidden_mode?: string;
  uploader_name: string | null;
  share_count: number;
  comment_count: number;
  origin?: string | null;
  /** Live Photo pairing - see @/lib/live-photos. Set only on the still/twin
   * that carries it; either can be absent on a row that isn't part of a pair. */
  live_video_id?: string | null;
  live_photo_id?: string | null;
}

interface Version {
  version_number: number;
  size_bytes: number;
  created_at: number;
  uploader_name: string | null;
}

interface FileViewerProps {
  /** Unlock token for a full_lock file; its version list is refused without it. */
  unlockToken?: string | null;
  file: ViewerFile;
  files: ViewerFile[];
  onClose: () => void;
  onNavigate: (file: ViewerFile) => void;
  /** The active workspace: the archive pane's Save actions need a destination
   *  scope. Optional so every other caller is unchanged; without it the pane
   *  offers no Save. */
  workspaceId?: string;
  /** Opens the text editor. Offered for Markdown and plain text only; the
   *  caller leaves it out when the user cannot upload a new version. */
  onEdit?: (file: ViewerFile) => void;
  /** A layer drawn above the media, filling the media area (the Album memory
   *  story's progress bars and menu). It lets clicks through except where its
   *  own children take them (`pointer-events-auto`). Without it the viewer
   *  renders exactly as it always has. */
  overlay?: ReactNode;
}

// ── Helpers ───────────────────────────────────────────────

const THUMB_WINDOW = 6;
function getThumbWindow(activeIdx: number, total: number) {
  if (total <= THUMB_WINDOW) return { start: 0, end: total };
  let start = activeIdx - Math.floor(THUMB_WINDOW / 2);
  if (start < 0) start = 0;
  let end = start + THUMB_WINDOW;
  if (end > total) { end = total; start = end - THUMB_WINDOW; }
  return { start, end };
}

/** Save via the main process (save dialog → streamed download), with a "Show in Folder" toast. */
/** Remembers whether the version panel is expanded, across files and launches. */
const VERSIONS_OPEN_KEY = "dosya_viewer_versions_open";

/**
 * `archiveEntryIndex`/`archiveEntryName` are set only when this is downloading
 * one entry out of a stored zip (ArchiveViewer's DownloadCard and its
 * top-level "could not be opened" fallback) rather than the file itself - the
 * entry's own name is what the save dialog should suggest, not the zip's.
 */
async function downloadViaDialog(
  file: ViewerFile,
  version?: number,
  unlockToken?: string | null,
  archiveEntryIndex?: number,
  archiveEntryName?: string,
): Promise<void> {
  try {
    const res = await window.electronAPI.downloadFile(
      file.id,
      archiveEntryName ?? file.name,
      version,
      archiveEntryIndex,
      unlockToken ?? undefined,
    );
    if (res.canceled) return;
    if (res.ok && res.path) {
      const path = res.path;
      toast.success(tNow("common.status.downloaded"), {
        description: ltrDir(path),
        action: { label: tNow("common.label.showInFolder"), onClick: () => window.electronAPI.showInFolder(path) },
      });
    }
  } catch (err) {
    toast.error(tNow("common.error.downloadFailed"), {
      description: autoDir(err instanceof Error ? err.message : undefined),
    });
  }
}

// ── Component ─────────────────────────────────────────────

export function FileViewer({ file, files, onClose, onNavigate, workspaceId, onEdit, unlockToken, overlay }: FileViewerProps) {
  const ownDir = useAutoDir();
  const t = useT();
  // The footer's key hints sit at the mirrored ends in a right-to-left language.
  const dir = useDir();
  const [versions, setVersions] = useState<Version[]>([]);
  const [activeVersion, setActiveVersion] = useState(-1);

  // The version list is a 208px column that most files never need - a file with
  // one version showed an empty panel taking a fifth of the viewer. It now
  // collapses to the right, leaving a small toggle in the header, and the
  // choice is remembered.
  const [versionsOpen, setVersionsOpen] = useState(
    () => localStorage.getItem(VERSIONS_OPEN_KEY) === "1",
  );
  const toggleVersions = useCallback(() => {
    setVersionsOpen((open) => {
      localStorage.setItem(VERSIONS_OPEN_KEY, open ? "0" : "1");
      return !open;
    });
  }, []);
  const [closing, setClosing] = useState(false);

  // A Live Photo is one stop: its twin leaves the prev/next order and the
  // filmstrip. Opened directly (from list view or search) the twin is still an
  // ordinary video slide, so the list is collapsed only around stills.
  const navFiles = useMemo(() => {
    const collapsed = collapseLiveTwins(files);
    return collapsed.some((f) => f.id === file.id) ? collapsed : files;
  }, [files, file.id]);
  // The twin's ROW is only present in folder listings; its ID is on the still
  // everywhere the API computes pairs, so playback keys off the id rather
  // than the row.
  const twinId = isLiveStill(file) ? file.live_video_id! : null;

  const idx = navFiles.findIndex((f) => f.id === file.id);
  const hasPrev = idx > 0;
  const hasNext = idx >= 0 && idx < navFiles.length - 1;
  const counter = idx >= 0 ? `${idx + 1} / ${navFiles.length}` : "";

  // Reset version state synchronously when the viewer is pointed at a different
  // file (this component isn't remounted on navigation), so the new file never
  // renders for a frame carrying the previous file's version param. This is the
  // idiomatic "adjust state during render on a prop change" pattern.
  const prevFileId = useRef(file.id);
  if (prevFileId.current !== file.id) {
    prevFileId.current = file.id;
    setVersions([]);
    setActiveVersion(-1);
  }

  // Load versions. A `cancelled` flag drops a stale response if the file
  // changed mid-flight, so an out-of-order reply can't overwrite the current
  // file's version list.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const data = await api.get<{ ok: boolean; current_version: number; versions: Version[] }>(
          `/api/files/${file.id}/versions${unlockToken ? `?ut=${encodeURIComponent(unlockToken)}` : ""}`,
        );
        if (cancelled) return;
        if (data.ok && data.versions?.length) {
          setVersions(data.versions);
          setActiveVersion(data.versions[0].version_number);
        } else {
          setVersions([]);
          setActiveVersion(-1);
        }
      } catch {
        if (!cancelled) setVersions([]);
      }
    })();
    return () => { cancelled = true; };
  }, [file.id, unlockToken]);

  // The version actually being shown - `undefined` means current/latest.
  const previewVersion =
    activeVersion > 0 && versions.length > 0 && activeVersion !== versions[0].version_number
      ? activeVersion
      : undefined;

  // An archive's pane asks for its files by number, and a number only means
  // something inside one version. So it is always told which one is on show,
  // the newest included (previewVersion leaves that one unnamed).
  const archiveVersion = previewVersion ?? versions[0]?.version_number ?? file.current_version;

  // Build the raw URL for the active version. It carries the number of the newest
  // version known, never a time: a stable URL keeps video/audio/PDF from restarting and
  // text from re-downloading on every unrelated re-render - it only changes
  // when the file or the shown version changes. A locked file is read with the
  // token its password bought.
  const newestVersion = Math.max(file.current_version ?? 0, versions[0]?.version_number ?? 0);
  const rawUrl = useMemo(
    () => fileRawUrl({ fileId: file.id, version: previewVersion, newest: newestVersion, query: unlockToken ? `ut=${encodeURIComponent(unlockToken)}` : undefined }),
    [file.id, previewVersion, newestVersion, unlockToken],
  );

  // Navigate version
  const navigateVersion = useCallback((dir: number) => {
    if (versions.length <= 1) return;
    const curIdx = versions.findIndex((v) => v.version_number === activeVersion);
    const newIdx = curIdx + dir;
    if (newIdx >= 0 && newIdx < versions.length) {
      setActiveVersion(versions[newIdx].version_number);
    }
  }, [versions, activeVersion]);

  const handleClose = useCallback(() => {
    setClosing(true);
    setTimeout(() => onClose(), 200);
  }, [onClose]);

  // Keyboard shortcuts
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Typing in a field must not drive the viewer. The archive pane's filter
      // is the first place where arrow keys are the obvious way to fix a typo,
      // and without this guard the left/right keys navigated to another file
      // (closing the archive) and up/down changed the file's version. Same
      // guard the web viewer's own handler carries.
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) return;
      if (e.key === "Escape") { handleClose(); return; }
      // Left and right follow the page: in a right-to-left language the next
      // file sits to the left, where the mirrored header puts its button.
      // Read at key time, so a language switch with the viewer open applies.
      const rtl = currentDir() === "rtl";
      const back = rtl ? "ArrowRight" : "ArrowLeft";
      const forward = rtl ? "ArrowLeft" : "ArrowRight";
      if (e.key === back && hasPrev) onNavigate(navFiles[idx - 1]);
      if (e.key === forward && hasNext) onNavigate(navFiles[idx + 1]);
      if (e.key === "ArrowUp") { e.preventDefault(); navigateVersion(-1); }
      if (e.key === "ArrowDown") { e.preventDefault(); navigateVersion(1); }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [hasPrev, hasNext, idx, navFiles, onNavigate, navigateVersion, handleClose]);

  // Lock body scroll
  useEffect(() => {
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = ""; };
  }, []);

  // Every other viewer in FileContent calls this with no arguments, downloading
  // the file itself. ArchiveViewer is the one caller that passes an entry's
  // index and name, with the version its list was read from -
  // `archiveEntryIndex` >= 0 is a real entry (0 is valid, so this cannot be a
  // truthy check); -1 is its own sentinel for "not one entry, download the
  // archive itself" (used by its top-level error card).
  const onDownload = useCallback(
    (archiveEntryIndex?: number, archiveEntryName?: string, fromVersion?: number) => {
      if (archiveEntryIndex !== undefined && archiveEntryIndex >= 0) {
        void downloadViaDialog(file, fromVersion, unlockToken, archiveEntryIndex, archiveEntryName);
      } else {
        void downloadViaDialog(file, previewVersion, unlockToken);
      }
    },
    [file, previewVersion, unlockToken],
  );

  // ── Thumb strip ─────────────────────────────────────────

  const { start: thumbStart, end: thumbEnd } = getThumbWindow(idx, navFiles.length);
  const thumbFiles = navFiles.slice(thumbStart, thumbEnd);

  return (
    <div
      data-testid="file-viewer"
      className={`fixed inset-0 z-[300] flex flex-col bg-[var(--color-bg)] transition-opacity duration-200 ${closing ? "opacity-0" : "opacity-100"}`}
    >
      {/* Header. `titlebar-inset` keeps the filename clear of the macOS traffic
          lights AND the buttons clear of the Windows caption-button overlay:
          this overlay covers the whole window, title bar included, so without
          it the name (macOS) or Download + Close (Windows) render underneath
          the window buttons. On Windows that left the window's own X as the
          only visible close, which quit the app (QA TC-032/033/037).
          It stands in for the title bar it covers, so it drags the window;
          the buttons opt out or the drag region would swallow their clicks. */}
      <div data-testid="viewer-header" className="titlebar-inset titlebar-drag flex shrink-0 items-center justify-between border-b pe-4 py-2.5" style={{ borderColor: "var(--color-border)" }}>
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <svg aria-hidden="true" viewBox="0 0 14 14" fill="none" width="14" height="14" className="shrink-0 text-[var(--color-text-muted)]">
            <path d="M1 7s2.5-4.5 6-4.5S13 7 13 7s-2.5 4.5-6 4.5S1 7 1 7z" stroke="currentColor" strokeWidth="1.1" />
            <circle cx="7" cy="7" r="2" stroke="currentColor" strokeWidth="1.1" />
          </svg>
          <span dir={ownDir} className="truncate text-sm font-semibold">{file.name}</span>
          <span dir="ltr" className="shrink-0 text-xs text-[var(--color-text-muted)]">{counter}</span>
        </div>
        <div className="titlebar-no-drag flex shrink-0 items-center gap-1">
          {hasPrev && (
            <button className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-[var(--color-bg-tertiary)]" onClick={() => onNavigate(navFiles[idx - 1])} title={t("common.tooltip.previous")}>
              <ChevronLeft size={16} className="text-[var(--color-text-muted)] rtl:-scale-x-100" />
            </button>
          )}
          {hasNext && (
            <button className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-[var(--color-bg-tertiary)]" onClick={() => onNavigate(navFiles[idx + 1])} title={t("common.tooltip.next")}>
              <ChevronRight size={16} className="text-[var(--color-text-muted)] rtl:-scale-x-100" />
            </button>
          )}
          {onEdit && canEditText(file) && (
            <button
              data-testid="viewer-edit"
              className="flex h-8 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium text-[var(--color-text)] hover:bg-[var(--color-bg-tertiary)]"
              onClick={() => onEdit(file)}
            >
              <SquarePen size={14} className="text-[var(--color-text-muted)]" />
              {t("files.edit")}
            </button>
          )}
          {/* The collapsed form of the version panel. Carries the count so it
              is worth opening only when there is something in there. */}
          {versions.length > 1 && (
            <button
              data-testid="viewer-versions-toggle"
              onClick={toggleVersions}
              aria-expanded={versionsOpen}
              title={versionsOpen ? t("common.tooltip.hideVersions") : t("common.tooltip.versionsVersionCount", { versionCount: versions.length })}
              className={`flex h-8 items-center gap-1 rounded-md px-2 text-xs font-medium hover:bg-[var(--color-bg-tertiary)] ${
                versionsOpen ? "bg-[var(--color-bg-tertiary)] text-[var(--color-text)]" : "text-[var(--color-text-muted)]"
              }`}
            >
              <Clock size={14} />
              {versions.length}
            </button>
          )}
          <button className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-[var(--color-bg-tertiary)]" onClick={() => onDownload()} title={t("common.action.download")}>
            <Download size={16} className="text-[var(--color-text-muted)]" />
          </button>
          <button data-testid="viewer-close" aria-label={t("common.tooltip.closeEsc")} className="ms-1 flex h-8 w-8 items-center justify-center rounded-md hover:bg-[var(--color-bg-tertiary)]" onClick={handleClose} title={t("common.tooltip.closeEsc")}>
            <X size={16} className="text-[var(--color-text-muted)]" />
          </button>
        </div>
      </div>

      {/* Body + version sidebar */}
      <div className="flex min-h-0 flex-1">
        {/* File content */}
        {/* Audio owns the whole area - it is a surface, not an object sitting
            on one - so it drops the centring and padding every other type wants.
            Archive joins it for the same reason: its own two-column layout
            (tree + preview) is a surface, not an object sitting on one. */}
        <div className={`flex min-h-0 min-w-0 flex-1 bg-[var(--color-bg-secondary)] ${isAudio(file.name) || isArchive(file.name) ? "overflow-hidden" : isVideo(file.name) ? "items-center justify-center overflow-hidden p-6" : "items-center justify-center overflow-auto p-6"}${overlay ? " relative" : ""}`}>
          <FileContent file={file} files={files} rawUrl={rawUrl} version={previewVersion} archiveVersion={archiveVersion} unlockToken={unlockToken} onDownload={onDownload} onNavigate={onNavigate} workspaceId={workspaceId} />
          {overlay && <div data-testid="viewer-overlay" className="pointer-events-none absolute inset-0 z-10">{overlay}</div>}
        </div>

        {/* Version sidebar. Mounted whenever the file has history - a file
            with a single version has nothing to show, so it gets neither the
            panel nor the header toggle. Open/collapsed is a width transition
            on the aside (.viewer-versions-panel in index.css), which needs
            the element in the tree in both states; the inner w-52 wrapper
            carries the border and keeps the content full-width while the
            clip slides. */}
        {versions.length > 1 && (
        <aside
          data-testid="viewer-versions-panel"
          data-open={versionsOpen || undefined}
          className="viewer-versions-panel flex shrink-0"
        >
          <div className="flex w-52 shrink-0 flex-col border-s bg-[var(--color-bg)]" style={{ borderColor: "var(--color-border)" }}>
          <div className="flex shrink-0 items-center gap-1.5 border-b px-3.5 py-2.5 text-xs font-semibold" style={{ borderColor: "var(--color-border)" }}>
            <button
              onClick={toggleVersions}
              title={t("common.accessibility.collapseVersions")}
              aria-label={t("common.accessibility.collapseVersions")}
              className="-ms-1 flex size-5 items-center justify-center rounded hover:bg-[var(--color-bg-tertiary)]"
            >
              <ChevronRight size={13} className="text-[var(--color-text-muted)] rtl:-scale-x-100" />
            </button>
            {t("common.label.versions")}
            <div className="ms-auto flex items-center gap-0.5">
              <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded border px-1 text-[10px] text-[var(--color-text-muted)]" style={{ borderColor: "var(--color-border)" }}>↑</kbd>
              <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded border px-1 text-[10px] text-[var(--color-text-muted)]" style={{ borderColor: "var(--color-border)" }}>↓</kbd>
            </div>
          </div>
          <div className="flex-1 overflow-y-auto p-1.5">
            {versions.length === 0 ? (
              <p className="py-5 text-center text-xs text-[var(--color-text-muted)]">{t("common.empty.noVersionHistory")}</p>
            ) : (
              versions.map((v) => {
                const isActive = v.version_number === activeVersion;
                const isLatest = v.version_number === versions[0].version_number;
                const d = new Date(v.created_at * 1000);
                const dateStr = d.toLocaleDateString(intlLocale("en-US"), { month: "short", day: "numeric", year: "numeric" });
                const timeStr = d.toLocaleTimeString(intlLocale("en-US"), { hour: "2-digit", minute: "2-digit" });
                return (
                  <button
                    key={v.version_number}
                    className={`mb-0.5 block w-full rounded-md px-2.5 py-2 text-start transition-colors ${isActive ? "bg-[var(--color-bg-tertiary)] shadow-[inset_2px_0_0_var(--color-primary)] rtl:shadow-[inset_-2px_0_0_var(--color-primary)]" : "hover:bg-[var(--color-bg-secondary)]"}`}
                    onClick={() => setActiveVersion(v.version_number)}
                  >
                    <div className="flex items-center gap-1.5 text-xs font-semibold">
                      {t("common.label.v")}{v.version_number}
                      {isLatest && (
                        <span className="rounded bg-[var(--brand)] px-1.5 py-px text-[9px] font-semibold uppercase tracking-wide text-[var(--brand-foreground)]">{t("common.status.latest")}</span>
                      )}
                    </div>
                    <div className="mt-0.5 text-[11px] text-[var(--color-text-muted)]">
                      {humanSize(v.size_bytes)} &middot; {dateStr} {timeStr}
                    </div>
                    {v.uploader_name && (
                      <div className="text-[11px] text-[var(--color-text-muted)]">{v.uploader_name}</div>
                    )}
                  </button>
                );
              })
            )}
          </div>
          </div>
        </aside>
        )}
      </div>

      {/* "In this photo" (Personas): the people this device's Personas found
          in an image, each a link to the persona's page. Nothing is asked of
          a server; shown only while Personas is ready. The desktop viewer
          has no details column, so the row sits above the strip. */}
      {workspaceId && isImage(file.name) && (
        <PeopleChips wsId={workspaceId} fileId={file.id} inline className="shrink-0 border-t px-4 py-2" style={{ borderColor: "var(--color-border)" }} />
      )}

      {/* Thumbnail strip footer */}
      <div className="flex shrink-0 items-center justify-center gap-2 border-t px-3 py-2" style={{ borderColor: "var(--color-border)" }}>
        <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded border px-1 text-[10px] text-[var(--color-text-muted)]" style={{ borderColor: "var(--color-border)" }}>{dir === "rtl" ? "→" : "←"}</kbd>
        <div className="flex flex-1 items-center justify-center gap-1.5 overflow-x-auto">
          {thumbFiles.map((f, i) => {
            const realIdx = thumbStart + i;
            const isActive = realIdx === idx;
            return (
              <button
                key={f.id}
                className={`relative flex h-13 w-13 shrink-0 items-center justify-center overflow-hidden rounded-md border-2 bg-[var(--color-bg-tertiary)] transition-colors ${isActive ? "border-[var(--color-primary)]" : "border-transparent hover:border-[var(--color-text-muted)]/40"}`}
                onClick={() => onNavigate(navFiles[realIdx])}
                title={f.name}
              >
                <FilePreviewImage
                  fileId={f.id}
                  fileName={f.name}
                  version={isActive ? newestVersion || undefined : f.current_version}
                  size={128}
                  className="h-full w-full object-cover"
                  fallback={<img src={fileIconSrc(f.name)} alt="" className="h-6 w-6" />}
                />
                {isLiveStill(f) && <LiveBadge size="glyph" className="absolute top-0.5 inset-s-0.5" />}
                {isVideo(f.name) && (
                  <div className="absolute bottom-0.5 inset-e-0.5 flex h-3.5 w-3.5 items-center justify-center rounded bg-black/50">
                    <svg aria-hidden="true" viewBox="0 0 8 8" fill="none" width="8" height="8"><path d="M2 1.5l4.5 2.5L2 6.5z" fill="#fff" /></svg>
                  </div>
                )}
              </button>
            );
          })}
        </div>
        <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded border px-1 text-[10px] text-[var(--color-text-muted)]" style={{ borderColor: "var(--color-border)" }}>{dir === "rtl" ? "←" : "→"}</kbd>
      </div>
    </div>
  );
}

// ── File content renderer ─────────────────────────────────

function FileContent({ file, files, rawUrl, version, archiveVersion, unlockToken, onDownload, onNavigate, workspaceId }: { file: ViewerFile; files: ViewerFile[]; rawUrl: string; version?: number; archiveVersion?: number; unlockToken?: string | null; onDownload: () => void; onNavigate: (f: ViewerFile) => void; workspaceId?: string }) {
  const ownDir = useAutoDir();
  const t = useT();
  const ext = extOf(file.name);

  if (isVcard(file.name)) {
    return <VCardView file={file} rawUrl={rawUrl} />;
  }

  // Ahead of the text check (an .ics is text): the agenda first, with the
  // text viewer as its source tab and as the view for a file with no events.
  if (isCalendar(file.name, file.mime_type)) {
    return (
      <CalendarView
        file={file}
        rawUrl={rawUrl}
        source={<TextViewer file={file} rawUrl={rawUrl} onDownload={onDownload} />}
        oversize={<OversizeFallback file={file} onDownload={onDownload} />}
      />
    );
  }

  if (isImage(file.name)) {
    if (isLiveStill(file)) {
      return <LivePhotoStage key={file.live_video_id!} file={file} twinId={file.live_video_id!} version={archiveVersion} query={unlockToken ? `ut=${encodeURIComponent(unlockToken)}` : undefined} />;
    }
    return (
      <FilePreviewImage
        fileId={file.id}
        fileName={file.name}
        // Named even when it is the current one: a picture made for a version is
        // kept for good, so an address without it would show the old one.
        version={archiveVersion}
        query={unlockToken ? `ut=${encodeURIComponent(unlockToken)}` : undefined}
        size={1600}
        className="max-h-full max-w-full rounded-md object-contain"
        alt={file.name}
        fallback={<img src={fileIconSrc(file.name)} alt={file.name} className="h-24 w-24" />}
      />
    );
  }

  if (isVideo(file.name)) {
    // A Live Photo's twin opened directly (list view, search) is an ordinary
    // video slide with one addition: a way back to the still it belongs to.
    const still = isLiveTwin(file) ? files.find((f) => f.id === file.live_photo_id) : null;
    // Keyed on the file so a decode failure on one file does not follow the
    // user to the next one in the strip.
    return (
      <div className="relative h-full w-full max-w-full max-h-full flex items-center justify-center">
        <VideoPlayer key={file.id} file={file} files={files} rawUrl={rawUrl} version={version} onDownload={onDownload} />
        {still && (
          <button
            type="button"
            className="absolute top-3 inset-s-3 z-10 rounded-full bg-black/45 px-2 py-0.5 font-mono text-[10px] text-white hover:bg-black/60"
            onClick={() => onNavigate(still)}
          >
            {t("common.action.livePhotoVideoOfStillName", { stillName: still.name })}
          </button>
        )}
      </div>
    );
  }

  if (isAudio(file.name)) {
    return (
      <AudioPlayer
        file={file}
        files={files}
        rawUrl={rawUrl}
        downloadUrl={rawUrl}
        version={version}
        onNavigate={onNavigate}
      />
    );
  }

  if (isPdf(file.name)) {
    return (
      <div dir="ltr" className="h-full w-full">
        <iframe src={`${rawUrl}#toolbar=1`} className="h-full w-full rounded-md border-none bg-white" title={t("common.tooltip.pdfName", { name: file.name })} />
      </div>
    );
  }

  // Office documents have no native renderer here either: the server converts
  // them and this shows the resulting PDF. Placed after isPdf so a real .pdf
  // never takes the conversion path.
  if (isOfficeFile(file.name)) {
    return <OfficePreview file={file} version={version} onDownload={onDownload} />;
  }

  // Before the text check: an .epub is a zip, so isTextReadable could not claim
  // it, but a .fb2 is XML and would otherwise render as markup instead of a book.
  if (isBook(file.name)) {
    return <BookViewer key={rawUrl} file={file} rawUrl={rawUrl} />;
  }

  // An archive is browsed, not rendered: the pane lists its entries and points
  // the existing viewers at one entry at a time. After isBook on purpose -
  // .cbz and .epub are zips too, and they already have a better home.
  if (isArchive(file.name)) {
    return <ArchiveViewer key={file.id} file={file} version={archiveVersion} unlockToken={unlockToken} onDownload={onDownload} workspaceId={workspaceId} />;
  }

  // Ahead of the text check: these are text with a better shape available
  // (same split the web and mobile viewers make). Both fall back to the
  // plain text viewer for degenerate content.
  if (ext === "md" || ext === "markdown") {
    return <MarkdownViewer file={file} rawUrl={rawUrl} onDownload={onDownload} />;
  }
  if (ext === "csv" || ext === "tsv") {
    return <CsvViewer file={file} rawUrl={rawUrl} onDownload={onDownload} />;
  }

  if (isTextReadable(file.name, file.mime_type)) {
    return <TextViewer file={file} rawUrl={rawUrl} onDownload={onDownload} />;
  }

  // Fallback
  return (
    <div className="rounded-xl border bg-[var(--color-bg)] p-10 text-center" style={{ borderColor: "var(--color-border)", minWidth: 280 }}>
      <p className="mb-3 text-4xl font-bold tracking-wider text-[var(--color-text-muted)]/40">{ext.toUpperCase() || t("common.label.fileUppercase")}</p>
      <p dir={ownDir} className="mb-5 break-all text-sm text-[var(--color-text-muted)]">{file.name}</p>
      <button
        onClick={() => onDownload()}
        className="inline-flex items-center gap-2 rounded-lg px-5 py-2.5 text-sm font-semibold text-[var(--color-primary-fg)] hover:opacity-90"
        style={{ background: "var(--color-primary)" }}
      >
        <Download size={16} /> {t("common.action.download")}
      </button>
    </div>
  );
}

const TEXT_PREVIEW_MAX = 2 * 1024 * 1024; // 2 MB
const HIGHLIGHT_MAX = 300 * 1024;         // 300 KB

function TextViewer({ file, rawUrl, onDownload }: { file: ViewerFile; rawUrl: string; onDownload: () => void }) {
  const t = useT();
  const ext = extOf(file.name);
  const [plain, setPlain] = useState<string | null>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [state, setState] = useState<"loading" | "ok" | "toobig" | "binary" | "error">("loading");
  const [findOpen, setFindOpen] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const find = useInFileFind(contentRef);

  // Fetch + detect
  useEffect(() => {
    setPlain(null); setHtml(null); setFindOpen(false); find.clear();
    if (file.size_bytes > TEXT_PREVIEW_MAX) { setState("toobig"); return; }
    setState("loading");
    let cancelled = false;
    // no-cache: /raw is cached for an hour; revalidating (a cheap 304 when
    // unchanged) shows an edit made in the text editor straight away.
    fetch(rawUrl, { credentials: "include", cache: "no-cache" })
      .then((r) => (r.ok ? r.text() : Promise.reject()))
      .then((text) => {
        if (cancelled) return;
        if (looksBinary(text.slice(0, 8192))) { setState("binary"); return; }
        setPlain(text);
        setState("ok");
        if (text.length <= HIGHLIGHT_MAX) {
          highlightToHtml(text, langFromExtension(file.name))
            .then((h) => { if (!cancelled) { setHtml(h); requestAnimationFrame(() => find.refresh()); } })
            .catch(() => { /* keep plain */ });
        }
      })
      .catch(() => { if (!cancelled) setState("error"); });
    return () => { cancelled = true; };
  }, [rawUrl, file.name, file.size_bytes]); // eslint-disable-line react-hooks/exhaustive-deps

  // Edit › Find… (⌘F on macOS arrives this way: the menu owns the accelerator
  // there, so the keydown below never fires). Claimed only while there is
  // text to search, otherwise the app-wide search takes it.
  useMenuActions((action) => {
    if (state !== "ok" || !isSimple(action, "find")) return false;
    setFindOpen(true);
    return true;
  });

  // Ctrl/Cmd+F opens our find bar (intercept native find while a text file is shown)
  useEffect(() => {
    if (state !== "ok") return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setFindOpen(true);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [state]);

  if (state === "toobig") {
    return <OversizeFallback file={file} onDownload={onDownload} />;
  }
  if (state === "binary" || state === "error") {
    return <OversizeFallback file={file} onDownload={onDownload}
      note={state === "binary" ? t("common.error.thisFileIsNotTextPreviewable") : t("common.error.failedToLoadFileContent")} />;
  }

  return (
    <div className="relative flex h-full w-full flex-col self-stretch overflow-hidden rounded-lg bg-[#1e1e1e]">
      <div className="sticky top-0 z-10 border-b border-white/10 bg-[#1e1e1e] px-4 py-2 font-mono text-[11px] text-white/40">
        {langFromExtension(file.name) === "text" ? ext.toUpperCase() : langFromExtension(file.name)}
      </div>
      {findOpen && <TextFindBar find={find} onClose={() => { setFindOpen(false); find.clear(); }} />}
      <div ref={contentRef} className="flex-1 overflow-auto text-[13px] leading-relaxed [&_pre]:m-0 [&_pre]:!bg-transparent [&_pre]:px-4 [&_pre]:py-4 [&_pre]:whitespace-pre-wrap [&_pre]:break-words">
        {html
          ? <div dangerouslySetInnerHTML={{ __html: html }} />
          : <pre className="m-0 whitespace-pre-wrap break-words px-4 py-4 font-mono text-[#d4d4d4]">{plain ?? t("common.status.loading")}</pre>}
      </div>
    </div>
  );
}

function OversizeFallback({ file, onDownload, note }: { file: ViewerFile; onDownload: () => void; note?: string }) {
  const ownDir = useAutoDir();
  const t = useT();
  const sizeStr = humanSize(file.size_bytes);
  return (
    <div className="rounded-xl border bg-[var(--color-bg)] p-10 text-center" style={{ borderColor: "var(--color-border)", minWidth: 280 }}>
      <p className="mb-3 text-4xl font-bold tracking-wider text-[var(--color-text-muted)]/40">{extOf(file.name).toUpperCase() || t("common.label.fileUppercase")}</p>
      <p dir={ownDir} className="mb-2 break-all text-sm text-[var(--color-text-muted)]">{file.name}</p>
      <p className="mb-5 text-xs text-[var(--color-text-muted)]">{note ?? t("common.error.fileTooLargeToPreviewInlineSizeStr", { sizeStr })}</p>
      <button
        onClick={() => onDownload()}
        className="inline-flex items-center gap-2 rounded-lg px-5 py-2.5 text-sm font-semibold text-[var(--color-primary-fg)] hover:opacity-90"
        style={{ background: "var(--color-primary)" }}
      >
        <Download size={16} /> {t("common.action.download")}
      </button>
    </div>
  );
}


// ── CSV / Markdown ────────────────────────────────────────

/**
 * The fetch half of TextViewer, for the stages that render the body as
 * something other than highlighted source. Same caps, same binary sniff.
 * Results are tagged with the url they came from, so a stale response is
 * simply not-yet-loaded rather than the previous file's body - and no state
 * is written synchronously inside the effect.
 */
function useTextBody(file: ViewerFile, rawUrl: string): { text: string | null; state: "loading" | "ok" | "toobig" | "binary" | "error" } {
  const toobig = file.size_bytes > TEXT_PREVIEW_MAX;
  const [fetched, setFetched] = useState<{ url: string; state: "ok" | "binary" | "error"; text: string | null } | null>(null);

  useEffect(() => {
    if (toobig) return;
    let cancelled = false;
    // no-cache: /raw is cached for an hour; revalidating (a cheap 304 when
    // unchanged) shows an edit made in the text editor straight away.
    fetch(rawUrl, { credentials: "include", cache: "no-cache" })
      .then((r) => (r.ok ? r.text() : Promise.reject()))
      .then((body) => {
        if (cancelled) return;
        if (looksBinary(body.slice(0, 8192))) setFetched({ url: rawUrl, state: "binary", text: null });
        else setFetched({ url: rawUrl, state: "ok", text: body });
      })
      .catch(() => { if (!cancelled) setFetched({ url: rawUrl, state: "error", text: null }); });
    return () => { cancelled = true; };
  }, [rawUrl, toobig]);

  if (toobig) return { text: null, state: "toobig" };
  if (!fetched || fetched.url !== rawUrl) return { text: null, state: "loading" };
  return { text: fetched.text, state: fetched.state };
}

/**
 * A CSV as the table it is, instead of a wall of commas. Same split the web
 * and mobile viewers make; anything the parser deems not-really-a-table
 * falls back to the highlighted text view.
 */
function CsvViewer({ file, rawUrl, onDownload }: { file: ViewerFile; rawUrl: string; onDownload: () => void }) {
  const t = useT();
  const { text, state } = useTextBody(file, rawUrl);
  const table = useMemo(() => (text == null ? null : parseCsvTable(text)), [text]);

  if (state === "toobig") return <OversizeFallback file={file} onDownload={onDownload} />;
  if (state === "binary" || state === "error") {
    return <OversizeFallback file={file} onDownload={onDownload} note={state === "binary" ? t("common.error.thisFileIsNotTextPreviewable") : t("common.error.failedToLoadFileContent")} />;
  }
  if (state === "loading") {
    return <div className="flex h-full w-full items-center justify-center text-sm text-[var(--color-text-muted)]">{t("common.status.loading")}</div>;
  }
  if (!table) return <TextViewer file={file} rawUrl={rawUrl} onDownload={onDownload} />;

  const totalRows = table.rows.length + table.truncatedRows;
  return (
    <div className="relative flex h-full w-full flex-col self-stretch overflow-hidden rounded-lg border bg-[var(--color-bg)]" style={{ borderColor: "var(--color-border)" }}>
      <div className="sticky top-0 z-10 flex items-baseline gap-3 border-b px-4 py-2 font-mono text-xs text-[var(--color-text-muted)]" style={{ borderColor: "var(--color-border)" }}>
        <span className="uppercase">{extOf(file.name) || t("common.label.csv")}</span>
        <span className="ms-auto">{t("common.label.rowColumnsCols", { totalRows, columns: table.columns })}</span>
      </div>
      <div className="flex-1 overflow-auto">
        <table className="w-max min-w-full border-collapse font-mono text-xs">
          <thead className="sticky top-0 bg-[var(--color-bg-secondary)]">
            <tr>
              {table.header.map((cell, c) => (
                <th key={c} className="max-w-105 overflow-hidden text-ellipsis whitespace-nowrap border-b px-3 py-2 text-start font-semibold" style={{ borderColor: "var(--color-border)" }}>{cell}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((row, r) => (
              <tr key={r} className="border-b last:border-b-0" style={{ borderColor: "var(--color-border)" }}>
                {row.map((cell, c) => (
                  <td key={c} className="max-w-105 overflow-hidden text-ellipsis whitespace-nowrap px-3 py-1.5">{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {table.truncatedRows > 0 && (
          <p className="px-3 py-2.5 font-mono text-xs text-[var(--color-text-muted)]">
            {t("common.description.moreRowDownloadTheFileForAllOfIt", { truncatedRows: table.truncatedRows })}
          </p>
        )}
      </div>
    </div>
  );
}

/** Markdown rendered as the document it is, with the source one click away. */
function MarkdownViewer({ file, rawUrl, onDownload }: { file: ViewerFile; rawUrl: string; onDownload: () => void }) {
  const t = useT();
  const { text, state } = useTextBody(file, rawUrl);
  const [mode, setMode] = useState<"rendered" | "source">("rendered");
  const blocks = useMemo(() => (text == null || mode !== "rendered" ? null : parseMarkdown(text)), [text, mode]);

  if (state === "toobig") return <OversizeFallback file={file} onDownload={onDownload} />;
  if (state === "binary" || state === "error") {
    return <OversizeFallback file={file} onDownload={onDownload} note={state === "binary" ? t("common.error.thisFileIsNotTextPreviewable") : t("common.error.failedToLoadFileContent")} />;
  }
  if (state === "loading") {
    return <div className="flex h-full w-full items-center justify-center text-sm text-[var(--color-text-muted)]">{t("common.status.loading")}</div>;
  }

  return (
    <div className="relative flex h-full w-full flex-col self-stretch overflow-hidden rounded-lg border bg-[var(--color-bg)]" style={{ borderColor: "var(--color-border)" }}>
      <div className="sticky top-0 z-10 flex items-center gap-3 border-b px-4 py-2" style={{ borderColor: "var(--color-border)" }}>
        <span className="font-mono text-xs uppercase text-[var(--color-text-muted)]">{t("common.label.markdown")}</span>
        <div role="tablist" aria-label={t("common.accessibility.markdownView")} className="ms-auto flex gap-0.5 rounded-lg bg-[var(--color-bg-secondary)] p-0.5">
          {(["rendered", "source"] as const).map((m) => (
            <button
              key={m}
              role="tab"
              aria-selected={mode === m}
              className="h-6 rounded-md px-2.5 text-xs font-medium capitalize transition-colors"
              style={mode === m ? { background: "var(--color-bg)", color: "var(--color-text)" } : { color: "var(--color-text-muted)" }}
              onClick={() => setMode(m)}
            >
              {t(m === "rendered" ? "common.label.rendered" : "common.label.source")}
            </button>
          ))}
        </div>
      </div>
      {mode === "source" ? (
        <pre className="m-0 flex-1 overflow-auto whitespace-pre-wrap break-words px-4 py-4 font-mono text-xs leading-relaxed">{text}</pre>
      ) : (
        <div className="flex-1 overflow-auto">
          <div className="mx-auto max-w-3xl px-8 py-6">
            {blocks?.map((block, i) => <MdBlockView key={i} block={block} />)}
          </div>
        </div>
      )}
    </div>
  );
}

const MD_HEADING_CLASS: Record<1 | 2 | 3, string> = {
  1: "mt-6 text-2xl font-bold first:mt-0",
  2: "mt-5 text-xl font-bold first:mt-0",
  3: "mt-4 text-base font-bold first:mt-0",
};

function MdBlockView({ block }: { block: MdBlock }) {
  if (block.kind === "heading") {
    const H = (`h${block.level}`) as "h1" | "h2" | "h3";
    return <H className={MD_HEADING_CLASS[block.level]}><MdInline tokens={block.inline} /></H>;
  }
  if (block.kind === "code") {
    return <pre className="mt-3 overflow-x-auto rounded-lg bg-[var(--color-bg-secondary)] p-3 font-mono text-xs leading-relaxed">{block.text}</pre>;
  }
  if (block.kind === "quote") {
    return (
      <blockquote className="mt-3 border-s-2 ps-3 text-sm italic leading-relaxed text-[var(--color-text-muted)]" style={{ borderColor: "var(--color-border)" }}>
        <MdInline tokens={block.inline} />
      </blockquote>
    );
  }
  if (block.kind === "list") {
    const L = block.ordered ? "ol" : "ul";
    return (
      <L className={`mt-3 space-y-1 ps-5 text-sm leading-relaxed ${block.ordered ? "list-decimal" : "list-disc"}`}>
        {block.items.map((item, i) => <li key={i}><MdInline tokens={item} /></li>)}
      </L>
    );
  }
  if (block.kind === "hr") return <hr className="mt-4 border-t" style={{ borderColor: "var(--color-border)" }} />;
  return <p className="mt-3 text-sm leading-relaxed first:mt-0"><MdInline tokens={block.inline} /></p>;
}

function MdInline({ tokens }: { tokens: InlineToken[] }) {
  return (
    <>
      {tokens.map((t, i) => {
        if (t.kind === "bold") return <strong key={i}>{t.text}</strong>;
        if (t.kind === "italic") return <em key={i}>{t.text}</em>;
        if (t.kind === "code") return <code key={i} className="rounded bg-[var(--color-bg-secondary)] px-1 py-0.5 font-mono text-xs">{t.text}</code>;
        if (t.kind === "link") {
          // Renderer windows must not navigate: the main process opens
          // external links in the system browser via window.open handling.
          // That is a second line of defense, not the first: the URL comes
          // straight from an untrusted file's bytes, so the sink itself
          // refuses anything but http/https/mailto before it ever reaches
          // the DOM as an href.
          if (!isLinkableUrl(t.url)) return <span key={i}>{t.text}</span>;
          return <a key={i} href={t.url} target="_blank" rel="noreferrer" className="underline" style={{ color: "var(--color-primary-text)" }}>{t.text}</a>;
        }
        return <span key={i}>{t.text}</span>;
      })}
    </>
  );
}

export { downloadViaDialog };
