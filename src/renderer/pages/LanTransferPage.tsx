import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { autoDir, ipcErrorText, useAutoDir } from "@/lib/bidi-ui";
import {
  AlertCircle,
  ArrowUpDown,
  Check,
  Copy,
  Loader2,
  MonitorSmartphone,
  Plus,
  Smartphone,
  Unplug,
  Upload,
  FileCheck2,
  FilePlus,
} from "lucide-react";
import { ApiError } from "@/lib/api-client";
import { splitDrop } from "@/lib/lan-drop";
import { LanSendError, LanSession, type LanState } from "@/lib/lan-peer";
import { ROOM_CODE_LENGTH, formatRoomCode, normaliseRoomCode } from "@/lib/lan-protocol";
import { ipcSink, signalTransport } from "@/lib/lan-transport";
import { formatBytes } from "@/lib/format";
import { t as translate, useT } from "@/lib/i18n";
import { PhoneReceive } from "@/components/lan/PhoneReceive";
import type { MessageKey } from "../../i18n/keys";

/** The four "How it works" steps; each message carries its own number. */
const HOW_IT_WORKS: MessageKey[] = [
  "lan-transfer.label.oneOneDeviceCreatesARoomAndGetsA",
  "lan-transfer.label.twoTheOtherDeviceJoinsUsingThatCode",
  "lan-transfer.label.threeFilesGoStraightBetweenTheTwoDevicesNever",
  "lan-transfer.description.fourBothDevicesMustBeOnTheSameNetwork",
];

type Mode = "idle" | "hosting" | "joining" | "phone";

interface ReceivedFile {
  name: string;
  path: string;
}

/** One file of the send list. */
interface SendRow {
  key: number;
  name: string;
  total: number;
  sent: number;
  /** "handed-over": all of it left this device, to a page that cannot confirm it. */
  state: "waiting" | "sending" | "sent" | "handed-over" | "failed";
  problem?: string;
}

interface ReceivingFile {
  name: string;
  received: number;
  total: number;
}

/** What a code looks like. Not a word in any language. */
const CODE_EXAMPLE = "K7MPX-4QR2B";
/** A gigabit network moves a thousand chunks a second; nobody reads that many numbers. */
const PROGRESS_EVERY_MS = 100;

export function LanTransferPage() {
  const t = useT();
  const [mode, setMode] = useState<Mode>("idle");
  const [roomCode, setRoomCode] = useState("");
  const [joinCode, setJoinCode] = useState("");
  const [copied, setCopied] = useState(false);
  const [connection, setConnection] = useState<"waiting" | "connected" | "ended">("waiting");
  const [received, setReceived] = useState<ReceivedFile[]>([]);
  const [receiving, setReceiving] = useState<ReceivingFile | null>(null);
  const [sends, setSends] = useState<SendRow[]>([]);

  const sessionRef = useRef<LanSession | null>(null);
  const goneRef = useRef(false);
  const nextKey = useRef(0);

  // One place to wire a new session's callbacks, whichever side opened it.
  const adopt = useCallback((session: LanSession): boolean => {
    if (goneRef.current) {
      // The page was left while the room was being made or joined.
      void session.close();
      return false;
    }
    // A session that was left keeps reporting its end; that is no longer ours.
    const mine = () => sessionRef.current === session;
    session.onState = (state: LanState) => {
      if (!mine()) return;
      if (state === "connected") setConnection("connected");
      else if (state === "closed" || state === "failed") {
        setConnection("ended");
        setReceiving(null);
      }
    };
    session.onFileReceived = (file) => {
      if (!mine()) return;
      setReceiving(null);
      setReceived((prev) => [...prev, file]);
      // Module-level translate: this callback outlives the render that set it.
      toast.success(translate("lan-transfer.label.receivedFileName", { fileName: file.name }));
    };
    let shownAt = 0;
    session.onReceiveProgress = (name, got, total) => {
      if (!mine()) return;
      const now = Date.now();
      if (got < total && now - shownAt < PROGRESS_EVERY_MS) return;
      shownAt = now;
      setReceiving({ name, received: got, total });
    };
    session.onError = (message, raw) => {
      if (!mine()) return;
      setReceiving(null);
      toast.error(raw ? ipcErrorText(message, translate("lan-transfer.error.transferFailed")) : message);
    };
    sessionRef.current = session;
    setConnection(session.ended ? "ended" : "waiting");
    return true;
  }, []);

  // The room holds this machine's SDP and ICE for ten minutes. Leaving the
  // page drops it rather than letting it sit there describing the LAN.
  useEffect(() => {
    goneRef.current = false;
    return () => {
      goneRef.current = true;
      const session = sessionRef.current;
      sessionRef.current = null;
      void session?.close();
    };
  }, []);

  const createMut = useMutation({
    mutationFn: () => LanSession.host({ transport: signalTransport, sink: ipcSink }),
    onSuccess: (session) => {
      if (!adopt(session)) return;
      setRoomCode(session.roomCode);
      setMode("hosting");
    },
    onError: (e) => toast.error(e instanceof ApiError ? autoDir(e.message) : t("lan-transfer.error.failedToCreateRoom")),
  });

  const joinMut = useMutation({
    mutationFn: (code: string) => LanSession.join({ transport: signalTransport, sink: ipcSink }, code),
    onSuccess: (session) => {
      if (adopt(session)) setMode("joining");
    },
    onError: (e) => toast.error(e instanceof ApiError ? autoDir(e.message) : t("lan-transfer.error.failedToJoinRoom")),
  });

  const busy = createMut.isPending || joinMut.isPending;
  const typedCode = normaliseRoomCode(joinCode);
  const canJoin = typedCode.length === ROOM_CODE_LENGTH && !busy;

  const leave = () => {
    const session = sessionRef.current;
    sessionRef.current = null;
    void session?.close();
    setMode("idle");
    setRoomCode("");
    setJoinCode("");
    setConnection("waiting");
    setReceived([]);
    setReceiving(null);
    setSends([]);
  };

  const copyCode = () => {
    navigator.clipboard.writeText(formatRoomCode(roomCode));
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const sendFiles = async (files: File[]) => {
    const session = sessionRef.current;
    if (!session || connection !== "connected") {
      toast.error(t("lan-transfer.label.theOtherDeviceIsNotConnectedYet"));
      return;
    }
    const rows = files.map((file): SendRow => ({ key: nextKey.current++, name: file.name, total: file.size, sent: 0, state: "waiting" }));
    setSends((prev) => [...prev, ...rows]);
    // The session sends them one after the other, behind any that were chosen
    // before. One that fails has no say over the next.
    await Promise.all(files.map(async (file, i) => {
      const { key } = rows[i];
      const update = (change: Partial<SendRow>) => {
        if (sessionRef.current !== session) return;
        setSends((prev) => prev.map((row) => (row.key === key ? { ...row, ...change } : row)));
      };
      let shownAt = 0;
      try {
        const outcome = await session.sendFile(file, (sent, total) => {
          const now = Date.now();
          if (sent < total && now - shownAt < PROGRESS_EVERY_MS) return;
          shownAt = now;
          update({ state: "sending", sent });
        });
        // Only the other side can say that it has the file. A page that cannot
        // say so leaves the row at "all of it", without the word.
        update({ state: outcome === "saved" ? "sent" : "handed-over", sent: file.size });
        if (outcome === "saved" && sessionRef.current === session) {
          toast.success(translate("lan-transfer.label.sentFileName", { fileName: file.name }));
        }
      } catch (err) {
        if (sessionRef.current !== session) return;
        const kind = err instanceof LanSendError ? err.kind : null;
        const problem =
          kind === "closed" ? (err as LanSendError).message
          : kind === "declined" ? translate("lan-transfer.error.theOtherDeviceDidNotAcceptFileName", { fileName: file.name })
          : translate("lan-transfer.error.couldNotSendFileName", { fileName: file.name });
        update({ state: "failed", problem });
        // Twenty files on a broken connection are one message, not twenty.
        toast.error(problem, kind === "closed" ? { id: "lan-transfer-closed" } : undefined);
      }
    }));
  };

  const onDropped = (data: DataTransfer) => {
    const { files, folders } = splitDrop(data);
    for (const folderName of folders) toast.error(t("lan-transfer.error.folderNameIsAFolderZipItFirst", { folderName }));
    if (files.length) void sendFiles(files);
  };

  const panel = (
    <TransferPanel
      connected={connection === "connected"}
      sends={sends}
      receiving={receiving}
      received={received}
      onFiles={(files) => void sendFiles(files)}
      onDropped={onDropped}
    />
  );

  return (
    <div className="flex min-h-full flex-col items-center justify-center" data-testid="lan-transfer-page">
      <div className="w-full max-w-md space-y-6">
        {/* Header */}
        <div className="text-center">
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-[var(--color-primary)]/10">
            <ArrowUpDown size={28} className="text-[var(--color-primary-text)]" />
          </div>
          <h1 className="text-2xl font-semibold">{t("lan-transfer.heading.lanTransfer")}</h1>
          <p className="mt-1 text-sm text-[var(--color-text-secondary)]">
            {t("lan-transfer.description.transferFilesDirectlyBetweenDevicesOnTheSameNetwork")}
          </p>
        </div>

        {mode === "phone" && <PhoneReceive onClose={() => setMode("idle")} />}

        {mode === "idle" && (
          <div className="space-y-3">
            <button
              onClick={() => setMode("phone")}
              disabled={busy}
              data-testid="receive-from-phone"
              className="flex w-full items-center gap-4 rounded-xl border p-5 text-start hover:bg-[var(--color-bg-secondary)] transition-colors"
              style={{ borderColor: "var(--color-border)" }}
            >
              <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-[var(--color-primary)]/10">
                <Smartphone size={20} className="text-[var(--color-primary-text)]" />
              </div>
              <div>
                <p className="text-sm font-semibold">{t("phone-receive.heading.receiveFromPhone")}</p>
                <p className="text-xs text-[var(--color-text-muted)]">{t("phone-receive.description.getAllPhotosAndVideos")}</p>
              </div>
            </button>

            <button
              onClick={() => createMut.mutate()}
              disabled={busy}
              className="flex w-full items-center gap-4 rounded-xl border p-5 text-start hover:bg-[var(--color-bg-secondary)] transition-colors"
              style={{ borderColor: "var(--color-border)" }}
            >
              <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-[var(--color-primary)]/10">
                {createMut.isPending
                  ? <Loader2 size={20} className="animate-spin text-[var(--color-primary-text)]" />
                  : <Plus size={20} className="text-[var(--color-primary-text)]" />}
              </div>
              <div>
                <p className="text-sm font-semibold">{t("lan-transfer.label.createARoom")}</p>
                <p className="text-xs text-[var(--color-text-muted)]">
                  {t("lan-transfer.description.getACodeToShareWithTheOtherDevice")}
                </p>
              </div>
            </button>

            <div className="rounded-xl border p-5" style={{ borderColor: "var(--color-border)" }}>
              <p className="text-sm font-semibold">{t("lan-transfer.label.joinARoom")}</p>
              <p className="mb-3 text-xs text-[var(--color-text-muted)]">
                {t("lan-transfer.label.enterTheCodeFromTheOtherDevice")}
              </p>
              <div className="flex gap-2">
                <input
                  value={joinCode}
                  onChange={(e) => {
                    // A text that is still being composed (an Asian keyboard)
                    // must not be rewritten under the person's hands.
                    const composing = (e.nativeEvent as InputEvent).isComposing;
                    setJoinCode(composing ? e.target.value : formatRoomCode(normaliseRoomCode(e.target.value)));
                  }}
                  onCompositionEnd={(e) => setJoinCode(formatRoomCode(normaliseRoomCode(e.currentTarget.value)))}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing && canJoin) joinMut.mutate(typedCode);
                  }}
                  placeholder={CODE_EXAMPLE}
                  aria-label={t("lan-transfer.label.enterTheCodeFromTheOtherDevice")}
                  dir="ltr"
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  className="ltr-value flex-1 rounded-lg border px-3 py-2 font-mono text-sm"
                  style={{ borderColor: "var(--color-border)", background: "var(--color-bg)" }}
                />
                <button
                  onClick={() => joinMut.mutate(typedCode)}
                  disabled={!canJoin}
                  className="rounded-lg px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)] disabled:opacity-50"
                  style={{ background: "var(--color-primary)" }}
                >
                  {joinMut.isPending ? t("lan-transfer.status.joining") : t("lan-transfer.action.join")}
                </button>
              </div>
            </div>

            <div className="rounded-xl border p-5" style={{ borderColor: "var(--color-border)" }}>
              <p className="mb-2 text-sm font-semibold">{t("lan-transfer.label.howItWorks")}</p>
              <ul className="space-y-1 text-xs text-[var(--color-text-muted)]">
                {HOW_IT_WORKS.map((key) => <li key={key}>{t(key)}</li>)}
              </ul>
            </div>
          </div>
        )}

        {mode === "hosting" && (
          <div className="space-y-4">
            <div className="rounded-xl border p-6 text-center" style={{ borderColor: "var(--color-border)" }}>
              {/* A code lets one device in. After that it opens nothing. */}
              {connection === "waiting" && (
                <>
                  <p className="mb-2 text-sm text-[var(--color-text-secondary)]">
                    {t("lan-transfer.label.shareThisCodeWithTheOtherDevice")}
                  </p>
                  <div className="mb-3 flex items-center justify-center gap-3">
                    <span dir="ltr" className="whitespace-nowrap text-4xl font-bold tracking-[0.2em] font-mono">{formatRoomCode(roomCode)}</span>
                    <button
                      onClick={copyCode}
                      aria-label={t("lan-transfer.accessibility.copyCode")}
                      className="rounded-lg border p-2 hover:bg-[var(--color-bg-secondary)]"
                      style={{ borderColor: "var(--color-border)" }}
                    >
                      {copied ? <Check size={16} className="text-[var(--color-primary-text)]" /> : <Copy size={16} />}
                    </button>
                  </div>
                </>
              )}
              <ConnectionLine connection={connection} />
            </div>
            {panel}
            <button
              onClick={leave}
              className="w-full rounded-lg border px-4 py-2 text-sm hover:bg-[var(--color-bg-secondary)]"
              style={{ borderColor: "var(--color-border)" }}
            >
              {connection === "connected" ? t("lan-transfer.action.disconnect") : connection === "ended" ? t("common.close") : t("common.cancel")}
            </button>
          </div>
        )}

        {mode === "joining" && (
          <div className="space-y-4">
            <div className="rounded-xl border p-6 text-center" style={{ borderColor: "var(--color-border)" }}>
              <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-[var(--color-primary)]/10">
                <MonitorSmartphone size={24} className="text-[var(--color-primary-text)]" />
              </div>
              <ConnectionLine connection={connection} />
            </div>
            {panel}
            <button
              onClick={leave}
              className="w-full rounded-lg border px-4 py-2 text-sm hover:bg-[var(--color-bg-secondary)]"
              style={{ borderColor: "var(--color-border)" }}
            >
              {connection === "ended" ? t("common.close") : t("lan-transfer.action.disconnect")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function ConnectionLine({ connection }: { connection: "waiting" | "connected" | "ended" }) {
  const t = useT();
  if (connection === "connected") {
    return (
      <div className="flex items-center justify-center gap-2 text-sm text-[var(--color-primary-text)]">
        <MonitorSmartphone size={16} />
        {t("lan-transfer.label.deviceConnected")}
      </div>
    );
  }
  if (connection === "ended") {
    return (
      <div className="flex items-center justify-center gap-2 text-sm text-[var(--color-text-secondary)]">
        <Unplug size={16} />
        {t("lan-transfer.error.theOtherDeviceIsNotConnected")}
      </div>
    );
  }
  return (
    <div className="flex items-center justify-center gap-2 text-sm text-[var(--color-text-muted)]">
      <Loader2 size={14} className="animate-spin" />
      {t("lan-transfer.status.waitingForTheOtherDeviceToJoin")}
    </div>
  );
}

// Both live outside the page component on purpose: a component made inside it
// is a new one on every render, and the file picker of the old one would be
// thrown away while it is open.
function TransferPanel({ connected, sends, receiving, received, onFiles, onDropped }: {
  connected: boolean;
  sends: SendRow[];
  receiving: ReceivingFile | null;
  received: ReceivedFile[];
  onFiles: (files: File[]) => void;
  onDropped: (data: DataTransfer) => void;
}) {
  const t = useT();
  const ownDir = useAutoDir();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [dragOver, setDragOver] = useState(false);
  if (!connected && !sends.length && !received.length) return null;
  return (
    <div className="space-y-3">
      {connected && (
        // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- drop zone is a pointer target; the Select files button inside is the keyboard path
        <div
          onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            onDropped(e.dataTransfer);
          }}
          onClick={() => fileInputRef.current?.click()}
          className="cursor-pointer rounded-xl border border-dashed p-6 text-center transition-colors"
          style={{
            borderColor: dragOver ? "var(--color-primary)" : "var(--color-border)",
            background: dragOver ? "var(--color-bg-secondary)" : "transparent",
          }}
        >
          <Upload size={22} className="mx-auto mb-2 text-[var(--color-text-muted)]" />
          <p className="text-sm font-medium">{t("lan-transfer.label.dropFilesToSend")}</p>
          <p className="text-xs text-[var(--color-text-muted)]">{t("lan-transfer.label.orClickToChooseThem")}</p>
          {/* The zone itself is a mouse target; this is the keyboard and screen reader path to the picker. */}
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); fileInputRef.current?.click(); }}
            className="mx-auto mt-3 flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors hover:bg-[var(--color-bg-secondary)]"
            style={{ borderColor: "var(--color-border)" }}
          >
            <FilePlus size={13} aria-hidden />
            {t("upload.action.selectFiles")}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => {
              const files = [...(e.target.files ?? [])];
              e.target.value = "";
              if (files.length) onFiles(files);
            }}
          />
        </div>
      )}

      {sends.length > 0 && (
        <ul className="max-h-60 divide-y overflow-y-auto rounded-xl border" style={{ borderColor: "var(--color-border)" }}>
          {sends.map((row) => (
            <li key={row.key} className="p-4" style={{ borderColor: "var(--color-border)" }}>
              <div className="flex items-center justify-between gap-3 text-xs">
                <span dir={ownDir} className="min-w-0 truncate font-medium">{row.name}</span>
                <span className="flex shrink-0 items-center gap-1 text-[var(--color-text-muted)]">
                  {row.state === "waiting" ? t("common.status.waiting")
                    : row.state === "sent" ? <><Check size={13} className="text-[var(--color-primary-text)]" aria-hidden />{t("support-chat.status.sent")}</>
                    : row.state === "failed" ? <AlertCircle size={13} className="text-[var(--color-danger)]" aria-hidden />
                    : t("lan-transfer.label.sentOfTotal", { sent: formatBytes(row.sent), total: formatBytes(row.total) })}
                </span>
              </div>
              {row.state === "sending" && <Bar name={row.name} done={row.sent} total={row.total} />}
              {row.problem && <p className="mt-1 break-words text-xs text-[var(--color-danger)]">{row.problem}</p>}
            </li>
          ))}
        </ul>
      )}

      {receiving && (
        <div className="rounded-xl border p-4" style={{ borderColor: "var(--color-border)" }}>
          <div className="flex items-center justify-between gap-3 text-xs">
            <span dir={ownDir} className="min-w-0 truncate font-medium">{receiving.name}</span>
            <span className="shrink-0 text-[var(--color-text-muted)]">{formatBytes(receiving.total)}</span>
          </div>
          <Bar name={receiving.name} done={receiving.received} total={receiving.total} />
        </div>
      )}

      {received.length > 0 && (
        <div className="rounded-xl border p-4" style={{ borderColor: "var(--color-border)" }}>
          <p className="mb-2 text-xs font-semibold text-[var(--color-text-secondary)]">{t("lan-transfer.label.received")}</p>
          <ul className="max-h-60 space-y-1 overflow-y-auto">
            {received.map((f, i) => (
              <li key={i} className="flex items-center gap-2 text-xs">
                <FileCheck2 size={14} className="shrink-0 text-[var(--color-primary-text)]" />
                <span dir={ownDir} className="truncate font-medium">{f.name}</span>
                <span dir="ltr" className="ltr-value truncate text-[var(--color-text-muted)]">{f.path}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function Bar({ name, done, total }: { name: string; done: number; total: number }) {
  const percent = total ? Math.min(100, Math.floor((done / total) * 100)) : 0;
  return (
    <div role="progressbar" aria-label={name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--color-bg-secondary)]">
      <div className="h-full rounded-full transition-[width]" style={{ width: `${percent}%`, background: "var(--color-primary)" }} />
    </div>
  );
}
