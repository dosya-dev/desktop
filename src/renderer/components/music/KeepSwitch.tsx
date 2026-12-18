/**
 * "Keep on this Mac" on a playlist or album page: the switch, and under it
 * "N of M kept · size" with Retry when some songs could not be kept.
 *
 * On keeps every song of the list (main downloads them, three at a time,
 * src/main/music-cache.ts) and the line counts up while it runs. Off removes
 * the list's songs, except those another kept list still has. While on, the
 * page re-syncs the list when it opens and when its songs change: new songs
 * are kept, removed ones let go, and a song replaced by a newer version is
 * downloaded again.
 *
 * The count is always what is on disk: a keep that stopped halfway (no
 * space, no connection) shows "31 of 42 kept" and Retry, never "kept".
 *
 * Music items carry no file version, so `version` is sent as null and main
 * reads it from the file's metadata (see music-cache.ts).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { songTitle } from "@/components/music/SongTable";
import { formatBytes } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { deviceKind, type DeviceKind } from "@/lib/device-kind";
import type { MessageKey } from "../../../i18n/keys";
import type { MusicItem } from "@/lib/music-api";
import { canKeep, keepSongs, keptLists, keptStatus, onKeptChange, unkeepSongs, type KeepResult, type KeptMap } from "@/lib/music-keep";

/** "Keep on this Mac" as the platform says it (Mac, PC, computer). */
export const KEEP_ON_THIS_DEVICE: Record<DeviceKind, MessageKey> = {
  mac: "music.label.keepOnThisMac",
  pc: "music.label.keepOnThisPc",
  computer: "music.label.keepOnThisComputer",
};

/** How often the count refreshes while songs download. */
const POLL_MS = 1000;
/** Which songs, not their order: a reorder is not a reason to sync. */
const setKey = (list: string[]) => [...list].sort().join(",");

export function KeepSwitch({ listId, ws, items, ready }: { listId: string; ws: string; items: MusicItem[]; ready: boolean }) {
  const t = useT();
  const available = canKeep();
  const [on, setOn] = useState<boolean | null>(null);
  const [kept, setKept] = useState<KeptMap>({});
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(0);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const ids = useMemo(() => items.map((i) => i.file_id), [items]);
  const idsKey = setKey(ids);
  const idsRef = useRef(ids);
  idsRef.current = ids;
  const itemsRef = useRef(items);
  itemsRef.current = items;

  const refresh = useCallback(async () => {
    try {
      const map = await keptStatus(idsRef.current);
      if (live.current) setKept(map);
    } catch { /* keep the last count */ }
  }, []);

  // Whether this list is kept, once.
  useEffect(() => {
    if (!available) { setOn(false); return; }
    keptLists().then((l) => { if (live.current) { wantOn.current = l.includes(listId); setOn(wantOn.current); } }, () => { if (live.current) setOn(false); });
  }, [available, listId]);

  useEffect(() => { if (available) void refresh(); }, [available, idsKey, refresh]);
  useEffect(() => onKeptChange(() => { void refresh(); }), [refresh]);

  // The count climbs while songs download.
  useEffect(() => {
    if (!busy) return;
    const id = setInterval(() => { void refresh(); }, POLL_MS);
    return () => clearInterval(id);
  }, [busy, refresh]);

  const running = useRef(false);
  const synced = useRef<string | null>(null);
  /** What the member last chose; a run that ends checks it, so off-then-on mid-keep still ends kept. */
  const wantOn = useRef(false);
  /** Turned on again while a run was still going: that run's list was dropped by the off, so run once more. */
  const again = useRef(false);
  const run = useCallback(async (announce: boolean) => {
    if (running.current) { again.current = true; return; }
    running.current = true;
    again.current = false;
    synced.current = setKey(idsRef.current);
    setBusy(true);
    let r: KeepResult;
    try {
      r = await keepSongs(itemsRef.current.map((i) => ({
        fileId: i.file_id,
        version: null,
        ext: i.extension,
        name: i.name,
        title: songTitle(i),
        artist: i.meta?.artist ?? null,
        durationMs: i.meta?.duration_ms ?? null,
        workspaceId: ws || null,
      })), listId);
    } catch {
      r = { kept: 0, failed: itemsRef.current.length, errors: ["network"] };
    } finally {
      running.current = false;
    }
    if (!live.current) return;
    setBusy(false);
    const rerun = again.current;
    again.current = false;
    // Turned off while it ran (and maybe on again): report nothing, but keep the list if it is on now.
    if (r.errors.includes("cancelled") || rerun) {
      setFailed(0);
      if (wantOn.current) void run(announce);
      return;
    }
    setFailed(r.failed);
    if (r.failed > 0 && announce) {
      const why = r.errors.includes("disk_full") ? ` ${t("music.error.thisMacIsOutOfSpace")}` : "";
      toast.error(`${t("music.status.countSongsNotKept", { count: r.failed })}${why}`);
    }
    // Songs changed while it ran: catch up.
    if (synced.current !== setKey(idsRef.current)) void run(false);
  }, [listId, ws, t]);

  // While on: keep the list in step when the page opens and when its songs change.
  useEffect(() => {
    if (on !== true || !ready || running.current) return;
    if (synced.current === idsKey) return;
    void run(false);
  }, [on, ready, idsKey, run]);

  const toggle = () => {
    if (on === null) return;
    if (on) {
      wantOn.current = false;
      setOn(false);
      setFailed(0);
      synced.current = null;
      void unkeepSongs(idsRef.current, listId).catch(() => toast.error(t("common.error.somethingWentWrong")));
    } else {
      wantOn.current = true;
      setOn(true);
      void run(true);
    }
  };

  const keptIds = ids.filter((id) => kept[id]);
  const bytes = keptIds.reduce((n, id) => n + (kept[id]?.bytes ?? 0), 0);
  const showLine = available && (on === true || keptIds.length > 0) && ids.length > 0;

  return (
    <span className="ms-auto flex flex-col items-end gap-1" data-testid="keep-control">
      <span className="flex items-center gap-2">
        <span id="music-keep-label" className="text-sm text-[var(--color-text-secondary)]">{t(KEEP_ON_THIS_DEVICE[deviceKind()])}</span>
        <button
          type="button"
          role="switch"
          aria-checked={on === true}
          aria-labelledby="music-keep-label"
          aria-describedby={showLine ? "music-keep-status" : undefined}
          disabled={!available || on === null}
          onClick={toggle}
          data-testid="keep-switch"
          className={`relative h-6 w-[42px] shrink-0 rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-primary)] disabled:opacity-50 ${on ? "bg-[var(--color-primary)]" : "bg-[var(--color-input-border)]"}`}
        >
          <span className={`absolute top-[3px] size-[18px] rounded-full bg-[var(--color-bg)] shadow transition-[inset-inline-start] ${on ? "start-[21px]" : "start-[3px]"}`} />
        </button>
      </span>
      {showLine && (
        <span className="flex items-center gap-2 text-xs text-[var(--color-text-muted)] tabular-nums" aria-live="polite">
          {busy && <Loader2 className="size-3 animate-spin" aria-hidden="true" />}
          <span id="music-keep-status" data-testid="keep-status" dir="auto">
            {t("music.label.keptOfTotalSize", { kept: keptIds.length, total: ids.length, size: formatBytes(bytes) })}
          </span>
          {on && !busy && failed > 0 && (
            <button type="button" className="font-medium text-[var(--color-primary)] hover:underline focus-visible:outline-2 focus-visible:outline-[var(--color-primary)]" onClick={() => { void run(true); }} data-action="keep-retry">
              {t("common.retry")}
            </button>
          )}
        </span>
      )}
    </span>
  );
}
