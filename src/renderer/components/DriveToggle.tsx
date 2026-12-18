/**
 * Settings switch for the Windows dosya drive (main/win-drive/host.ts), the
 * Windows counterpart of FinderLocationToggle. Renders nothing where the drive
 * is not available: other platforms, the Store build, or a build without the
 * addon.
 */
import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { autoDir } from "@/lib/bidi-ui";
import type { DriveStatus } from "../../main/win-drive/types";

type Problem = { kind: "not-empty"; path: string } | { kind: "unsynced" } | { kind: "failed" } | null;

export function DriveToggle(): React.ReactElement | null {
  const t = useT();
  const [status, setStatus] = useState<DriveStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>(null);

  const refresh = () =>
    Promise.resolve(window.electronAPI?.getDriveStatus?.())
      .then((s) => { if (s) setStatus(s); })
      .catch(() => {});

  useEffect(() => {
    void refresh();
  }, []);

  if (!status?.supported) return null;

  const toggle = async (): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      const r = status.enabled ? await window.electronAPI.disableDrive() : await window.electronAPI.enableDrive();
      if (!r.ok) {
        setProblem(r.reason === "not-empty" ? { kind: "not-empty", path: r.message ?? status.root } : r.reason === "unsynced" ? { kind: "unsynced" } : { kind: "failed" });
      }
    } catch {
      setProblem({ kind: "failed" });
    } finally {
      await refresh();
      setBusy(false);
    }
  };

  const lastError = status.enabled && !status.connected ? status.lastError : null;

  return (
    <div className="flex items-start justify-between gap-4" data-testid="drive-toggle">
      <div className="min-w-0">
        <p className="text-sm font-medium">{t("common.label.showDosyaInFileExplorer")}</p>
        <p className="text-xs text-[var(--color-text-muted)]">{t("common.description.dosyaDriveInFileExplorer")}</p>
        {status.enabled && (
          <p className="mt-1 break-words text-xs text-[var(--color-text-muted)]">
            {t("common.description.driveFolderAt", { path: status.root })}{" "}
            <button type="button" onClick={() => void window.electronAPI.openDrive()} className="font-medium text-[var(--color-primary-text)] hover:underline">
              {t("sync.action.openFolder")}
            </button>
          </p>
        )}
        {problem?.kind === "not-empty" && (
          <p role="alert" className="mt-1 break-words text-xs text-[var(--color-warning)]">{t("common.error.driveFolderNotEmpty", { path: problem.path })}</p>
        )}
        {problem?.kind === "unsynced" && (
          <p role="alert" className="mt-1 text-xs text-[var(--color-warning)]">{t("common.error.driveHasUnsyncedChanges")}</p>
        )}
        {(problem?.kind === "failed" || lastError) && (
          <p role="alert" className="mt-1 break-words text-xs text-[var(--color-warning)]">
            {t("common.error.driveCouldNotStart")}
            {lastError ? <> {autoDir(lastError)}</> : null}
          </p>
        )}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={status.enabled}
        aria-label={t("common.label.showDosyaInFileExplorer")}
        disabled={busy}
        onClick={() => void toggle()}
        className={`relative h-6 w-11 shrink-0 rounded-full transition-colors disabled:opacity-60 ${status.enabled ? "bg-[var(--color-primary)]" : "bg-[var(--color-input-border)]"}`}
      >
        {/* rtl-ok: mirrored, the rtl: twin slides the knob the other way */}
        <div className={`absolute top-0.5 h-5 w-5 rounded-full bg-[var(--color-bg)] shadow transition-transform ${status.enabled ? "translate-x-5 rtl:-translate-x-5" : "translate-x-0.5 rtl:-translate-x-0.5"}`} />
      </button>
    </div>
  );
}
