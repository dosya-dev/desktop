/**
 * Music > On this Mac (/music/offline): the songs of this workspace kept on
 * this Mac by "Keep on this Mac" on a playlist or album, newest first. They
 * play from disk (the player's resolveSrc picks the dosya-media:// copy), so
 * this page works without a connection.
 *
 * "Remove all" deletes every kept song, turning Keep off on every list; its
 * confirm is titled "Are you sure?". Nothing is removed from dosya itself.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Laptop, Loader2, Play, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Modal } from "@/components/files/Modal";
import { SongTable } from "@/components/music/SongTable";
import { BTN_DANGER, BTN_OUTLINE, MusicEmpty, PAGE, RowSkeletons } from "@/components/music/ui";
import { formatBytes } from "@/lib/format";
import { ErrorState } from "@/components/ErrorState";
import { useT } from "@/lib/i18n";
import type { MusicItem } from "@/lib/music-api";
import { clearKept, keptSongs, onKeptChange, type KeptSong } from "@/lib/music-keep";
import { useWorkspace } from "@/lib/workspace-context";
import { deviceKind } from "@/lib/device-kind";
import { ON_THIS_DEVICE } from "./tabs";
import { useMusicPlayer, type QueueTrack } from "@/stores/music-player";

function toItem(s: KeptSong, position: number): MusicItem {
  return {
    file_id: s.fileId,
    position,
    added_by: "",
    added_at: s.keptAt,
    name: s.name,
    size_bytes: s.bytes,
    extension: s.ext,
    meta: { title: s.title || null, artist: s.artist, duration_ms: s.durationMs },
  };
}

function toTrack(s: KeptSong): QueueTrack {
  return {
    fileId: s.fileId,
    name: s.name,
    title: s.title || s.name.replace(/\.[^.]+$/, ""),
    artist: s.artist,
    durationMs: s.durationMs,
    listId: null,
    sizeBytes: s.bytes,
  };
}

export function OnThisMacPage() {
  const t = useT();
  const ws = useWorkspace().active?.id ?? "";
  const [all, setAll] = useState<KeptSong[] | null>(null);
  // The kept-songs index could not be read: not the same as nothing kept.
  const [failed, setFailed] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const currentFileId = useMusicPlayer((s) => s.queue[s.index]?.fileId ?? null);

  const load = useCallback(() => {
    let live = true;
    keptSongs().then(
      (songs) => { if (live) { setAll(songs); setFailed(false); } },
      () => { if (live) setFailed(true); },
    );
    return () => { live = false; };
  }, []);
  useEffect(() => {
    const stop = load();
    const off = onKeptChange(() => { load(); });
    return () => { stop(); off(); };
  }, [load]);

  // Songs kept before workspaces were recorded show everywhere; the rest only in their own workspace.
  const songs = useMemo(() => (all ?? []).filter((s) => !s.workspaceId || s.workspaceId === ws), [all, ws]);
  const items = useMemo(() => songs.map(toItem), [songs]);
  const bytes = songs.reduce((n, s) => n + s.bytes, 0);
  const playFrom = (index: number) => useMusicPlayer.getState().playQueue(songs.map(toTrack), index);

  const removeAll = async () => {
    setRemoving(true);
    try {
      await clearKept();
      setConfirming(false);
    } catch {
      toast.error(t("common.error.somethingWentWrong"));
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div className={PAGE} data-music-page="offline">
      <header className="flex flex-wrap items-end gap-4">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h1 className="text-3xl font-bold tracking-tight">{t(ON_THIS_DEVICE[deviceKind()])}</h1>
          {songs.length > 0 && (
            <p className="text-sm text-[var(--color-text-secondary)] tabular-nums" data-testid="offline-meta">
              {`${t("music.label.countSongs", { count: songs.length })} · ${formatBytes(bytes)}`}
            </p>
          )}
        </div>
        {songs.length > 0 && (
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="inline-flex size-11 items-center justify-center rounded-full bg-[var(--color-primary)] text-[var(--color-primary-fg)] transition-colors hover:bg-[var(--color-primary-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-primary)]"
              onClick={() => playFrom(0)}
              aria-label={t("music.action.play")}
              title={t("music.action.play")}
              data-action="play"
            >
              <Play className="size-5 fill-current rtl:-scale-x-100" aria-hidden="true" />
            </button>
            <button type="button" className={BTN_OUTLINE} style={{ borderColor: "var(--color-border)" }} onClick={() => setConfirming(true)} data-action="remove-all">
              <Trash2 className="size-4" aria-hidden="true" /> {t("music.action.removeAll")}
            </button>
          </div>
        )}
      </header>

      {failed ? (
        <ErrorState testId="offline-error" icon={Laptop} cards="rows" title={t("music.error.couldNotReadTheSongsKeptOnThisMac")} description={t("music.error.keptSongsAreStillOnThisMac")} onRetry={() => { load(); }} />
      ) : all === null ? (
        <RowSkeletons />
      ) : songs.length === 0 ? (
        <MusicEmpty icon={Laptop} title={t("music.empty.nothingKeptOnThisMac")} description={t("music.description.turnOnKeepToListenWithoutAConnection")} />
      ) : (
        <SongTable items={items} currentFileId={currentFileId} numbering="index" onPlay={playFrom} />
      )}

      {confirming && (
        <Modal onClose={() => { if (!removing) setConfirming(false); }} role="alertdialog" labelledBy="music-remove-all-title" describedBy="music-remove-all-desc">
          <div className="flex flex-col gap-4" data-testid="remove-all-dialog">
            <h2 id="music-remove-all-title" className="text-lg font-semibold">{t("common.heading.areYouSure")}</h2>
            <p id="music-remove-all-desc" className="text-sm text-[var(--color-text-secondary)]">
              {t("music.description.removeAllKeptSongs", { count: (all ?? []).length, size: formatBytes((all ?? []).reduce((n, s) => n + s.bytes, 0)) })}
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" className={BTN_OUTLINE} style={{ borderColor: "var(--color-border)" }} onClick={() => setConfirming(false)} disabled={removing}>
                {t("common.cancel")}
              </button>
              <button type="button" className={BTN_DANGER} onClick={() => { void removeAll(); }} disabled={removing} data-action="confirm-remove-all">
                {removing && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
                {t("music.action.removeAll")}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
