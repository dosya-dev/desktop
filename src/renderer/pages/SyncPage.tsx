import { memo, useState, useEffect, useMemo, useRef, useId } from "react";
import { useShallow } from "zustand/react/shallow";
import { useLocation } from "react-router-dom";
import { useAuth } from "../lib/auth-context";
import { useDistribution } from "../lib/use-distribution";
import { chooseSyncFolder } from "../lib/sync-folder-choice";
import { FinderLocationToggle } from "../components/FinderLocationToggle";
import { DriveToggle } from "@/components/DriveToggle";
import { UsageDataToggle } from "@/components/UsageDataToggle";
import { useQuery } from "@tanstack/react-query";
import {
  RefreshCw,
  Plus,
  FolderSync,
  Pause,
  Play,
  Trash2,
  FolderOpen,
  Loader2,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  Clock,
  Upload,
  Download,
  Settings,
  Zap,
  MoreHorizontal,
  HelpCircle,
  X,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  ShieldCheck,
  HardDriveDownload,
  Bug,
  History,
  Folder,
  ShieldOff,
} from "lucide-react";
import { useSyncStore, type SyncPairRuntimeStatus, type SyncLogEntry, type ActiveTransfer } from "@/lib/sync-store";
import { useWorkspace } from "@/lib/workspace-context";
import { api } from "@/lib/api-client";
import { formatBytes, formatRelative } from "@/lib/format";
import { FolderIcon, syncIconSrc } from "@/components/files/FileIcon";
import { toast } from "sonner";
import { Bdi, externalDir, ipcErrorText, useAutoDir } from "@/lib/bidi-ui";
import { openReport } from "../lib/report-problem-store";
import { ConflictList } from "../components/sync/ConflictList";
import { ErrorState } from "../components/ErrorState";
import { EmptyState } from "../components/EmptyState";
import { Menu } from "@/components/ui/Menu";
import { useDialog } from "@/lib/use-dialog";
import { intlLocale } from "@/lib/locale-state";
import { translateExternal, useDir, useT } from "@/lib/i18n";
import { usePairFolderLabel } from "@/lib/root-pairs";
import { useNow } from "@/lib/use-now";
import { DEFAULT_ROOT_FOLDER_NAME, DEFAULT_WORKSPACE_NAME } from "../../main/sync-pair-label";
import { isEngineParkedMessage } from "../../main/engine-parked";
import type { MessageKey } from "../../i18n/keys";

type Tab = "overview" | "conflicts" | "activity" | "settings";

// Stable empty arrays so the useMemo derivations below don't see a new `[]`
// reference on every render when the store is momentarily empty.
const EMPTY_PAIRS: SyncPairRuntimeStatus[] = [];
const EMPTY_TRANSFERS: ActiveTransfer[] = [];
const EMPTY_LOGS: SyncLogEntry[] = [];

/**
 * An elapsed-time readout that ticks on its own. Only this label re-renders
 * each second (one shared clock, see use-now.ts), not the page around it.
 */
function Elapsed({ since, format }: { since: number; format?: (time: string) => string }) {
  const now = useNow();
  const time = formatElapsed(now - since);
  return <>{format ? format(time) : time}</>;
}

/** Format an elapsed duration as m:ss or h:mm:ss. */
function formatElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

// Every desc follows the same two-sentence shape at roughly the same length:
// what moves where, then what is ignored or protected. A picker where one
// option explains itself differently than the rest reads as a different KIND
// of option, not a different direction.
//
// `note` is the one thing a mode does NOT do that people expect it to
// (TC-052): Protect & Upload never brings cloud-side changes down, so a
// file deleted in dosya stays on this computer and the folder still reads
// "Synced". Shown under the description in the picker, the help dialog and
// the folder row's mode badge tooltip.
const SYNC_MODES: { id: string; label: MessageKey; desc: MessageKey; note?: MessageKey }[] = [
  { id: "two-way", label: "sync.label.fullSync", desc: "sync.description.changesOnEitherSideAreMirroredToTheOther" },
  { id: "push", label: "sync.label.pushToCloud", desc: "sync.description.localChangesAreSentToTheCloudIncludingDeletions" },
  {
    id: "push-safe",
    label: "sync.label.protectUpload",
    desc: "sync.description.localFilesAreUploadedToTheCloudAsThey",
    note: "sync.description.filesYouDeleteOrChangeInDosyaStayOnThisComputer",
  },
  { id: "pull", label: "sync.label.pullFromCloud", desc: "sync.description.cloudChangesAreDownloadedToThisDeviceIncludingDeletions" },
  { id: "pull-safe", label: "sync.label.saveToDevice", desc: "sync.description.cloudFilesAreDownloadedToThisDeviceAsThey" },
];

/** This computer is the source: the server's files are not brought here. */
const isUploadOnly = (mode: string): boolean => mode === "push" || mode === "push-safe";

/**
 * A "1. Pick a folder..." step: the number keeps its bold styling wherever
 * the translation's leading "N." is; a translation without one renders plain.
 */
function NumberedStep({ text }: { text: string }) {
  const m = /^(\d+\.)\s+([\s\S]*)$/.exec(text);
  if (!m) return <li className="flex gap-2">{text}</li>;
  return <li className="flex gap-2"><span className="font-semibold text-[var(--color-text)] shrink-0">{m[1]}</span> {m[2]}</li>;
}

/** The sync engine did not answer: never an empty list, never "No issues". */
function SyncUnreachable({ onRetry, onOpenOverview, testId }: { onRetry: () => void; onOpenOverview?: () => void; testId: string }) {
  const t = useT();
  return (
    <ErrorState
      testId={testId}
      icon={RefreshCw}
      title={t("sync.error.cantReachSyncRightNow")}
      description={t("sync.error.soWeCantSayWhetherAnythingNeedsYourAttention")}
      onRetry={onRetry}
      secondary={onOpenOverview && { label: t("sync.action.openOverview"), onClick: onOpenOverview, testId: `${testId}-overview` }}
    />
  );
}

function SyncTabSkeleton() {
  return (
    <div className="space-y-2" aria-busy="true">
      {[1, 2, 3].map((i) => (
        <div key={i} className="h-12 animate-pulse rounded-lg bg-[var(--color-bg-tertiary)]" />
      ))}
    </div>
  );
}

export function SyncPage() {
  const ownDir = useAutoDir();
  const t = useT();
  const { active, workspaces } = useWorkspace();
  // Field selectors, so a change to anything else in the store does not
  // re-render the page. `status` itself still changes on every engine tick.
  const { status, isLoading, loadFailed, init, refresh } = useSyncStore(
    useShallow((s) => ({ status: s.status, isLoading: s.isLoading, loadFailed: s.loadFailed, init: s.init, refresh: s.refresh })),
  );
  const [tab, setTab] = useState<Tab>("overview");
  const [showAdd, setShowAdd] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const helpDialog = useDialog(() => setShowHelp(false));
  // Sync › Add Folder to Sync… arrives as `/sync?add=1`, with `localPath` when
  // the folder is known already (photos just received from a phone).
  const location = useLocation();
  const search = new URLSearchParams(location.search);
  const addRequested = search.get("add") === "1";
  const requestedPath = addRequested ? search.get("localPath") ?? "" : "";
  useEffect(() => { if (addRequested) setShowAdd(true); }, [addRequested, location.key]);

  useEffect(() => {
    const cleanup = init();
    return cleanup;
  }, [init]);
  const retryLoad = () => { void refresh().catch(() => {}); };

  // Sandboxed builds: reopening the picker is the only way to get a fresh
  // macOS grant. The new bookmark is saved with whatever folder the user
  // points at, which may legitimately be a moved or renamed one.
  const reselectFolder = async (pairId: string, currentPath: string) => {
    const picked = await window.electronAPI.pickLocalFolder({ defaultPath: currentPath });
    if (!picked) return;
    await window.electronAPI.updateSyncPair(pairId, { localPath: picked.path, bookmark: picked.bookmark });
    await refresh();
  };

  // The elapsed-time readouts advance every second even when the engine
  // emits no status updates (a slow or stuck phase) - that ticking clock is
  // what tells the user it's alive, not frozen. <Elapsed> owns that tick, so
  // the page itself no longer re-renders once a second.

  const allPairs = status?.pairs ?? EMPTY_PAIRS;
  const allTransfers = status?.activeTransfers ?? EMPTY_TRANSFERS;

  // Show only data belonging to the active workspace.
  // Sync runs in the background for all workspaces - this is just a UI filter.
  // Memoized on the underlying store data (stable refs when status is unchanged)
  // so unrelated re-renders (typing in a form, switching tabs) don't rebuild
  // these arrays or re-run the syncProgress aggregation below.
  const activeId = active?.id;
  const pairIds = useMemo(
    () => new Set(activeId ? allPairs.filter((p) => p.workspaceId === activeId).map((p) => p.pairId) : allPairs.map((p) => p.pairId)),
    [allPairs, activeId],
  );
  const pairs = useMemo(() => allPairs.filter((p) => pairIds.has(p.pairId)), [allPairs, pairIds]);
  // "Root" on a workspace-root pair in the chosen language; other names as stored.
  const folderName = usePairFolderLabel(pairs);
  const transfers = useMemo(() => allTransfers.filter((t) => pairIds.has(t.pairId)), [allTransfers, pairIds]);
  const transfersByPair = useMemo(() => {
    const m = new Map<string, ActiveTransfer[]>();
    for (const tr of transfers) {
      const list = m.get(tr.pairId);
      if (list) list.push(tr);
      else m.set(tr.pairId, [tr]);
    }
    return m;
  }, [transfers]);
  // Status carries counts only; ConflictList pages the list itself.
  const conflictCountByPair = status?.conflictCountByPair;
  const wsPairIds = useMemo(() => [...pairIds], [pairIds]);
  const wsConflictCount = useMemo(
    () => wsPairIds.reduce((n, id) => n + (conflictCountByPair?.[id] ?? 0), 0),
    [wsPairIds, conflictCountByPair],
  );

  // Aggregate progress across all syncing pairs
  const syncProgress = useMemo(() => {
    // Show banner if any pair has a batch in progress OR there are active transfers
    // (a single large file upload has transfers but totalFilesInBatch may be 1).
    const syncing = pairs.filter(p => p.totalFilesInBatch > 0 || p.status === "syncing");
    const hasActiveTransfers = transfers.length > 0;
    if (syncing.length === 0 && !hasActiveTransfers) return null;

    const totalFiles = syncing.reduce((s, p) => s + p.totalFilesInBatch, 0);
    const completedFiles = syncing.reduce((s, p) => s + p.completedFilesInBatch, 0);
    const totalBytes = syncing.reduce((s, p) => s + (p.totalBytesInBatch || 0), 0);
    const completedBytes = syncing.reduce((s, p) => s + (p.completedBytesInBatch || 0), 0);

    // In-flight transfer bytes (partially uploaded/downloaded files)
    const activeBytes = transfers.reduce((s, t) => s + t.bytesTransferred, 0);
    const activeTotalBytes = transfers.reduce((s, t) => s + t.bytesTotal, 0);

    // Use batch bytes when available, otherwise fall back to active transfer bytes
    // (handles single large file where batch total = file size)
    const effectiveTotalBytes = totalBytes > 0 ? totalBytes : activeTotalBytes;
    const effectiveCompletedBytes = completedBytes + activeBytes;

    let pct = 0;
    if (effectiveTotalBytes > 0) {
      pct = Math.min(100, Math.round((effectiveCompletedBytes / effectiveTotalBytes) * 100));
    } else if (totalFiles > 0) {
      pct = Math.min(100, Math.round((completedFiles / totalFiles) * 100));
    }

    // ETA from earliest batch start, or from earliest active transfer
    let earliest = syncing.reduce((min, p) => (p.batchStartedAt && (min === 0 || p.batchStartedAt < min)) ? p.batchStartedAt : min, 0);
    if (!earliest && transfers.length > 0) {
      earliest = transfers.reduce((min, t) => {
        const started = t.startedAt || 0;
        return started && (min === 0 || started < min) ? started : min;
      }, 0);
    }

    // Raw numbers here; the labels are built at render so a language switch
    // relabels them without waiting for the next status tick.
    let etaSec = 0;
    if (earliest && effectiveTotalBytes > 0 && effectiveCompletedBytes > 0) {
      const elapsed = Date.now() - earliest;
      const speed = effectiveCompletedBytes / elapsed; // bytes/ms
      const remaining = effectiveTotalBytes - effectiveCompletedBytes;
      if (speed > 0 && remaining > 0) etaSec = Math.ceil(remaining / speed / 1000);
    }

    // Speed
    let bytesPerSec = 0;
    if (earliest && effectiveCompletedBytes > 0) {
      const elapsed = Date.now() - earliest;
      bytesPerSec = effectiveCompletedBytes / (elapsed / 1000);
    }

    // Check if any pair is in a preparatory phase (connecting, comparing, scanning, hashing, creating folders).
    // Show the indeterminate scanning banner for all of these - not just phase === "scanning".
    const hasStatusText = syncing.some(p => p.statusText);
    const isTransferring = syncing.some(p => p.phase === "transferring");
    const scanning = !isTransferring && (syncing.some(p => p.phase === "scanning") || hasStatusText);
    const scannedFiles = syncing.reduce((s, p) => s + (p.scannedFiles || 0), 0);
    const scannedFolders = syncing.reduce((s, p) => s + (p.scannedFolders || 0), 0);

    // Earliest sync-cycle start across syncing pairs → drives the elapsed clock.
    const startTimes = syncing.map(p => p.syncStartedAt).filter((t): t is number => !!t);
    const syncStartedAt = startTimes.length ? Math.min(...startTimes) : 0;

    const displayTotalFiles = totalFiles || transfers.length;
    const displayCompletedFiles = completedFiles;

    return {
      totalFiles: displayTotalFiles,
      completedFiles: displayCompletedFiles,
      totalBytes: effectiveTotalBytes,
      completedBytes: effectiveCompletedBytes,
      pct, etaSec, bytesPerSec,
      pairCount: syncing.length || 1,
      scanning,
      isTransferring,
      scannedFiles,
      scannedFolders,
      syncStartedAt,
      statusText: syncing.map(p => p.statusText).find(t => t) || "",
    };
  }, [pairs, transfers]);

  let eta = "";
  let speed = "";
  if (syncProgress) {
    const sec = syncProgress.etaSec;
    if (sec > 0) {
      if (sec < 60) eta = t("sync.label.secSRemaining", { sec });
      else if (sec < 3600) eta = t("sync.label.minutesMRemaining", { minutes: Math.ceil(sec / 60) });
      else eta = t("sync.label.hHMMRemaining", { h: Math.floor(sec / 3600), m: Math.ceil((sec % 3600) / 60) });
    }
    if (syncProgress.bytesPerSec > 0) speed = t("sync.label.bpsS", { bps: formatBytes(syncProgress.bytesPerSec) });
  }

  return (
    <div className="space-y-5" data-testid="sync-page">
      {/* Overall sync progress banner */}
      {syncProgress && (
        <div className="rounded-xl border p-4" style={{ borderColor: "var(--color-primary)", background: "var(--color-primary-bg, var(--color-bg-secondary))" }}>
          {syncProgress.scanning ? (
            /* ── Scanning phase: animated bar + discovered count ── */
            <>
              <div className="flex items-center gap-2 mb-2">
                <Loader2 size={16} className="animate-spin text-[var(--color-primary-text)]" />
                <span dir={externalDir(syncProgress.statusText)} className="text-sm font-semibold">
                  {/* statusText is engine text, translated where the catalog knows it. */}
                  {(syncProgress.statusText && translateExternal(syncProgress.statusText)) || t(syncProgress.pairCount > 1 ? "sync.status.scanningFolders" : "sync.status.scanningFolder")}
                </span>
                {syncProgress.scannedFiles > 0 && (
                  <span className="text-xs text-[var(--color-text-secondary)]">
                    {syncProgress.scannedFolders > 0
                      ? t("sync.description.fileFolderFound", { scannedFiles: syncProgress.scannedFiles, scannedFolders: syncProgress.scannedFolders })
                      : t("sync.label.fileFound", { scannedFiles: syncProgress.scannedFiles })}
                  </span>
                )}
                {syncProgress.syncStartedAt > 0 && (
                  <span className="ms-auto flex items-center gap-1 text-xs text-[var(--color-text-muted)] tabular-nums">
                    <Clock size={11} />
                    <Elapsed since={syncProgress.syncStartedAt} format={(time) => t("sync.label.timeElapsed", { time })} />
                  </span>
                )}
              </div>
              <div className="h-2 w-full rounded-full bg-[var(--color-border)] overflow-hidden">
                <div
                  className="sync-indeterminate h-2 w-1/3 rounded-full"
                  style={{
                    background: "var(--color-primary)",
                    animation: "indeterminate 1.5s ease-in-out infinite",
                  }}
                />
              </div>
              <style>{`@keyframes indeterminate { 0% { transform: translateX(-100%); } 100% { transform: translateX(400%); } } @keyframes indeterminate-rtl { 0% { transform: translateX(100%); } 100% { transform: translateX(-400%); } } [dir="rtl"] .sync-indeterminate { animation-name: indeterminate-rtl !important; }`}</style>
            </>
          ) : (
            /* ── Transferring phase: real progress bar with ETA + active files ── */
            <>
              <div className="flex items-center justify-between mb-2">
                <div className="flex items-center gap-2">
                  <Loader2 size={16} className="animate-spin text-[var(--color-primary-text)]" />
                  <span className="text-sm font-semibold">
                    {syncProgress.totalFiles > 1
                      ? syncProgress.pairCount > 1
                        ? t("sync.label.syncingCompletedFilesOfTotalFilesFilesAcrossPairCountFolders", { completedFiles: syncProgress.completedFiles, totalFiles: syncProgress.totalFiles, pairCount: syncProgress.pairCount })
                        : t("sync.label.syncingCompletedFilesOfTotalFilesFiles", { completedFiles: syncProgress.completedFiles, totalFiles: syncProgress.totalFiles })
                      : syncProgress.pairCount > 1
                        ? t("sync.label.syncingFileAcrossPairCountFolders", { pairCount: syncProgress.pairCount })
                        : t("sync.label.syncingFile")}
                  </span>
                </div>
                <div className="flex items-center gap-3 text-xs text-[var(--color-text-secondary)]">
                  {speed && <span>{speed}</span>}
                  <span>{eta || t("sync.status.estimatingTime")}</span>
                  <span className="font-semibold text-[var(--color-primary-text)]">{syncProgress.pct}%</span>
                </div>
              </div>
              <div role="progressbar" aria-label={t("sync.tooltip.syncInProgress")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={syncProgress.pct} className="h-2 w-full rounded-full bg-[var(--color-border)]">
                <div
                  className="h-2 rounded-full transition-all duration-500"
                  style={{ width: `${Math.max(syncProgress.pct, 1)}%`, background: "var(--color-primary)" }}
                />
              </div>
              {syncProgress.totalBytes > 0 && (
                <p className="mt-1.5 text-[11px] text-[var(--color-text-muted)]">
                  {t("sync.description.completedbytesOfTotalBytes", { completedBytes: formatBytes(syncProgress.completedBytes), totalBytes: formatBytes(syncProgress.totalBytes) })}
                </p>
              )}
              {/* Active transfers - show what's currently uploading/downloading */}
              {transfers.length > 0 && (
                <div className="mt-2 space-y-1">
                  {transfers.slice(0, 5).map((t, i) => {
                    const pct = t.bytesTotal > 0 ? Math.round((t.bytesTransferred / t.bytesTotal) * 100) : 0;
                    return (
                      <div key={i} className="flex items-center gap-2 text-[11px]">
                        {t.direction === "upload" ? (
                          <Upload size={10} className="shrink-0 text-[var(--color-primary-text)]" />
                        ) : (
                          <Download size={10} className="shrink-0 text-[var(--color-primary-text)]" />
                        )}
                        <span dir={ownDir} className="truncate text-[var(--color-text-secondary)] max-w-[200px]">{t.fileName}</span>
                        <span className="ms-auto shrink-0 text-[var(--color-text-muted)]">
                          {formatBytes(t.bytesTransferred)} / {formatBytes(t.bytesTotal)}
                        </span>
                        <div role="progressbar" aria-label={t.fileName} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} className="w-16 h-1 rounded-full bg-[var(--color-border)] shrink-0">
                          <div
                            className="h-1 rounded-full transition-all duration-300"
                            style={{ width: `${Math.max(pct, 2)}%`, background: "var(--color-primary)" }}
                          />
                        </div>
                      </div>
                    );
                  })}
                  {transfers.length > 5 && (
                    <p className="text-[10px] text-[var(--color-text-muted)]">
                      {t("sync.description.countMoreTransferring", { count: transfers.length - 5 })}
                    </p>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}

      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold">{t("common.label.sync")}</h1>
          <p className="text-sm text-[var(--color-text-muted)]">
            {t("sync.description.keepLocalFoldersInSyncWithYourDosyaDev")}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {/* Pause/Resume all pairs in this workspace */}
          {pairs.length > 0 && (() => {
            const allPaused = pairs.every((p) => p.status === "paused");
            const anyRunning = pairs.some((p) => p.status !== "paused");
            return allPaused ? (
              <button
                onClick={async () => {
                  for (const p of pairs) {
                    await window.electronAPI.resumeSyncPair(p.pairId);
                  }
                  refresh();
                }}
                className="flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-secondary)]"
                style={{ borderColor: "var(--color-border)" }}
                title={t("sync.tooltip.resumeAllSyncPairsInThisWorkspace")}
              >
                <Play size={13} /> {t("sync.action.resumeAll")}
              </button>
            ) : (
              <button
                onClick={async () => {
                  for (const p of pairs) {
                    await window.electronAPI.pauseSyncPair(p.pairId);
                  }
                  refresh();
                }}
                className="flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-secondary)]"
                style={{ borderColor: "var(--color-border)" }}
                title={t("sync.tooltip.pauseAllSyncPairsInThisWorkspace")}
              >
                <Pause size={13} /> {t("sync.action.pauseAll")}
              </button>
            );
          })()}
          <button
            onClick={() => setShowHelp(true)}
            className="flex items-center justify-center rounded-full w-7 h-7 text-[var(--color-text-muted)] hover:bg-[var(--color-bg-tertiary)] hover:text-[var(--color-text-secondary)] transition-colors"
            title={t("sync.heading.howSyncWorks")}
          >
            <HelpCircle size={16} />
          </button>
          <button
            onClick={() => setShowAdd(true)}
            className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium text-[var(--color-primary-fg)]"
            style={{ background: "var(--color-primary)" }}
          >
            <Plus size={14} /> {t("sync.action.addSyncFolder")}
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex gap-1 border-b" style={{ borderColor: "var(--color-border)" }}>
        {([
          { id: "overview" as Tab, label: t("shared-links.heading.overview") },
          { id: "conflicts" as Tab, label: t("sync.label.issues"), count: wsConflictCount + pairs.filter((p) => p.status === "error").length },
          { id: "activity" as Tab, label: t("sync.label.activity") },
          { id: "settings" as Tab, label: t("common.label.settings") },
        ]).map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`flex items-center gap-1.5 px-3 pb-2.5 text-sm font-medium transition-colors ${
              tab === t.id
                ? "border-b-2 border-[var(--color-primary)] text-[var(--color-primary-text)]"
                : "text-[var(--color-text-secondary)]"
            }`}
          >
            {t.label}
            {"count" in t && t.count! > 0 && (
              <span className="rounded-full bg-[var(--color-danger)]/10 px-1.5 text-xs text-[var(--color-danger)]">
                {t.count}
              </span>
            )}
          </button>
        ))}
      </div>

      {/* Content */}
      {tab === "overview" && (
        <div>
          {status?.globalPaused && !isLoading && (
            <div className="mb-3 flex items-center justify-between rounded-xl border px-4 py-3" style={{ borderColor: "var(--color-border)" }}>
              <p className="text-sm font-medium">{t("sync.description.syncIsPausedForAllFolders")}</p>
              <button
                onClick={() => { void window.electronAPI.resumeAllSync?.().then(() => refresh()); }}
                className="rounded-lg px-3 py-1.5 text-xs font-medium text-[var(--color-primary-fg)]"
                style={{ background: "var(--color-primary)" }}
              >
                {t("sync.action.resumeAll")}
              </button>
            </div>
          )}
          {/* A large local deletion the engine refused to mirror. The pair is
              held until the user answers - deleting here is the one thing
              sync cannot take back on its own. */}
          {pairs.filter((p) => p.pendingDeletion).map((p) => (
            <PendingDeletionBanner key={p.pairId} pair={p} onDecided={refresh} />
          ))}
          {isLoading ? (
            <div className="space-y-2">
              {[1, 2, 3].map((i) => (
                <div key={i} className="h-12 animate-pulse rounded-lg bg-[var(--color-bg-tertiary)]" />
              ))}
            </div>
          ) : loadFailed ? (
            <SyncUnreachable onRetry={retryLoad} testId="sync-overview-error" />
          ) : pairs.length === 0 ? (
            <EmptyState
              testId="sync-overview-empty"
              icon={FolderSync}
              title={t("sync.empty.noSyncFoldersYet")}
              body={t("sync.description.addAFolderToStartSyncingFilesBetweenYour")}
              primary={{ label: t("sync.action.addSyncFolder"), icon: Plus, onClick: () => setShowAdd(true) }}
            />
          ) : (
            <div className="overflow-auto">
              <table className="w-full text-start text-sm">
                <thead>
                  <tr className="border-b text-xs text-[var(--color-text-muted)]" style={{ borderColor: "var(--color-border)" }}>
                    <th className="py-2.5 text-start ps-4 pe-2 font-medium">{t("common.label.folder")}</th>
                    <th className="py-2.5 text-start px-2 font-medium w-28">{t("sync.column.mode")}</th>
                    <th className="py-2.5 text-start px-2 font-medium w-28">{t("common.column.status")}</th>
                    <th className="py-2.5 text-start px-2 font-medium w-28">{t("sync.column.lastSynced")}</th>
                    <th className="py-2.5 text-start px-2 w-24"></th>
                  </tr>
                </thead>
                <tbody>
                  {pairs.map((pair) => (
                    <SyncPairRow
                      key={pair.pairId}
                      pair={pair}
                      transfers={transfersByPair.get(pair.pairId) ?? EMPTY_TRANSFERS}
                      onRefresh={refresh}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab === "conflicts" && (() => {
        const errorPairs = pairs.filter((p) => p.status === "error" && p.errorMessage);
        // Sandboxed (Mac App Store) builds only: macOS dropped the grant for
        // this folder. Not a Retry - the fix is picking the folder again.
        const permissionPairs = pairs.filter((p) => p.status === "needs-permission");
        // Pairs that are working but in a degraded state, or silently leaving
        // files out. These aren't errors, so they never appeared anywhere -
        // a folder could sit on 10-minute polling, or skip a 200 GB disk
        // image, with nothing but a console line to say so.
        const noticePairs = pairs.filter((p) => p.notices?.length > 0);
        const hasIssues = wsConflictCount > 0 || errorPairs.length > 0 || permissionPairs.length > 0 || noticePairs.length > 0;

        // Never "No issues" when we could not ask: an unreachable engine is
        // the opposite of a healthy one.
        if (isLoading) return <SyncTabSkeleton />;
        if (loadFailed) return <SyncUnreachable onRetry={retryLoad} onOpenOverview={() => setTab("overview")} testId="sync-issues-error" />;

        return (
          <div className="space-y-3">
            {!hasIssues ? (
              <EmptyState
                testId="sync-issues-empty"
                icon={CheckCircle2}
                title={t("sync.empty.nothingNeedsYourAttention")}
                body={t("sync.empty.whenAFileConflictsOrAFolderCantSync")}
              />
            ) : (
              <>
                {/* Dropped sandbox grants: a reselect, never a retry. */}
                {permissionPairs.map((p) => (
                  <div key={p.pairId} className="flex items-start gap-3 rounded-xl border p-4" style={{ borderColor: "var(--color-border)" }}>
                    <AlertCircle size={16} className="mt-0.5 shrink-0 text-[var(--color-warning)]" />
                    <div className="min-w-0 flex-1">
                      <p dir={folderName(p) === p.remoteFolderName ? ownDir : undefined} title={folderName(p)} className="truncate text-sm font-medium">{folderName(p)}</p>
                      <p className="mt-0.5 text-xs text-[var(--color-warning)]">{t("sync.description.macosNeedsPermissionToThisFolderAgain")}</p>
                      <p dir="ltr" className="ltr-value mt-1 truncate font-mono text-[11px] text-[var(--color-text-muted)]">{p.localPath}</p>
                    </div>
                    <button
                      onClick={() => void reselectFolder(p.pairId, p.localPath)}
                      className="shrink-0 rounded-lg border px-3 py-1.5 text-xs font-medium hover:bg-[var(--color-bg-secondary)]"
                      style={{ borderColor: "var(--color-border)" }}
                    >
                      {t("sync.action.reselectFolder")}
                    </button>
                  </div>
                ))}

                {/* Pair errors */}
                {errorPairs.map((p) => (
                  <div
                    key={p.pairId}
                    className="flex items-start gap-3 rounded-xl border p-4"
                    style={{ borderColor: "var(--color-border)" }}
                  >
                    <AlertCircle size={16} className="mt-0.5 shrink-0 text-[var(--color-danger)]" />
                    <div className="min-w-0 flex-1">
                      <p dir={folderName(p) === p.remoteFolderName ? ownDir : undefined} title={folderName(p)} className="truncate text-sm font-medium">{folderName(p)}</p>
                      {/* Engine text, translated where the catalog knows it. */}
                      <p dir={externalDir(p.errorMessage)} className="mt-0.5 text-xs text-[var(--color-danger)]">{translateExternal(p.errorMessage ?? "")}</p>
                      <p dir="ltr" className="ltr-value mt-1 text-[11px] text-[var(--color-text-muted)] font-mono truncate">{p.localPath}</p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        // A parked engine answers no sync-now; it needs a restart.
                        onClick={() => {
                          const run = isEngineParkedMessage(p.errorMessage) ? window.electronAPI.restartSyncEngine() : window.electronAPI.syncNow(p.pairId);
                          // A failed restart or sync-now says so instead of vanishing.
                          void Promise.resolve(run)
                            .catch((e: { message?: string } | undefined) => { toast.error(ipcErrorText(e?.message, t("sync.error.couldNotRetry"))); });
                          void refresh().catch(() => {});
                        }}
                        className="shrink-0 rounded-lg border px-3 py-1.5 text-xs font-medium hover:bg-[var(--color-bg-secondary)]"
                        style={{ borderColor: "var(--color-border)" }}
                      >
                        {t(isEngineParkedMessage(p.errorMessage) ? "common.action.tryAgain" : "common.retry")}
                      </button>
                      <button
                        onClick={() => openReport({ errorMessage: p.errorMessage ?? "Sync folder in error" })}
                        className="shrink-0 rounded-lg border px-3 py-1.5 text-xs font-medium hover:bg-[var(--color-bg-secondary)]"
                        style={{ borderColor: "var(--color-border)" }}
                      >
                        <span className="inline-flex items-center gap-1.5"><Bug size={12} /> {t("sync.label.report")}</span>
                      </button>
                    </div>
                  </div>
                ))}

                {/* Non-fatal notices: the pair is still syncing, but not the
                    way the user would assume. Warning-toned, no Retry - there
                    is nothing to retry, the condition is informational. */}
                {noticePairs.map((p) =>
                  p.notices.map((n) => (
                    <div
                      key={`${p.pairId}:${n.kind}`}
                      className="flex items-start gap-3 rounded-xl border p-4"
                      style={{ borderColor: "var(--color-border)" }}
                    >
                      <AlertTriangle size={16} className="mt-0.5 shrink-0 text-[var(--color-warning)]" />
                      <div className="min-w-0 flex-1">
                        <p dir={folderName(p) === p.remoteFolderName ? ownDir : undefined} title={folderName(p)} className="truncate text-sm font-medium">{folderName(p)}</p>
                        {/* Engine text, translated where the catalog knows it. */}
                        <p dir={externalDir(n.message)} className="mt-0.5 text-xs text-[var(--color-text-muted)]">{translateExternal(n.message)}</p>
                        <p dir="ltr" className="ltr-value mt-1 text-[11px] text-[var(--color-text-muted)] font-mono truncate">{p.localPath}</p>
                        {n.kind === "conflict-copy" && !isUploadOnly(p.syncMode) && (
                          // Both versions are sitting side by side on disk;
                          // the only thing left is to look at them and delete
                          // the one you do not want. A pair that only uploads
                          // has its copy on the server, not in this folder.
                          <button
                            onClick={() => { void window.electronAPI.openSyncFolder?.(p.pairId); }}
                            className="mt-2 rounded-lg border px-2.5 py-1 text-xs font-medium hover:bg-[var(--color-bg-secondary)]"
                            style={{ borderColor: "var(--color-border)" }}
                          >
                            {t("sync.action.showBothVersions")}
                          </button>
                        )}
                        {n.kind === "sensitive-skipped" && (
                          // Files that can run code were skipped. Allowing
                          // them is asked again in a native dialog by main;
                          // a cancel there changes nothing.
                          <button
                            onClick={() => {
                              void window.electronAPI.setSyncAllowSensitive(p.pairId, true)
                                .then(() => refresh())
                                .catch((e: { message?: string } | undefined) => { toast.error(ipcErrorText(e?.message, t("sync.error.couldNotApplyThatTryAgain"))); });
                            }}
                            className="mt-2 rounded-lg border px-2.5 py-1 text-xs font-medium hover:bg-[var(--color-bg-secondary)]"
                            style={{ borderColor: "var(--color-border)" }}
                          >
                            {t("sync.action.allowTheseFiles")}
                          </button>
                        )}
                      </div>
                    </div>
                  )),
                )}

                {/* File conflicts */}
                {/* Paged: thousands of cards at once ate gigabytes of RAM. */}
                <ConflictList
                  pairIds={wsPairIds}
                  total={wsConflictCount}
                  uploadOnly={pairs.some((p) => isUploadOnly(p.syncMode) && (conflictCountByPair?.[p.pairId] ?? 0) > 0)}
                />
              </>
            )}
          </div>
        );
      })()}

      {tab === "activity" && (
        isLoading ? <SyncTabSkeleton />
        : loadFailed ? <SyncUnreachable onRetry={retryLoad} onOpenOverview={() => setTab("overview")} testId="sync-activity-error" />
        : <SyncActivityLog logs={status?.recentLogs ?? EMPTY_LOGS} pairs={allPairs} />
      )}

      {tab === "settings" && <SyncSettings />}

      {/* Add Sync Pair Modal */}
      {/* How Sync Works Modal */}
      {showHelp && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30">
          {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- stops clicks reaching the backdrop; not an interaction (Escape and Tab live in useDialog) */}
          <div {...helpDialog} className="w-full max-w-lg rounded-xl bg-[var(--color-bg)] shadow-xl outline-none" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between border-b px-6 py-4" style={{ borderColor: "var(--color-border)" }}>
              <h3 className="text-lg font-semibold">{t("sync.heading.howSyncWorks")}</h3>
              <button onClick={() => setShowHelp(false)} aria-label={t("common.close")} className="rounded p-1 hover:bg-[var(--color-bg-tertiary)]">
                <X size={16} />
              </button>
            </div>
            <div className="px-6 py-5 space-y-5 max-h-[70vh] overflow-y-auto">
              <p className="text-sm text-[var(--color-text-secondary)]">
                {t("sync.description.syncKeepsAFolderOnYourComputerConnectedTo")}
              </p>

              <div className="space-y-3">
                <h4 className="text-sm font-semibold">{t("sync.heading.syncModes")}</h4>

                <div className="flex items-start gap-3 rounded-lg bg-[var(--color-bg-secondary)] p-3">
                  <ArrowUpDown size={16} className="mt-0.5 shrink-0 text-[var(--color-primary-text)]" />
                  <div>
                    <p className="text-sm font-medium">{t("sync.label.fullSync")}</p>
                    <p className="text-xs text-[var(--color-text-muted)]">
                      {t("sync.description.twoWayMirrorChangesOnEitherSideIncludingDeletions")}
                    </p>
                  </div>
                </div>

                <div className="flex items-start gap-3 rounded-lg bg-[var(--color-bg-secondary)] p-3">
                  <ArrowUp size={16} className="mt-0.5 shrink-0 text-[var(--color-primary-text)]" />
                  <div>
                    <p className="text-sm font-medium">{t("sync.label.pushToCloud")}</p>
                    <p className="text-xs text-[var(--color-text-muted)]">
                      {t("sync.description.oneWayUploadLocalChangesAreSentToThe")}
                    </p>
                  </div>
                </div>

                <div className="flex items-start gap-3 rounded-lg bg-[var(--color-bg-secondary)] p-3">
                  <ShieldCheck size={16} className="mt-0.5 shrink-0 text-[var(--color-primary-text)]" />
                  <div>
                    <p className="text-sm font-medium">{t("sync.label.protectUpload")}</p>
                    <p className="text-xs text-[var(--color-text-muted)]">
                      {t("sync.description.safeUploadModeFilesAreUploadedToTheCloud")}
                    </p>
                    <p className="mt-1 text-xs text-[var(--color-text-muted)]">
                      {t("sync.description.filesYouDeleteOrChangeInDosyaStayOnThisComputer")}
                    </p>
                  </div>
                </div>

                <div className="flex items-start gap-3 rounded-lg bg-[var(--color-bg-secondary)] p-3">
                  <ArrowDown size={16} className="mt-0.5 shrink-0 text-[var(--color-primary-text)]" />
                  <div>
                    <p className="text-sm font-medium">{t("sync.label.pullFromCloud")}</p>
                    <p className="text-xs text-[var(--color-text-muted)]">
                      {t("sync.description.oneWayDownloadCloudChangesAreDownloadedToThis")}
                    </p>
                  </div>
                </div>

                <div className="flex items-start gap-3 rounded-lg bg-[var(--color-bg-secondary)] p-3">
                  <HardDriveDownload size={16} className="mt-0.5 shrink-0 text-[var(--color-primary-text)]" />
                  <div>
                    <p className="text-sm font-medium">{t("sync.label.saveToDevice")}</p>
                    <p className="text-xs text-[var(--color-text-muted)]">
                      {t("sync.description.safeDownloadModeFilesAreDownloadedFromTheCloud")}
                    </p>
                  </div>
                </div>
              </div>

              <div className="space-y-2">
                <h4 className="text-sm font-semibold">{t("lan-transfer.label.howItWorks")}</h4>
                <ul className="space-y-1.5 text-xs text-[var(--color-text-secondary)]">
                  <NumberedStep text={t("sync.label.onePickARemoteFolderInYourWorkspaceAnd")} />
                  <NumberedStep text={t("sync.label.twoChooseASyncModeThatFitsYourUse")} />
                  <NumberedStep text={t("sync.description.threeTheSyncEngineWatchesForChangesAndTransfers")} />
                  <NumberedStep text={t("sync.description.fourYouCanPauseResumeOrRemoveASync")} />
                </ul>
              </div>

              <div className="space-y-2">
                <h4 className="text-sm font-semibold">{t("sync.heading.goodToKnow")}</h4>
                <ul className="space-y-1.5 text-xs text-[var(--color-text-secondary)]">
                  <li>{t("sync.description.syncRunsInTheBackgroundEvenWhenTheWindow")}</li>
                  <li>{t("sync.description.ifAConflictIsDetectedSameFileChangedIn")}</li>
                  <li>{t("sync.description.temporaryFilesSystemFilesDSStoreNodeModulesGit")}</li>
                  <li>{t("sync.label.removingASyncPairStopsSyncingButDoesNot")}</li>
                </ul>
              </div>
            </div>
            <div className="flex justify-end border-t px-6 py-4" style={{ borderColor: "var(--color-border)" }}>
              <button
                onClick={() => setShowHelp(false)}
                className="rounded-lg px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)]"
                style={{ background: "var(--color-primary)" }}
              >
                {t("sync.action.gotIt")}
              </button>
            </div>
          </div>
          <div className="fixed inset-0 -z-10" aria-hidden="true" onClick={() => setShowHelp(false)} />
        </div>
      )}

      {showAdd && (
        <AddSyncPairModal initialPath={requestedPath} onClose={() => setShowAdd(false)} onAdded={refresh} />
      )}
    </div>
  );
}

// ── SyncPairRow (table row) ─────────────────────────────────────────

const SyncPairRow = memo(function SyncPairRow({
  pair,
  transfers,
  onRefresh,
}: {
  pair: SyncPairRuntimeStatus;
  transfers: { fileName: string; direction: string; bytesTotal: number; bytesTransferred: number }[];
  onRefresh: () => void;
}) {
  const ownDir = useAutoDir();
  const t = useT();
  const dir = useDir();
  const folderName = usePairFolderLabel([pair]);
  const [showMenu, setShowMenu] = useState(false);
  /** The pair menu was opened from the keyboard: its first item takes focus. */
  const menuByKeyboard = useRef(false);
  // Under the button, aligned with its inline-end edge: the right edge in
  // left-to-right, the left edge (opening rightward) in right-to-left.
  const [menuPos, setMenuPos] = useState<{ top: number } & ({ right: number } | { left: number })>({ top: 0, right: 0 }); // rtl-ok: mirrored
  // "N files not synced" pill → the list of failed files with Retry / Clear.
  const [showErrors, setShowErrors] = useState(false);
  const [errorActionBusy, setErrorActionBusy] = useState(false);
  const failedCount = pair.fileErrorCount ?? pair.fileErrors?.length ?? 0;

  // Keyed by the engine's status value, never by displayed text.
  const statusConfig: Record<string, { icon: React.ReactNode; color: string; label: MessageKey; dot: string }> = {
    idle: { icon: <CheckCircle2 size={12} />, color: "var(--color-primary-text)", label: "common.status.synced", dot: "bg-[var(--brand-text)]" },
    syncing: { icon: <Loader2 size={12} className="animate-spin" />, color: "#3b82f6", label: "sync.label.syncing", dot: "bg-blue-500" },
    paused: { icon: <Pause size={12} />, color: "var(--color-text-muted)", label: "common.status.paused", dot: "bg-gray-400" },
    error: { icon: <AlertCircle size={12} />, color: "var(--color-danger)", label: "common.status.error", dot: "bg-red-500" },
    offline: { icon: <AlertCircle size={12} />, color: "#f59e0b", label: "common.status.offline", dot: "bg-yellow-500" },
    "rate-limited": { icon: <Clock size={12} />, color: "#f59e0b", label: "common.status.waiting", dot: "bg-yellow-500" },
    "needs-confirmation": { icon: <AlertTriangle size={12} />, color: "#f59e0b", label: "common.status.needsAttention", dot: "bg-yellow-500" },
    "needs-permission": { icon: <AlertCircle size={12} />, color: "var(--color-warning)", label: "common.status.needsPermission", dot: "bg-yellow-500" },
  };

  // Unknown/transient status falls back to a neutral state, NOT "Error" - a
  // status we don't recognize is not a failure and shouldn't be alarmed as one.
  const s = statusConfig[pair.status] ?? { icon: <Clock size={12} />, color: "var(--color-text-muted)", label: "sync.label.idle", dot: "bg-gray-400" };

  // Progress info for syncing state
  const isSyncing = transfers.length > 0 || pair.totalFilesInBatch > 0;
  let progressPct = 0;
  let progressLabel = "";
  let etaLabel = "";
  if (isSyncing) {
    const total = pair.totalFilesInBatch || transfers.length;
    const completed = pair.completedFilesInBatch || 0;

    // Byte-level progress for smooth bar (includes partial progress of active transfers)
    const completedBytes = pair.completedBytesInBatch || 0;
    const totalBytes = pair.totalBytesInBatch || 0;
    const activeBytes = transfers.reduce((a, t) => a + t.bytesTransferred, 0);
    const activeTotalBytes = transfers.reduce((a, t) => a + t.bytesTotal, 0);

    if (totalBytes > 0) {
      const effectiveBytes = completedBytes + activeBytes;
      progressPct = Math.min(100, Math.round((effectiveBytes / totalBytes) * 100));
    } else {
      // Fallback: file-count based
      const activeFraction = activeTotalBytes > 0 ? activeBytes / activeTotalBytes : 0;
      const effective = completed + activeFraction * transfers.length;
      progressPct = total > 0 ? Math.min(100, Math.round((effective / total) * 100)) : 0;
    }

    progressLabel = t("sync.label.completedTotalFiles", { completed, total });

    // ETA based on byte throughput
    if (pair.batchStartedAt && totalBytes > 0 && completedBytes > 0) {
      const elapsed = Date.now() - pair.batchStartedAt;
      const bytesPerMs = (completedBytes + activeBytes) / elapsed;
      const remainingBytes = totalBytes - completedBytes - activeBytes;
      if (bytesPerMs > 0 && remainingBytes > 0) {
        const remainingSec = Math.ceil(remainingBytes / bytesPerMs / 1000);
        if (remainingSec < 60) {
          etaLabel = t("sync.label.remainingsecSLeft", { remainingSec });
        } else if (remainingSec < 3600) {
          etaLabel = t("sync.label.minutesMLeft", { minutes: Math.ceil(remainingSec / 60) });
        } else {
          const h = Math.floor(remainingSec / 3600);
          const m = Math.ceil((remainingSec % 3600) / 60);
          etaLabel = t("sync.label.hHMMLeft", { h, m });
        }
      }
    }
  }

  return (
    <>
      <tr
        className="border-b hover:bg-[var(--color-bg-secondary)] transition-colors"
        style={{ borderColor: "var(--color-border)" }}
      >
        {/* Folder */}
        <td className="py-2.5 ps-4 pe-2">
          <div className="flex items-center gap-2.5">
            <img src={syncIconSrc()} alt="" width={20} height={20} className="shrink-0" />
            <div className="min-w-0">
              <p dir={folderName(pair) === pair.remoteFolderName ? ownDir : undefined} title={folderName(pair)} className="max-w-[260px] truncate text-sm font-medium">{folderName(pair)}</p>
              <p dir="ltr" className="ltr-value truncate text-[11px] text-[var(--color-text-muted)] font-mono max-w-[260px]">
                {pair.localPath}
              </p>
            </div>
          </div>
        </td>

        {/* Mode */}
        <td className="py-2.5 px-2">
          {(() => {
            const mode = SYNC_MODES.find(m => m.id === (pair.syncMode || "push-safe"));
            const tip = mode ? [t(mode.desc), mode.note ? t(mode.note) : ""].filter(Boolean).join(" ") : undefined;
            return (
              <span
                title={tip}
                className="rounded-full bg-[var(--color-bg-tertiary)] px-2 py-0.5 text-[10px] font-medium text-[var(--color-text-secondary)] whitespace-nowrap"
              >
                {t(mode?.label ?? "sync.label.protectUpload")}
              </span>
            );
          })()}
        </td>

        {/* Status */}
        <td className="py-2.5 px-2">
          {isSyncing ? (
            <div className="space-y-1 min-w-[120px]">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-xs font-medium" style={{ color: s.color }}>
                  {s.icon} {progressPct}%
                </span>
                <span className="text-[10px] text-[var(--color-text-muted)]">
                  {progressLabel}
                </span>
              </div>
              <div role="progressbar" aria-label={folderName(pair)} aria-valuemin={0} aria-valuemax={100} aria-valuenow={progressPct} aria-valuetext={progressLabel ? `${progressPct}% (${progressLabel})` : undefined} className="h-1.5 w-full rounded-full bg-[var(--color-border)]">
                <div
                  className="h-1.5 rounded-full transition-all duration-300"
                  style={{ width: `${Math.max(progressPct, 2)}%`, background: s.color }}
                />
              </div>
              {etaLabel && (
                <p className="text-[10px] text-[var(--color-text-muted)]">{etaLabel}</p>
              )}
            </div>
          ) : (
            <span className="flex items-center gap-1.5 text-xs font-medium" style={{ color: s.color }}>
              {s.icon} {t(s.label)}
            </span>
          )}
          {pair.errorMessage && (pair.status === "error" || pair.status === "offline" || pair.status === "needs-permission") && (
            // Offline is not a fault of this folder's, so it is warning-toned
            // rather than red - but it IS shown: the row used to say nothing
            // at all while the poller quietly backed off. A dropped sandbox
            // grant is warning-toned too: it isn't the folder's fault either.
            <p
              className="mt-0.5 max-w-[140px] truncate text-[10px]"
              style={{
                color:
                  pair.status === "offline" ? "#f59e0b" :
                  pair.status === "needs-permission" ? "var(--color-warning)" :
                  "var(--color-danger)",
              }}
              title={translateExternal(pair.errorMessage)}
              dir={externalDir(pair.errorMessage)}
            >
              {/* Engine text, translated where the catalog knows it. */}
              {translateExternal(pair.errorMessage)}
            </p>
          )}
          {/* Files the engine gave up on this cycle. "Synced" above is about
              the pair; this is about what the pair could not carry. Without it
              a folder with 200 permission-denied files read as fully synced. */}
          {failedCount > 0 && (
            <button
              onClick={() => setShowErrors((v) => !v)}
              className="mt-1 inline-flex items-center gap-1 rounded-full bg-[var(--color-danger)]/10 px-2 py-0.5 text-[10px] font-medium text-[var(--color-danger)] hover:bg-[var(--color-danger)]/20"
              title={showErrors ? t("sync.tooltip.hideTheList") : t("sync.tooltip.showWhichFiles")}
            >
              <AlertCircle size={10} />
              {t("sync.error.fileNotSynced", { failedCount })}
            </button>
          )}
        </td>

        {/* Last synced */}
        <td className="py-2.5 px-2 text-xs text-[var(--color-text-muted)] whitespace-nowrap">
          {pair.lastSyncedAt ? formatRelative(pair.lastSyncedAt) : "-"}
        </td>

        {/* Actions */}
        <td className="py-2.5 px-2">
          <div className="flex items-center justify-end gap-0.5">
            <button
              onClick={() => {
                void Promise.resolve(window.electronAPI.syncNow(pair.pairId))
                  .catch((e: { message?: string } | undefined) => { toast.error(ipcErrorText(e?.message, t("sync.error.couldNotRetry"))); });
                onRefresh();
              }}
              disabled={pair.status === "syncing" || isSyncing}
              className="rounded p-1.5 text-[var(--color-text-muted)] hover:bg-[var(--color-bg-tertiary)] disabled:opacity-30 disabled:pointer-events-none"
              title={isSyncing ? t("sync.tooltip.syncInProgress") : t("sync.tooltip.syncNow")}
            >
              <RefreshCw size={13} />
            </button>
            {pair.status === "paused" ? (
              <button
                onClick={() => { window.electronAPI.resumeSyncPair(pair.pairId); onRefresh(); }}
                className="rounded p-1.5 text-[var(--color-text-muted)] hover:bg-[var(--color-bg-tertiary)]"
                title={t("common.tooltip.resume")}
              >
                <Play size={13} />
              </button>
            ) : (
              <button
                onClick={() => { window.electronAPI.pauseSyncPair(pair.pairId); onRefresh(); }}
                className="rounded p-1.5 text-[var(--color-text-muted)] hover:bg-[var(--color-bg-tertiary)]"
                title={t("common.accessibility.pause")}
              >
                <Pause size={13} />
              </button>
            )}
            <div>
              <button
                ref={(el) => { if (el) (el as any)._menuAnchor = el; }}
                aria-label={t("support-chat.action.moreOptions")}
                aria-haspopup="menu"
                aria-expanded={showMenu}
                onClick={(e) => {
                  menuByKeyboard.current = e.detail === 0;
                  const rect = e.currentTarget.getBoundingClientRect();
                  setMenuPos(dir === "rtl"
                    ? { top: rect.bottom + 4, left: rect.left } // rtl-ok: mirrored
                    : { top: rect.bottom + 4, right: window.innerWidth - rect.right }); // rtl-ok: mirrored
                  setShowMenu(!showMenu);
                }}
                className="rounded p-1.5 text-[var(--color-text-muted)] hover:bg-[var(--color-bg-tertiary)]"
              >
                <MoreHorizontal size={13} />
              </button>
              {showMenu && (
                <>
                  <div className="fixed inset-0 z-40" aria-hidden="true" onClick={() => setShowMenu(false)} />
                  <Menu
                    onClose={() => setShowMenu(false)}
                    initialFocus={menuByKeyboard.current ? "first" : "menu"}
                    aria-label={folderName(pair)}
                    className="fixed z-50 w-40 rounded-lg border bg-[var(--color-bg)] py-1 shadow-lg"
                    style={{ borderColor: "var(--color-border)", ...menuPos }}
                  >
                    <button
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      onClick={() => { window.electronAPI.openSyncFolder(pair.pairId); setShowMenu(false); }}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-sm hover:bg-[var(--color-bg-secondary)] focus:outline-none focus-visible:bg-[var(--color-bg-secondary)]"
                    >
                      <FolderOpen size={13} /> {t("sync.action.openFolder")}
                    </button>
                    {pair.allowSensitive && (
                      // Only after the user allowed code-running files in a
                      // native dialog; turning it off needs no dialog.
                      <button
                        type="button"
                        role="menuitem"
                        tabIndex={-1}
                        onClick={async () => {
                          setShowMenu(false);
                          try {
                            await window.electronAPI.setSyncAllowSensitive(pair.pairId, false);
                          } catch (e) {
                            toast.error(ipcErrorText((e as { message?: string } | undefined)?.message, t("sync.error.couldNotApplyThatTryAgain")));
                          }
                          onRefresh();
                        }}
                        className="flex w-full items-start gap-2 px-3 py-1.5 text-start text-sm hover:bg-[var(--color-bg-secondary)] focus:outline-none focus-visible:bg-[var(--color-bg-secondary)]"
                      >
                        <ShieldOff size={13} className="mt-0.5 shrink-0" /> {t("sync.action.stopAllowingFilesThatCanRunCode")}
                      </button>
                    )}
                    <div role="separator" className="my-1 h-px bg-[var(--color-border)]" />
                    <button
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      onClick={async () => {
                        await window.electronAPI.removeSyncPair(pair.pairId);
                        onRefresh();
                        toast.success(t("sync.status.syncPairRemoved"));
                        setShowMenu(false);
                      }}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-sm text-[var(--color-danger)] hover:bg-[var(--color-bg-secondary)] focus:outline-none focus-visible:bg-[var(--color-bg-secondary)]"
                    >
                      <Trash2 size={13} /> {t("common.remove")}
                    </button>
                  </Menu>
                </>
              )}
            </div>
          </div>
        </td>
      </tr>
      {showErrors && failedCount > 0 && (
        <tr className="border-b" style={{ borderColor: "var(--color-border)" }}>
          <td colSpan={5} className="px-4 pb-3 pt-1">
            <div className="rounded-lg border p-3" style={{ borderColor: "var(--color-border)", background: "var(--color-bg-secondary)" }}>
              <div className="mb-2 flex items-center justify-between gap-2">
                <p className="text-xs font-medium">
                  {pair.fileErrors.length < failedCount
                    ? t("sync.error.fileCouldNotBeSyncedShowingTheFileErrorCountMost", { failedCount, fileErrorCount: pair.fileErrors.length })
                    : t("sync.error.fileCouldNotBeSynced", { failedCount })}
                </p>
                <div className="flex items-center gap-1.5">
                  <button
                    disabled={errorActionBusy}
                    onClick={async () => {
                      setErrorActionBusy(true);
                      try {
                        await window.electronAPI.retryFileErrors(pair.pairId);
                        toast.success(t("sync.status.retryingFilesRemainUntilSynced"));
                        onRefresh();
                      } catch (e: any) {
                        toast.error(ipcErrorText(e?.message, t("sync.error.couldNotRetry")));
                      } finally {
                        setErrorActionBusy(false);
                      }
                    }}
                    className="flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium hover:bg-[var(--color-bg-tertiary)] disabled:opacity-50"
                    style={{ borderColor: "var(--color-border)" }}
                    title={t("sync.tooltip.tryEveryListedFileAgainIncludingTheOnesMarked")}
                  >
                    <RefreshCw size={11} /> {t("common.retry")}
                  </button>
                  <button
                    disabled={errorActionBusy}
                    onClick={async () => {
                      setErrorActionBusy(true);
                      try {
                        await window.electronAPI.clearFileErrors(pair.pairId);
                        setShowErrors(false);
                        onRefresh();
                      } catch (e: any) {
                        toast.error(ipcErrorText(e?.message, t("sync.error.couldNotClear")));
                      } finally {
                        setErrorActionBusy(false);
                      }
                    }}
                    className="flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium hover:bg-[var(--color-bg-tertiary)] disabled:opacity-50"
                    style={{ borderColor: "var(--color-border)" }}
                    title={t("sync.tooltip.dismissTheListTheFilesAreTriedAgainOn")}
                  >
                    <X size={11} /> {t("common.action.clear")}
                  </button>
                </div>
              </div>
              <ul className="max-h-56 space-y-1 overflow-auto">
                {pair.fileErrors.map((f) => (
                  <li key={f.path} className="flex items-start gap-2 text-[11px]">
                    <span className="min-w-0 flex-1">
                      <span dir="ltr" className="ltr-value block truncate font-mono" title={f.path}>{f.path}</span>
                      {/* Engine text, translated where the catalog knows it. */}
                      <span dir={externalDir(f.message)} className="block truncate text-[var(--color-text-muted)]" title={translateExternal(f.message)}>{translateExternal(f.message)}</span>
                    </span>
                    <span className="shrink-0 text-[10px] text-[var(--color-text-muted)]" title={new Date(f.at).toLocaleString(intlLocale())}>
                      {f.permanent ? t("sync.label.wonTRetry") : t("sync.label.willRetry")}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </td>
        </tr>
      )}
    </>
  );
});

// ── PendingDeletionBanner ───────────────────────────────────────────

function PendingDeletionBanner({ pair, onDecided }: { pair: SyncPairRuntimeStatus; onDecided: () => void }) {
  const t = useT();
  const folderName = usePairFolderLabel([pair]);
  const [busy, setBusy] = useState<"delete" | "keep" | null>(null);
  const held = pair.pendingDeletion;
  if (!held) return null;
  const n = held.count;
  // "remote": the files were deleted in the cloud and the question is whether
  // to remove them from this computer too (audit S3b). "local": they vanished
  // from this computer and the question is about the cloud copies.
  const fromCloud = held.direction === "remote";

  const decide = async (kind: "delete" | "keep") => {
    setBusy(kind);
    try {
      if (kind === "delete") {
        // The main process asks once more in a native dialog (this button is
        // no proof to it that a person pressed it). false = cancelled there,
        // or nothing was held any more: nothing was deleted, so no toast.
        const deleted = await window.electronAPI.confirmPendingDeletion(pair.pairId);
        if (deleted) toast.success(fromCloud ? t("sync.label.deletedFileFromThisComputer", { count: n }) : t("sync.label.deletedFileFromTheCloud", { count: n }));
      } else {
        await window.electronAPI.dismissPendingDeletion(pair.pairId);
        toast.success(fromCloud ? t("sync.label.yourCopiesKept") : t("sync.label.cloudCopiesKept"));
      }
      onDecided();
    } catch (e: any) {
      toast.error(ipcErrorText(e?.message, t("sync.error.couldNotApplyThatTryAgain")));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="mb-3 rounded-xl border p-4" style={{ borderColor: "#f59e0b", background: "var(--color-bg-secondary)" }}>
      <div className="flex items-start gap-3">
        <AlertTriangle size={16} className="mt-0.5 shrink-0" style={{ color: "#f59e0b" }} />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">
            {fromCloud
              ? t("sync.description.dosyaPausedThisFolderFileWasDeletedInTheCloud", { count: n })
              : t("sync.description.dosyaPausedThisFolderFileDisappearedLocallyDeleteIt", { count: n })}
          </p>
          <p className="mt-0.5 text-[11px] text-[var(--color-text-muted)] font-mono truncate">
            <Bdi>{folderName(pair)}</Bdi> - <Bdi dir="ltr">{pair.localPath}</Bdi>
          </p>
          {held.sample.length > 0 && (
            <p className="mt-1 text-[11px] text-[var(--color-text-muted)] truncate" title={held.sample.join("\n")}>
              {n > held.sample.length
                ? t("sync.description.sampleAndCountMore", { sample: held.sample.join(", "), count: n - held.sample.length })
                : held.sample.join(", ")}
            </p>
          )}
          <p className="mt-1.5 text-[11px] text-[var(--color-text-muted)]">
            {fromCloud ? t("sync.description.thisUsuallyMeansSomeoneDeletedAFolderOnAnother") : t("sync.description.thisUsuallyMeansADriveWasUnpluggedOrA")}
          </p>
        </div>
      </div>
      <div className="mt-3 flex items-center justify-end gap-2">
        <button
          disabled={busy !== null}
          onClick={() => decide("keep")}
          className="rounded-lg px-3 py-1.5 text-xs font-medium text-[var(--color-primary-fg)] disabled:opacity-50"
          style={{ background: "var(--color-primary)" }}
        >
          {busy === "keep" ? t("sync.status.keeping") : fromCloud ? t("sync.action.keepMyCopies") : t("sync.action.keepTheCloudCopies")}
        </button>
        <button
          disabled={busy !== null}
          onClick={() => decide("delete")}
          className="rounded-lg border px-3 py-1.5 text-xs font-medium text-[var(--color-danger)] hover:bg-[var(--color-bg-tertiary)] disabled:opacity-50"
          style={{ borderColor: "var(--color-border)" }}
        >
          {busy === "delete" ? t("sync.status.deleting") : fromCloud ? t("sync.action.deleteFromThisComputerToo") : t("sync.action.deleteFromTheCloudToo")}
        </button>
      </div>
    </div>
  );
}

// ── SyncSettings ────────────────────────────────────────────────────

// ── SyncActivityLog ────────────────────────────────────────────────

const SyncActivityLog = memo(function SyncActivityLog({ logs, pairs }: { logs: SyncLogEntry[]; pairs: SyncPairRuntimeStatus[] }) {
  const ownDir = useAutoDir();
  const t = useT();
  const scrollRef = useRef<HTMLDivElement>(null);

  // Auto-scroll to bottom when new logs arrive
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [logs.length]);

  // Live "what's happening right now" header. Ticks every second while a pair
  // is syncing so the elapsed clock advances even during a silent phase - the
  // difference between "working on something big" and "wedged" is now visible.
  const syncingPairs = pairs.filter((p) => p.status === "syncing");

  const folderName = usePairFolderLabel(pairs);
  const pairNameMap = new Map(pairs.map(p => [p.pairId, folderName(p)]));
  // A stored folder name takes its own direction; the translated "Root" label follows the page; an id is ltr.
  const pairDirMap = new Map(pairs.map(p => [p.pairId, folderName(p) === p.remoteFolderName ? ownDir : undefined]));

  const liveHeader = syncingPairs.length > 0 && (
    <div className="mb-3 space-y-2">
      {syncingPairs.map((p) => (
        <div
          key={p.pairId}
          className="flex items-center gap-2 rounded-xl border px-4 py-3"
          style={{ borderColor: "var(--color-primary)", background: "var(--color-primary-bg, var(--color-bg-secondary))" }}
        >
          <Loader2 size={15} className="shrink-0 animate-spin text-[var(--color-primary-text)]" />
          <div className="min-w-0 flex-1">
            <p dir={folderName(p) === p.remoteFolderName ? ownDir : undefined} className="truncate text-sm font-medium">{folderName(p)}</p>
            <p dir={externalDir(p.statusText)} className="truncate text-xs text-[var(--color-text-secondary)]">
              {/* statusText is engine text, translated where the catalog knows it. */}
              {(p.statusText && translateExternal(p.statusText)) || t("common.status.syncing")}
            </p>
          </div>
          {p.syncStartedAt > 0 && (
            <span className="shrink-0 flex items-center gap-1 text-xs text-[var(--color-text-muted)] tabular-nums">
              <Clock size={11} />
              <Elapsed since={p.syncStartedAt} />
            </span>
          )}
        </div>
      ))}
    </div>
  );

  if (logs.length === 0) {
    return (
      <div>
        {liveHeader}
        <EmptyState
          testId="sync-activity-empty"
          icon={History}
          cards="rows"
          title={t("sync.empty.noSyncActivityYet")}
          body={t("sync.description.activityWillAppearHereWhenSyncingStarts")}
        />
      </div>
    );
  }

  return (
    <div>
      {liveHeader}
      <div
        ref={scrollRef}
        className="max-h-[500px] overflow-y-auto rounded-xl border font-mono text-xs"
        style={{ borderColor: "var(--color-border)" }}
      >
      {logs.map((log, i) => {
        const time = new Date(log.timestamp);
        const timeStr = time.toLocaleTimeString(intlLocale(), { hour: "2-digit", minute: "2-digit", second: "2-digit" });
        const pairName = pairNameMap.get(log.pairId) || log.pairId.slice(0, 8);

        return (
          <div
            key={i}
            className="flex gap-3 border-b px-3 py-1.5 hover:bg-[var(--color-bg-secondary)]"
            style={{ borderColor: "var(--color-border)" }}
          >
            <span className="shrink-0 text-[var(--color-text-muted)]">{timeStr}</span>
            <span dir={pairNameMap.get(log.pairId) ? pairDirMap.get(log.pairId) : "ltr"} className="shrink-0 text-[var(--color-primary-text)] max-w-[100px] truncate">{pairName}</span>
            {/* Engine text, translated where the catalog knows it. */}
            <span dir={externalDir(log.message)} className="text-[var(--color-text-secondary)]">{translateExternal(log.message)}</span>
          </div>
        );
      })}
      </div>
    </div>
  );
});

// ── SyncSettings ────────────────────────────────────────────────────

export function PrefToggle({ label, description, checked, onChange }: { label: string; description: string; checked: boolean; onChange: (v: boolean) => void }) {
  const id = useId();
  return (
    <div className="flex items-start justify-between gap-4">
      <div>
        <p id={`${id}-label`} className="text-sm font-medium">{label}</p>
        <p id={`${id}-desc`} className="text-xs text-[var(--color-text-muted)]">{description}</p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-desc`}
        onClick={() => onChange(!checked)}
        className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${checked ? "bg-[var(--color-primary)]" : "bg-[var(--color-input-border)]"}`}
      >
        {/* rtl-ok: mirrored, the rtl: twin slides the knob the other way */}
        <div className={`absolute top-0.5 h-5 w-5 rounded-full bg-[var(--color-bg)] shadow transition-transform ${checked ? "translate-x-5 rtl:-translate-x-5" : "translate-x-0.5 rtl:-translate-x-0.5"}`} />
      </button>
    </div>
  );
}

const SNOOZE_OPTIONS: { ms: number; label: MessageKey }[] = [
  { ms: 30 * 60 * 1000, label: "sync.label.thirtyMin" },
  { ms: 60 * 60 * 1000, label: "common.label.oneHour" },
  { ms: 4 * 60 * 60 * 1000, label: "sync.label.fourHours" },
  { ms: 8 * 60 * 60 * 1000, label: "sync.label.eightHours" },
];

function SyncSettings() {
  const fid = useId();
  const t = useT();
  const { user } = useAuth();
  const [pollInterval, setPollInterval] = useState(30);
  const [maxTransfers, setMaxTransfers] = useState(3);
  const [uploadKbps, setUploadKbps] = useState(0);   // KB/s, 0 = unlimited
  const [downloadKbps, setDownloadKbps] = useState(0);
  const [pauseOnBattery, setPauseOnBattery] = useState(false);
  const [launchAtLogin, setLaunchAtLogin] = useState(false);
  const [launchSupported, setLaunchSupported] = useState(true);

  useEffect(() => {
    window.electronAPI.getSyncConfig().then((c: any) => {
      setPollInterval(Math.round((c.globalPollIntervalMs ?? 30000) / 1000));
      setMaxTransfers(c.maxConcurrentTransfers ?? 3);
      setUploadKbps(Math.round((c.maxUploadBytesPerSec ?? 0) / 1024));
      setDownloadKbps(Math.round((c.maxDownloadBytesPerSec ?? 0) / 1024));
      setPauseOnBattery(!!c.pauseOnBattery);
    }).catch(() => {
      // Leave the form on its current values rather than letting a rejected
      // read surface as an unhandled rejection (or silently write defaults on
      // the next save).
    });
    window.electronAPI.getLaunchAtLogin?.().then(setLaunchAtLogin).catch(() => {});
    window.electronAPI.getLaunchAtLoginSupported?.().then(setLaunchSupported).catch(() => {});
  }, []);

  const save = async () => {
    await window.electronAPI.saveSyncConfig({
      globalPollIntervalMs: pollInterval * 1000,
      maxConcurrentTransfers: maxTransfers,
      maxUploadBytesPerSec: Math.max(0, Math.round(uploadKbps)) * 1024,
      maxDownloadBytesPerSec: Math.max(0, Math.round(downloadKbps)) * 1024,
      pauseOnBattery,
    });
    toast.success(t("sync.label.syncSettingsSaved"));
  };

  const toggleLaunch = async (v: boolean) => {
    const applied = await window.electronAPI.setLaunchAtLogin?.(v).catch(() => v);
    setLaunchAtLogin(applied ?? v);
  };

  const snooze = async (ms: number, label: string) => {
    await window.electronAPI.pauseAllSyncFor?.(ms);
    toast.success(t("sync.label.syncPausedForLabelWillResumeAutomatically", { label }));
  };

  const numCls = "w-full rounded-lg border px-3 py-2 text-sm outline-none focus:border-[var(--color-primary)]";
  const border = { borderColor: "var(--color-border)" };

  return (
    <div className="max-w-md space-y-6">
      {/* Transfer settings */}
      <div className="space-y-4">
        <div>
          <label htmlFor={`${fid}-poll`} className="mb-1 block text-sm font-medium">{t("sync.label.pollIntervalSeconds")}</label>
          <input id={`${fid}-poll`} type="number" value={pollInterval} onChange={(e) => setPollInterval(Number(e.target.value))} min={10} max={300} className={numCls} style={border} />
          <p className="mt-1 text-xs text-[var(--color-text-muted)]">{t("sync.label.howOftenToCheckForRemoteChanges")}</p>
        </div>
        <div>
          <label htmlFor={`${fid}-transfers`} className="mb-1 block text-sm font-medium">{t("sync.label.maxConcurrentTransfers")}</label>
          <input id={`${fid}-transfers`} type="number" value={maxTransfers} onChange={(e) => setMaxTransfers(Number(e.target.value))} min={1} max={10} className={numCls} style={border} />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label htmlFor={`${fid}-upload`} className="mb-1 block text-sm font-medium">{t("sync.label.uploadLimitKBS")}</label>
            <input id={`${fid}-upload`} type="number" value={uploadKbps} onChange={(e) => setUploadKbps(Number(e.target.value))} min={0} className={numCls} style={border} />
          </div>
          <div>
            <label htmlFor={`${fid}-download`} className="mb-1 block text-sm font-medium">{t("sync.label.downloadLimitKBS")}</label>
            <input id={`${fid}-download`} type="number" value={downloadKbps} onChange={(e) => setDownloadKbps(Number(e.target.value))} min={0} className={numCls} style={border} />
          </div>
        </div>
        <p className="text-xs text-[var(--color-text-muted)]">{t("sync.description.zeroUnlimitedLimitsApplyAcrossAllTransfers")}</p>
        <PrefToggle label={t("sync.label.pauseOnBattery")} description={t("sync.label.stopSyncingWhileRunningOnBatteryPower")} checked={pauseOnBattery} onChange={setPauseOnBattery} />
        <button onClick={save} className="rounded-lg px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)]" style={{ background: "var(--color-primary)" }}>
          {t("sync.action.saveSettings")}
        </button>
      </div>

      {/* Desktop app */}
      <div className="space-y-3 border-t pt-5" style={border}>
        <h3 className="text-sm font-semibold">{t("sync.heading.desktopApp")}</h3>
        {launchSupported && <PrefToggle label={t("sync.label.launchAtLogin")} description={t("sync.label.startDosyaAutomaticallyWhenYouSignIn")} checked={launchAtLogin} onChange={toggleLaunch} />}
        <FinderLocationToggle userId={user?.id ?? null} />
        <DriveToggle />
        <UsageDataToggle />
      </div>

      {/* Snooze */}
      <div className="space-y-2 border-t pt-5" style={border}>
        <h3 className="text-sm font-semibold">{t("sync.heading.snoozeSync")}</h3>
        <p className="text-xs text-[var(--color-text-muted)]">{t("sync.description.pauseEverythingAndAutoResumeLater")}</p>
        <div className="flex flex-wrap gap-2">
          {SNOOZE_OPTIONS.map((o) => (
            <button key={o.label} onClick={() => snooze(o.ms, t(o.label))} className="rounded-lg border px-3 py-1.5 text-xs font-medium hover:bg-[var(--color-bg-secondary)]" style={border}>
              {t(o.label)}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

// ── AddSyncPairModal (3-step wizard) ────────────────────────────────

const DEFAULT_EXCLUDED = [
  "node_modules", ".git", ".env", ".env.local", ".env.production",
  ".DS_Store", "Thumbs.db", "__pycache__", ".venv", ".svn", ".hg",
  "*.tmp", "*.swp", "*.swo", "*.log", ".Trash", "$RECYCLE.BIN",
  "desktop.ini", "*.crdownload", "*.part",
  // Linux system directories - listed here (not buried in the engine) so
  // skipping them is a decision the user can see and reverse. The leading
  // slash anchors to the absolute path: only the real /bin matches, never a
  // project's own bin/ folder. Virtual filesystems (/proc, /sys, /dev, /run)
  // are always skipped by the engine and deliberately NOT listed as choices.
  "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/boot",
  "/tmp", "/snap", "/mnt", "/media", "/srv", "/lost+found",
];

function AddSyncPairModal({ initialPath, onClose, onAdded }: { initialPath: string; onClose: () => void; onAdded: () => void }) {
  const fid = useId();
  const t = useT();
  const dialog = useDialog(onClose);
  const { active } = useWorkspace();
  const workspaceId = active?.id ?? "";
  const [step, setStep] = useState(1);
  const distribution = useDistribution();

  // Step 1: folders
  const [remoteFolderId, setRemoteFolderId] = useState<string | null>(null);
  const [remoteFolderName, setRemoteFolderName] = useState(DEFAULT_ROOT_FOLDER_NAME);
  const [localPath, setLocalPath] = useState("");
  // The store build may only read a folder that was picked in its own dialog.
  useEffect(() => {
    if (distribution && distribution !== "mas" && initialPath) setLocalPath((now) => now || initialPath);
  }, [distribution, initialPath]);
  const [localBookmark, setLocalBookmark] = useState<string | undefined>(undefined);
  const [stdPaths, setStdPaths] = useState<{ desktop: string | null; documents: string | null; pictures: string | null; downloads: string | null; home: string | null } | null>(null);

  useEffect(() => {
    window.electronAPI.getStandardPaths?.().then(setStdPaths).catch(() => {});
  }, []);

  // Step 2: sync mode
  const [syncMode, setSyncMode] = useState("push-safe");
  // Defaults to keeping both copies: when the same file changed in two places,
  // picking a winner throws one person's edit away silently.
  const [strategy, setStrategy] = useState<"last-write-wins" | "keep-both">("keep-both");

  // Step 3: advanced
  const [excludedPatterns, setExcludedPatterns] = useState<string[]>([...DEFAULT_EXCLUDED]);
  const [newPattern, setNewPattern] = useState("");

  // Huge-folder preflight: a cheap file count so "500K files" is a warning the
  // user reads BEFORE syncing, not an OOM they discover 3 hours in.
  const [estimate, setEstimate] = useState<{ files: number; folders: number; truncated: boolean } | null>(null);
  const [confirmedBig, setConfirmedBig] = useState(false);
  useEffect(() => {
    setEstimate(null);
    setConfirmedBig(false);
    if (!localPath) return;
    let cancelled = false;
    window.electronAPI.estimateLocalFolder?.(localPath)
      .then((e) => { if (!cancelled) setEstimate(e); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [localPath]);
  const bigFolder = !!estimate && (estimate.truncated || estimate.files >= 50_000);

  const [loading, setLoading] = useState(false);

  // Fetch workspace default region
  const { data: wsData } = useQuery({
    queryKey: ["workspace-detail-sync", workspaceId],
    queryFn: () => api.get<{ ok: boolean; workspace?: { default_region: string } }>(`/api/workspaces/${workspaceId}`),
    enabled: !!workspaceId,
  });
  const region = wsData?.workspace?.default_region || "auto";

  const { data: foldersData, isLoading: foldersLoading, isError: foldersFailed, error: foldersError, refetch: refetchFolders, isFetching: foldersFetching } = useQuery({
    queryKey: ["sync-folder-tree", workspaceId],
    queryFn: () => window.electronAPI.getSyncFolderTree(workspaceId),
    enabled: !!workspaceId,
  });
  const folders = foldersData ?? [];

  // Precompute parent_id → children ONCE (O(n)) so each tree node is O(1) to
  // render, instead of re-filtering the whole list at every node (O(n²)).
  // Falsy parent_id (null / "" / undefined) is treated as a root, matching the
  // `!f.parent_id` root check used below.
  const folderChildren = useMemo(() => {
    const map = new Map<string | null, any[]>();
    for (const f of (foldersData ?? []) as any[]) {
      const key: string | null = f.parent_id ? f.parent_id : null;
      const arr = map.get(key);
      if (arr) arr.push(f);
      else map.set(key, [f]);
    }
    return map;
  }, [foldersData]);

  const applyPicked = (picked: { path: string; bookmark?: string } | null) => {
    if (!picked) return;
    setLocalPath(picked.path);
    setLocalBookmark(picked.bookmark);
  };
  const pickFolder = async () =>
    applyPicked(await chooseSyncFolder({ distribution, pick: (o) => window.electronAPI.pickLocalFolder(o) }));
  const pickPreset = async (preset: string) =>
    applyPicked(await chooseSyncFolder({ distribution, preset, pick: (o) => window.electronAPI.pickLocalFolder(o) }));

  const addPattern = () => {
    const p = newPattern.trim();
    if (p && !excludedPatterns.includes(p)) {
      setExcludedPatterns([...excludedPatterns, p]);
    }
    setNewPattern("");
  };

  const removePattern = (pattern: string) => {
    setExcludedPatterns(excludedPatterns.filter((p) => p !== pattern));
  };

  const canProceedStep1 = !!localPath;
  const canProceedStep2 = true; // always valid, has a default
  const canSubmit = !!workspaceId && !!localPath && (!bigFolder || confirmedBig);

  const submit = async () => {
    if (!canSubmit) return;
    setLoading(true);
    try {
      await window.electronAPI.addSyncPair({
        workspaceId,
        workspaceName: active?.name ?? DEFAULT_WORKSPACE_NAME,
        remoteFolderId,
        remoteFolderName,
        localPath,
        bookmark: localBookmark,
        selectiveFolders: [],
        region,
        pollIntervalMs: 30000,
        syncMode,
        conflictStrategy: strategy,
        enabled: true,
        excludedPatterns,
      });
      onAdded();
      onClose();
      toast.success(t("sync.label.syncFolderAdded"));
    } catch (err: any) {
      toast.error(err.message != null ? ipcErrorText(err.message, "") : t("sync.error.failedToAddSyncPair"));
    } finally {
      setLoading(false);
    }
  };

  const steps = [
    { num: 1, label: t("common.label.folders") },
    { num: 2, label: t("sync.label.syncMode") },
    { num: 3, label: t("sync.label.advanced") },
  ];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4">
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- stops clicks reaching the backdrop; not an interaction (Escape and Tab live in useDialog) */}
      <div {...dialog} className="flex max-h-[calc(100dvh-2rem)] w-full max-w-lg flex-col overflow-hidden rounded-xl bg-[var(--color-bg)] shadow-xl outline-none" onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b px-6 py-4" style={{ borderColor: "var(--color-border)" }}>
          <h3 className="text-lg font-semibold">{t("sync.heading.addSyncFolder")}</h3>
          <button onClick={onClose} aria-label={t("common.close")} className="rounded p-1 hover:bg-[var(--color-bg-tertiary)]">
            <X size={16} />
          </button>
        </div>

        {/* Step indicator */}
        <div className="flex shrink-0 items-center gap-0 border-b px-6 py-3" style={{ borderColor: "var(--color-border)" }}>
          {steps.map((s, i) => (
            <div key={s.num} className="flex items-center">
              {i > 0 && (
                <div
                  className="mx-2 h-px w-8"
                  style={{ background: step >= s.num ? "var(--color-primary)" : "var(--color-border)" }}
                />
              )}
              <button
                onClick={() => {
                  if (s.num < step) setStep(s.num);
                  if (s.num === 2 && canProceedStep1) setStep(2);
                  if (s.num === 3 && canProceedStep1 && canProceedStep2) setStep(3);
                }}
                className="flex items-center gap-2"
              >
                <span
                  className={`flex h-6 w-6 items-center justify-center rounded-full text-xs font-semibold transition-colors ${
                    step === s.num
                      ? "bg-[var(--color-primary)] text-[var(--color-primary-fg)]"
                      : step > s.num
                        ? "bg-[var(--color-primary)]/20 text-[var(--color-primary-text)]"
                        : "bg-[var(--color-bg-tertiary)] text-[var(--color-text-muted)]"
                  }`}
                >
                  {step > s.num ? (
                    <CheckCircle2 size={14} />
                  ) : (
                    s.num
                  )}
                </span>
                <span className={`text-xs font-medium ${step === s.num ? "text-[var(--color-text)]" : "text-[var(--color-text-muted)]"}`}>
                  {s.label}
                </span>
              </button>
            </div>
          ))}
        </div>

        {/* Step content */}
        <div className="min-h-0 overflow-y-auto px-6 py-5">
          {/* ── Step 1: Folders ── */}
          {step === 1 && (
            <div className="space-y-5">
              <div>
                <label className="mb-1.5 block text-sm font-medium">{t("sync.label.cloudFolder")}</label>
                <p className="mb-2 text-xs text-[var(--color-text-muted)]">
                  {t("sync.description.chooseWhichFolderInYourWorkspaceToSyncOr")}
                </p>
                <div
                  className="max-h-40 overflow-y-auto rounded-lg border p-1"
                  style={{ borderColor: "var(--color-border)" }}
                >
                  <button
                    type="button"
                    onClick={() => { setRemoteFolderId(null); setRemoteFolderName(DEFAULT_ROOT_FOLDER_NAME); }}
                    className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-sm transition-colors ${
                      remoteFolderId === null
                        ? "bg-[var(--color-primary)]/10 font-medium text-[var(--color-primary-text)]"
                        : "hover:bg-[var(--color-bg-secondary)]"
                    }`}
                  >
                    <svg aria-hidden="true" viewBox="0 0 14 14" fill="none" width="14" height="14"><path d="M2 7.5V12a1 1 0 001 1h3V10h2v3h3a1 1 0 001-1V7.5M1 7l6-5 6 5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" /></svg>
                    {t("sync.action.rootEntireWorkspace")}
                  </button>
                  {(folderChildren.get(null) ?? []).map((f: any) => (
                    <SyncFolderTreeItem
                      key={f.id}
                      folder={f}
                      childrenMap={folderChildren}
                      selectedId={remoteFolderId}
                      onSelect={(id, name) => { setRemoteFolderId(id); setRemoteFolderName(name); }}
                      depth={0}
                    />
                  ))}
                  {foldersLoading ? (
                    <div className="flex justify-center py-3" aria-busy="true"><Loader2 size={14} className="animate-spin text-[var(--color-text-muted)]" /></div>
                  ) : foldersFailed ? (
                    // "A new one will be created" would be a lie: the folders may exist.
                    <ErrorState compact inline icon={Folder} testId="sync-folder-tree-error" error={foldersError} onRetry={() => { void refetchFolders(); }} retrying={foldersFetching} />
                  ) : folders.length === 0 && (
                    <p className="py-3 text-center text-xs text-[var(--color-text-muted)]">{t("sync.description.noFoldersYetANewOneWillBeCreated")}</p>
                  )}
                </div>
              </div>

              <div>
                <label className="mb-1.5 block text-sm font-medium">{t("sync.label.localFolder")}</label>
                <p className="mb-2 text-xs text-[var(--color-text-muted)]">
                  {t("sync.description.chooseAFolderOnYourComputerItsContentsWill")}
                </p>
                <div className="flex gap-2">
                  <div
                    className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border px-3 py-2 text-sm"
                    style={{ borderColor: localPath ? "var(--color-primary)" : "var(--color-border)", background: "var(--color-bg-secondary)" }}
                  >
                    {localPath ? (
                      <>
                        <FolderOpen size={14} className="shrink-0 text-[var(--color-primary-text)]" />
                        <span dir="ltr" className="ltr-value min-w-0 truncate font-mono text-xs" title={localPath}>{localPath}</span>
                      </>
                    ) : (
                      <span className="text-[var(--color-text-muted)]">{t("sync.label.noFolderSelected")}</span>
                    )}
                  </div>
                  <button
                    onClick={pickFolder}
                    className="shrink-0 rounded-lg border px-4 py-2 text-sm font-medium hover:bg-[var(--color-bg-secondary)]"
                    style={{ borderColor: "var(--color-border)" }}
                  >
                    {t("sync.action.browse")}
                  </button>
                </div>

                {/* Known-folder quick backup presets. On the Mac App Store build each one
                    opens the picker at that folder (sync-folder-choice.ts): a path alone
                    grants nothing in the sandbox. */}
                {stdPaths && (
                  <div className="mt-2">
                    <p className="mb-1.5 text-xs text-[var(--color-text-muted)]">{t("sync.label.quickBackup")}</p>
                    <div className="flex flex-wrap gap-2">
                      {([
                        ["sync.label.desktopFolder", stdPaths.desktop],
                        ["common.label.documents", stdPaths.documents],
                        ["sync.label.pictures", stdPaths.pictures],
                        ["sync.label.downloads", stdPaths.downloads],
                      ] as const)
                        .filter(([, p]) => !!p)
                        .map(([label, p]) => (
                          <button
                            key={label}
                            type="button"
                            onClick={() => void pickPreset(p!)}
                            className="rounded-lg border px-3 py-1.5 text-xs font-medium hover:bg-[var(--color-bg-secondary)]"
                            style={{ borderColor: localPath === p ? "var(--color-primary)" : "var(--color-border)", color: localPath === p ? "var(--color-primary)" : undefined }}
                          >
                            {t(label)}
                          </button>
                        ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ── Step 2: Sync mode ── */}
          {step === 2 && (
            <div className="space-y-4">
              <div>
                <p className="mb-3 text-xs text-[var(--color-text-muted)]">
                  {t("sync.description.chooseHowFilesShouldBeSyncedBetweenYourComputer")}
                </p>
              </div>
              <div className="space-y-2">
                {SYNC_MODES.map((m) => (
                  <label
                    key={m.id}
                    className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors ${
                      syncMode === m.id
                        ? "border-[var(--color-primary)] bg-[var(--color-primary)]/5"
                        : "hover:bg-[var(--color-bg-secondary)]"
                    }`}
                    style={{
                      borderColor: syncMode === m.id ? "var(--color-primary)" : "var(--color-border)",
                    }}
                  >
                    <input
                      type="radio"
                      name="syncMode"
                      value={m.id}
                      checked={syncMode === m.id}
                      onChange={() => setSyncMode(m.id)}
                      className="mt-0.5 accent-[var(--color-primary)]"
                    />
                    <div>
                      <p className={`text-sm font-medium ${syncMode === m.id ? "text-[var(--color-primary-text)]" : ""}`}>{t(m.label)}</p>
                      <p className="text-xs text-[var(--color-text-muted)]">{t(m.desc)}</p>
                      {m.note && <p className="mt-1 text-xs text-[var(--color-text-muted)]">{t(m.note)}</p>}
                    </div>
                  </label>
                ))}
              </div>

              {syncMode === "two-way" && (
                <div>
                  <label className="mb-1.5 block text-sm font-medium">{t("sync.label.conflictResolution")}</label>
                  <div className="flex gap-2">
                    <button
                      onClick={() => setStrategy("last-write-wins")}
                      className={`flex-1 rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                        strategy === "last-write-wins"
                          ? "border-[var(--color-primary)] bg-[var(--color-primary)]/5 text-[var(--color-primary-text)]"
                          : "hover:bg-[var(--color-bg-secondary)]"
                      }`}
                      style={{ borderColor: strategy === "last-write-wins" ? "var(--color-primary)" : "var(--color-border)" }}
                    >
                      {t("sync.action.lastWriteWins")}
                    </button>
                    <button
                      onClick={() => setStrategy("keep-both")}
                      className={`flex-1 rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                        strategy === "keep-both"
                          ? "border-[var(--color-primary)] bg-[var(--color-primary)]/5 text-[var(--color-primary-text)]"
                          : "hover:bg-[var(--color-bg-secondary)]"
                      }`}
                      style={{ borderColor: strategy === "keep-both" ? "var(--color-primary)" : "var(--color-border)" }}
                    >
                      {t("sync.action.keepBothCopies")}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ── Step 3: Advanced (exclude patterns) ── */}
          {step === 3 && (
            <div className="space-y-4">
              {bigFolder && (
                <div className="rounded-lg border px-3 py-2.5" style={{ borderColor: "var(--color-warning)" }}>
                  <p className="text-sm font-medium">
                    {estimate!.truncated
                      ? t("sync.description.thisFolderContainsMoreThanFilesFiles", { files: estimate!.files })
                      : t("sync.description.thisFolderContainsAboutFilesFiles", { files: estimate!.files })}
                  </p>
                  <p className="mt-0.5 text-xs text-[var(--color-text-muted)]">
                    {t("sync.description.veryLargeFoldersCanTakeManyHoursToSync")}
                  </p>
                  <label className="mt-2 flex items-center gap-2 text-xs font-medium">
                    <input
                      type="checkbox"
                      checked={confirmedBig}
                      onChange={(e) => setConfirmedBig(e.target.checked)}
                    />
                    {t("sync.label.syncItAnyway")}
                  </label>
                </div>
              )}
              <div>
                <label htmlFor={`${fid}-pattern`} className="mb-1.5 block text-sm font-medium">{t("sync.label.excludedFilesFolders")}</label>
                <p className="mb-3 text-xs text-[var(--color-text-muted)]">
                  {t("sync.description.thesePatternsWillBeSkippedDuringSyncYouCan")}
                </p>
              </div>

              {/* Add new pattern */}
              <div className="flex gap-2">
                <input
                  id={`${fid}-pattern`}
                  type="text"
                  value={newPattern}
                  onChange={(e) => setNewPattern(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && addPattern()}
                  placeholder={t("sync.placeholder.eGLogDistCache")}
                  className="flex-1 rounded-lg border px-3 py-2 text-sm outline-none focus:border-[var(--color-primary)]"
                  style={{ borderColor: "var(--color-border)" }}
                />
                <button
                  onClick={addPattern}
                  disabled={!newPattern.trim()}
                  className="shrink-0 rounded-lg px-3 py-2 text-sm font-medium text-[var(--color-primary-fg)] disabled:opacity-50"
                  style={{ background: "var(--color-primary)" }}
                >
                  {t("sync.action.add")}
                </button>
              </div>

              {/* Pattern list */}
              <div className="max-h-48 overflow-y-auto rounded-lg border p-1" style={{ borderColor: "var(--color-border)" }}>
                {excludedPatterns.length === 0 ? (
                  <p className="py-4 text-center text-xs text-[var(--color-text-muted)]">{t("sync.label.noExclusionsAllFilesWillBeSynced")}</p>
                ) : (
                  <div className="space-y-0.5">
                    {excludedPatterns.map((p) => (
                      <div
                        key={p}
                        className="flex items-center justify-between rounded-md px-2.5 py-1.5 text-sm hover:bg-[var(--color-bg-secondary)] group"
                      >
                        <span className="font-mono text-xs">{p}</span>
                        <button
                          onClick={() => removePattern(p)}
                          aria-label={t("common.remove")}
                          className="rounded p-0.5 text-[var(--color-text-muted)] opacity-0 group-hover:opacity-100 hover:text-[var(--color-danger)]"
                        >
                          <X size={12} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <button
                onClick={() => setExcludedPatterns([...DEFAULT_EXCLUDED])}
                className="text-xs text-[var(--color-primary-text)] hover:underline"
              >
                {t("sync.action.resetToDefaults")}
              </button>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-between border-t px-6 py-4" style={{ borderColor: "var(--color-border)" }}>
          <button
            onClick={() => step > 1 ? setStep(step - 1) : onClose()}
            className="rounded-lg border px-4 py-2 text-sm"
            style={{ borderColor: "var(--color-border)" }}
          >
            {step === 1 ? t("common.cancel") : t("common.back")}
          </button>

          <div className="flex gap-2">
            {step < 3 ? (
              <button
                onClick={() => setStep(step + 1)}
                disabled={step === 1 && !canProceedStep1}
                className="rounded-lg px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)] disabled:opacity-50"
                style={{ background: "var(--color-primary)" }}
              >
                {t("sync.continue")}
              </button>
            ) : (
              <button
                onClick={submit}
                disabled={!canSubmit || loading}
                className="rounded-lg px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)] disabled:opacity-50"
                style={{ background: "var(--color-primary)" }}
              >
                {loading ? t("common.status.creating") : t("sync.label.startSyncing")}
              </button>
            )}
          </div>
        </div>
      </div>
      <div className="fixed inset-0 -z-10" aria-hidden="true" onClick={onClose} />
    </div>
  );
}

function SyncFolderTreeItem({
  folder,
  childrenMap,
  selectedId,
  onSelect,
  depth,
}: {
  folder: any;
  childrenMap: Map<string | null, any[]>;
  selectedId: string | null;
  onSelect: (id: string, name: string) => void;
  depth: number;
}) {
  const t = useT();
  const ownDir = useAutoDir();
  const [expanded, setExpanded] = useState(depth < 1);
  const children = childrenMap.get(folder.id) ?? [];
  const hasChildren = children.length > 0;
  const isSelected = selectedId === folder.id;

  return (
    <>
      <div
        className={`flex items-center rounded-md transition-colors ${
          isSelected
            ? "bg-[var(--color-primary)]/10"
            : "hover:bg-[var(--color-bg-secondary)]"
        }`}
        style={{ paddingInlineStart: `${8 + depth * 16}px` }}
      >
        {/* Expand toggle */}
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          aria-label={expanded ? t("vault.action.collapse") : t("vault.action.expand")}
          aria-expanded={hasChildren ? expanded : undefined}
          className={`flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--color-text-muted)] ${hasChildren ? "hover:bg-black/5" : "invisible"}`}
        >
          <svg aria-hidden="true"
            viewBox="0 0 10 10"
            width="10"
            height="10"
            className={`transition-transform ${expanded ? "rotate-90" : "rtl:rotate-180"}`}
          >
            <path d="M3 2l4 3-4 3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>

        {/* Folder button */}
        <button
          type="button"
          onClick={() => onSelect(folder.id, folder.name)}
          className={`flex min-w-0 flex-1 items-center gap-2 py-1.5 pe-2 text-sm ${
            isSelected ? "font-medium text-[var(--color-primary-text)]" : ""
          }`}
        >
          <FolderIcon fileCount={folder.file_count ?? 0} size={14} />
          <span dir={ownDir} className="truncate">{folder.name}</span>
        </button>
      </div>

      {/* Children */}
      {expanded && children.map((child: any) => (
        <SyncFolderTreeItem
          key={child.id}
          folder={child}
          childrenMap={childrenMap}
          selectedId={selectedId}
          onSelect={onSelect}
          depth={depth + 1}
        />
      ))}
    </>
  );
}
