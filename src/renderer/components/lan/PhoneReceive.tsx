import { useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { CheckCircle2, FolderOpen, Loader2, Smartphone, WifiOff } from "lucide-react";
import { ipcErrorText, useAutoDir } from "@/lib/bidi-ui";
import { formatBytes } from "@/lib/format";
import { useT } from "@/lib/i18n";
import type { PhoneReceiveState } from "../../../main/phone-receive/types";

/**
 * Shows the code a phone scans, then how far its photos are. The receiver in
 * the main process lives exactly as long as this component.
 */
export function PhoneReceive({ onClose }: { onClose: () => void }) {
  const t = useT();
  const ownDir = useAutoDir();
  const [state, setState] = useState<PhoneReceiveState | null>(null);
  const [error, setError] = useState<ReactNode>(null);

  useEffect(() => {
    let gone = false;
    const off = window.electronAPI.onPhoneReceiveState((next) => { if (!gone) setState(next); });
    window.electronAPI.phoneReceiveStart().then(
      (first) => { if (!gone) setState(first); },
      (e: unknown) => { if (!gone) setError(ipcErrorText(e instanceof Error ? e.message : String(e), t("phone-receive.error.couldNotStart"))); },
    );
    return () => {
      gone = true;
      off();
      void window.electronAPI.phoneReceiveStop();
    };
    // Once per visit: a new language must not restart a transfer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const complain = (e: unknown) => toast.error(ipcErrorText(e instanceof Error ? e.message : String(e), t("phone-receive.error.couldNotOpenFolder")));
  const chooseFolder = () => window.electronAPI.phoneReceiveChooseFolder().then(setState, complain);
  const openFolder = () => window.electronAPI.phoneReceiveOpenFolder().catch(complain);

  const phase = state?.phase;
  const percent = state?.bytes ? Math.min(100, Math.floor((state.bytesDone / state.bytes) * 100)) : 0;
  const quiet = "rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors hover:bg-[var(--color-bg-secondary)]";
  const border = { borderColor: "var(--color-border)" };

  return (
    <div className="space-y-4" data-testid="phone-receive">
      <div className="rounded-xl border p-6 text-center" style={border}>
        {error ? (
          <p role="alert" className="text-sm text-[var(--color-danger)]">{error}</p>
        ) : !phase || phase === "off" || (phase === "waiting" && !state.qr) ? (
          <Loader2 size={24} className="mx-auto animate-spin text-[var(--color-text-muted)]" aria-label={t("phone-receive.status.waitingForPhone")} />
        ) : phase === "needs-folder" ? (
          <>
            <p className="mb-3 text-sm">{t("phone-receive.description.chooseWhereToSave")}</p>
            <button onClick={() => void chooseFolder()} className="rounded-lg px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)]" style={{ background: "var(--color-primary)" }}>
              {t("phone-receive.action.chooseFolder")}
            </button>
          </>
        ) : phase === "no-network" ? (
          <>
            <WifiOff size={24} className="mx-auto mb-2 text-[var(--color-text-muted)]" aria-hidden />
            <p className="text-sm">{t("phone-receive.error.noNetwork")}</p>
          </>
        ) : phase === "waiting" ? (
          <>
            <p className="mb-1 text-sm font-semibold">{t("phone-receive.label.scanWithPhone")}</p>
            <p className="mb-4 text-xs text-[var(--color-text-muted)]">{t("phone-receive.description.whereInTheApp")}</p>
            {/* White in both themes: cameras do not read a dark code. */}
            <img src={state.qr!} alt={t("phone-receive.accessibility.pairingCode")} width={240} height={240} className="mx-auto rounded-xl bg-white" data-testid="phone-receive-qr" />
            <p className="mt-4 text-xs text-[var(--color-text-muted)]">{t("phone-receive.description.sameWiFi")}</p>
          </>
        ) : (
          <div aria-live="polite">
            {phase === "done"
              ? <CheckCircle2 size={28} className="mx-auto mb-2 text-[var(--color-primary-text)]" aria-hidden />
              : <Smartphone size={28} className="mx-auto mb-2 text-[var(--color-primary-text)]" aria-hidden />}
            <p className="text-sm font-semibold">
              {phase === "done" ? t("phone-receive.heading.finished") : t("phone-receive.status.phoneConnected", { name: state.device ?? "" })}
            </p>
            {phase === "connected" && <p className="mt-1 text-xs text-[var(--color-text-muted)]">{t("phone-receive.description.startOnPhone")}</p>}
            {(phase === "receiving" || phase === "done") && (
              <p className="mt-1 text-xs tabular-nums text-[var(--color-text-muted)]">
                {t("phone-receive.status.filesReceived", { count: state.filesDone })} · {formatBytes(state.bytesDone)}
              </p>
            )}
            {phase === "done" && state.failed > 0 && (
              <p className="mt-1 text-xs text-[var(--color-danger)]">{t("phone-receive.error.someNotSent", { count: state.failed })}</p>
            )}
          </div>
        )}
        {phase === "receiving" && (
          <>
            <div role="progressbar" aria-label={t("phone-receive.heading.receiveFromPhone")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="mt-4 h-1.5 w-full overflow-hidden rounded-full bg-[var(--color-bg-secondary)]">
              <div className="h-full rounded-full transition-[width]" style={{ width: `${percent}%`, background: "var(--color-primary)" }} />
            </div>
            <p dir={ownDir} className="mt-2 truncate text-xs text-[var(--color-text-muted)]">{state?.lastName ?? "\u00a0"}</p>
          </>
        )}
      </div>

      {state?.folder && (
        <div className="flex items-center justify-between gap-3 rounded-xl border p-4" style={border}>
          <div className="min-w-0">
            <p className="text-xs font-semibold">{t("phone-receive.label.saveTo")}</p>
            <p dir="ltr" className="ltr-value truncate text-xs text-[var(--color-text-muted)]" title={state.folder}>{state.folder}</p>
          </div>
          {phase === "waiting"
            ? <button onClick={() => void chooseFolder()} className={`shrink-0 ${quiet}`} style={border}>{t("phone-receive.action.change")}</button>
            : <button onClick={() => void openFolder()} className={`flex shrink-0 items-center gap-1.5 ${quiet}`} style={border}><FolderOpen size={13} aria-hidden />{t("phone-receive.action.openFolder")}</button>}
        </div>
      )}

      <button onClick={onClose} className="w-full rounded-lg border px-4 py-2 text-sm hover:bg-[var(--color-bg-secondary)]" style={border}>
        {phase === "receiving" ? t("phone-receive.action.stop") : phase === "done" ? t("common.close") : t("common.cancel")}
      </button>
    </div>
  );
}
