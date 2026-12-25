import { useEffect, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { Check, Loader2, Smartphone, Wifi, WifiOff } from "lucide-react";
import { autoDir, ipcErrorText } from "@/lib/bidi-ui";
import { formatBytes, intlLocale } from "@/lib/format";
import { useT } from "@/lib/i18n";
import type { PhoneReceiveState } from "../../../main/phone-receive/types";
import { EMPTY_WALL, land, PhotoWall } from "./PhotoWall";

const primary = "h-11 rounded-lg px-5 text-sm font-semibold text-[var(--color-primary-fg)] bg-[var(--color-primary)]";
const quiet = "h-10 shrink-0 rounded-lg border border-[var(--color-border)] px-4 text-sm font-medium transition-colors hover:bg-[var(--color-bg-secondary)]";
const muted = "text-sm text-[var(--color-text-muted)]";
const heading = "text-balance text-3xl font-bold leading-tight tracking-tight";

const number = (n: number) => n.toLocaleString(intlLocale());
const unit = (n: number, name: "minute" | "second") =>
  new Intl.NumberFormat(intlLocale(), { style: "unit", unit: name, unitDisplay: "short" }).format(n);
/** "9 min 31 sec" */
const took = (seconds: number) => {
  const s = Math.max(1, Math.round(seconds));
  return [s >= 60 ? unit(Math.floor(s / 60), "minute") : null, s % 60 ? unit(s % 60, "second") : null].filter(Boolean).join(" ");
};
const month = (ms: number) => new Intl.DateTimeFormat(intlLocale(), { month: "long", year: "numeric" }).format(new Date(ms));

/**
 * Shows the code a phone scans, then the photos as they arrive. The receiver
 * in the main process lives exactly as long as this component.
 */
export function PhoneReceive({ onClose }: { onClose: () => void }) {
  const t = useT();
  const navigate = useNavigate();
  const [state, setState] = useState<PhoneReceiveState | null>(null);
  const [wall, setWall] = useState(EMPTY_WALL);
  const [error, setError] = useState<ReactNode>(null);

  useEffect(() => {
    let gone = false;
    const offTile = window.electronAPI.onPhoneReceiveTile((tile) => { if (!gone) setWall((now) => land(now, tile)); });
    const offState = window.electronAPI.onPhoneReceiveState((next) => {
      if (gone) return;
      if (next.phase === "connected") setWall(EMPTY_WALL); // the phone starts over
      setState(next);
    });
    window.electronAPI.phoneReceiveStart().then(
      (first) => { if (!gone) setState(first); },
      (e: unknown) => { if (!gone) setError(ipcErrorText(e instanceof Error ? e.message : String(e), t("phone-receive.error.couldNotStart"))); },
    );
    return () => {
      gone = true;
      offTile();
      offState();
      void window.electronAPI.phoneReceiveStop();
    };
    // Once per visit: a new language must not restart a transfer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const complain = (e: unknown) => toast.error(ipcErrorText(e instanceof Error ? e.message : String(e), t("phone-receive.error.couldNotOpenFolder")));
  const chooseFolder = () => window.electronAPI.phoneReceiveChooseFolder().then(setState, complain);
  const openFolder = () => window.electronAPI.phoneReceiveOpenFolder().catch(complain);

  const phase = state?.phase ?? "off";
  const starting = !error && (phase === "off" || (phase === "waiting" && !state?.qr));

  return (
    <div className="flex w-full flex-col items-stretch gap-10 lg:flex-row lg:justify-between" data-testid="phone-receive">
      <section className="flex w-full flex-col justify-between gap-8 lg:max-w-sm">
        <div className="space-y-6">
          {error ? (
            <>
              <h1 className={heading}>{t("phone-receive.heading.receiveFromPhone")}</h1>
              <p role="alert" className="text-sm text-[var(--color-danger)]">{error}</p>
            </>
          ) : phase === "no-network" ? (
            <>
              <WifiOff size={32} aria-hidden />
              <h1 className={heading}>{t("phone-receive.heading.noNetwork")}</h1>
              <p className={muted}>{t("phone-receive.error.noNetwork")}</p>
            </>
          ) : state && (phase === "connected" || phase === "receiving" || phase === "done") ? (
            <Transfer state={state} />
          ) : (
            <>
              <h1 className={heading}>{t("phone-receive.heading.getEveryPhoto")}</h1>
              {phase === "needs-folder" ? (
                <p className={muted}>{t("phone-receive.description.chooseWhereToSave")}</p>
              ) : (
                <>
                  <ol className="space-y-3">
                    {([
                      "phone-receive.description.stepOpenTheApp",
                      "phone-receive.description.stepSendToComputer",
                      "phone-receive.description.stepScan",
                    ] as const).map((step, i) => (
                      <li key={step} className="flex gap-3 text-sm leading-6">
                        <span aria-hidden className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-[var(--color-primary)] text-xs font-semibold text-[var(--color-primary-fg)]">{number(i + 1)}</span>
                        <span>{t(step)}</span>
                      </li>
                    ))}
                  </ol>
                  <p className={muted}>{t("phone-receive.description.sameWiFi")}</p>
                </>
              )}
            </>
          )}
          {phase === "needs-folder" && <button onClick={() => void chooseFolder()} className={primary}>{t("phone-receive.action.chooseFolder")}</button>}
          {phase === "done" && <button onClick={() => void openFolder()} className={`w-full ${primary}`}>{t("phone-receive.action.openFolder")}</button>}
        </div>

        <div className="space-y-5">
          {phase === "receiving" && state?.slow && (
            <div role="status" className="flex gap-3 rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-4 text-sm" data-testid="slow-wifi">
              <Wifi size={20} className="shrink-0" aria-hidden />
              <div>
                <p className="font-semibold">{t("phone-receive.heading.canGoFaster")}</p>
                <p className="mt-1 text-[var(--color-text-muted)]">
                  {state.slow === "this-computer" ? t("phone-receive.description.thisComputerIsOnSlowWiFi") : t("phone-receive.description.moveCloser")}
                </p>
              </div>
            </div>
          )}
          {phase === "done" && state?.folder && state.filesDone > 0 && (
            <div className="border-t border-[var(--color-border)] pt-5">
              <p className="text-sm font-semibold">{t("phone-receive.heading.secondCopy")}</p>
              <p className={`mb-3 mt-1 ${muted}`}>{t("phone-receive.description.secondCopy")}</p>
              <button onClick={() => navigate(`/sync?add=1&localPath=${encodeURIComponent(state.folder!)}`)} className={quiet}>
                {t("phone-receive.action.backUpFolder")}
              </button>
            </div>
          )}
          {state?.folder && phase !== "done" && (
            <div className="flex items-center justify-between gap-3 border-t border-[var(--color-border)] pt-4">
              <div className="min-w-0">
                <p className="text-sm font-semibold">{t("phone-receive.label.saveTo")}</p>
                <p dir="ltr" className={`ltr-value truncate ${muted}`} title={state.folder}>{state.folder}</p>
              </div>
              {phase === "waiting"
                ? <button onClick={() => void chooseFolder()} className={quiet}>{t("phone-receive.action.change")}</button>
                : <button onClick={() => void openFolder()} className={quiet}>{t("phone-receive.action.openFolder")}</button>}
            </div>
          )}
          <button onClick={onClose} className={`w-full ${quiet}`}>
            {phase === "receiving" ? t("phone-receive.action.stop") : phase === "done" ? t("common.close") : t("common.cancel")}
          </button>
        </div>
      </section>

      <PhotoWall wall={wall} receiving={phase === "receiving"} complete={phase === "done" && state?.failed === 0}>
        {starting ? (
          <Loader2 size={28} className="animate-spin text-[var(--color-text-muted)]" aria-label={t("phone-receive.status.gettingReady")} />
        ) : phase === "waiting" ? (
          // White in both themes: cameras do not read a dark code.
          <div className="rounded-2xl border border-[var(--color-border)] bg-white p-4">
            <img src={state!.qr!} alt={t("phone-receive.accessibility.pairingCode")} width={320} height={320} data-testid="phone-receive-qr" />
          </div>
        ) : phase === "connected" ? (
          <div className="flex w-52 flex-col items-center gap-4 rounded-2xl border border-[var(--color-border)] bg-[var(--color-bg)] px-5 py-8">
            <Smartphone size={48} strokeWidth={1.4} aria-hidden />
            <p className="text-center font-semibold">{t("phone-receive.status.connected")}</p>
          </div>
        ) : null}
      </PhotoWall>
    </div>
  );
}

function Transfer({ state }: { state: PhoneReceiveState }) {
  const t = useT();
  const percent = state.bytes ? Math.min(100, Math.floor((state.bytesDone / state.bytes) * 100)) : 0;
  const device = (
    <p className="flex items-center gap-2 text-sm font-medium">
      <Smartphone size={18} className="shrink-0" aria-hidden />
      <span className="min-w-0 truncate">{t("phone-receive.status.phoneConnected", { name: state.device ?? "" })}</span>
      <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-[var(--brand)]" />
    </p>
  );

  if (state.phase === "connected") {
    return <>{device}<h1 className={heading}>{t("phone-receive.heading.readyWhenYouAre")}</h1><p className={muted}>{t("phone-receive.description.startOnPhone")}</p></>;
  }

  if (state.phase === "done") {
    const all = state.failed === 0;
    return (
      <div className="space-y-4" aria-live="polite">
        {all && <span aria-hidden className="grid h-12 w-12 place-items-center rounded-full bg-[var(--brand)] text-[var(--brand-foreground)]"><Check size={26} strokeWidth={2.6} /></span>}
        <h1 className={heading}>
          {!all ? t("phone-receive.heading.someFilesAreHere", { done: number(state.filesDone), total: number(state.filesDone + state.failed) })
            : state.filesDone ? t("phone-receive.heading.allFilesAreHere", { count: state.filesDone })
            : t("phone-receive.heading.nothingNew")}
        </h1>
        {!all && <p className="text-sm text-[var(--color-danger)]">{t("phone-receive.error.someNotSent", { count: state.failed })}</p>}
        {state.filesDone > 0 && <p className={muted}>{t("phone-receive.description.sizeInTime", { size: formatBytes(state.bytesDone), time: took(state.seconds) })}</p>}
      </div>
    );
  }

  const left = !state.planning && state.bytesPerSecond > 0 ? (state.bytes - state.bytesDone) / state.bytesPerSecond : null;
  const rows: [string, ReactNode][] = [
    [t("phone-receive.label.files"), t("phone-receive.status.doneOfTotal", { done: number(state.filesDone), total: number(state.files) })],
    [t("phone-receive.label.size"), t("phone-receive.status.doneOfTotal", { done: formatBytes(state.bytesDone), total: formatBytes(state.bytes) })],
    [t("phone-receive.label.speed"), state.bytesPerSecond ? t("phone-receive.status.perSecond", { size: formatBytes(state.bytesPerSecond) }) : "–"],
    [t("phone-receive.label.nowCopying"), state.takenAt === null ? "–" : month(state.takenAt)],
  ];
  return (
    <>
      {device}
      <h1 className="text-balance text-5xl font-bold leading-none tracking-tight tabular-nums" data-testid="time-left">
        {left === null ? <span className="text-3xl leading-tight">{t("phone-receive.status.countingPhotos")}</span>
          : t("phone-receive.status.timeLeft", { time: left < 60 ? unit(Math.max(5, Math.ceil(left / 5) * 5), "second") : unit(Math.ceil(left / 60), "minute") })}
      </h1>
      <div role="progressbar" aria-label={t("phone-receive.heading.receiveFromPhone")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={state.planning ? undefined : percent} className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--color-bg-tertiary)]">
        <div className="h-full rounded-full bg-[var(--color-primary)] transition-[width]" style={{ width: `${state.planning ? 0 : percent}%` }} />
      </div>
      <dl className="text-sm">
        {rows.map(([name, value]) => (
          <div key={name} className="flex justify-between gap-3 border-t border-[var(--color-border)] py-2.5">
            <dt className="text-[var(--color-text-muted)]">{name}</dt>
            <dd className="font-semibold tabular-nums">{typeof value === "string" ? autoDir(value) : value}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}
