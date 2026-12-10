/**
 * The Music player bar, along the bottom of the app shell whenever the queue
 * holds a song, on every page (the Desktop app · Listen now board): the cover,
 * title and artist; previous, play/pause and next with a seek bar; the
 * "This Mac" chip (no device handoff: a label, not a menu); volume; and the
 * mini-player button, shown once the bridge can open one (Task B5).
 *
 * Playback lives in the music-player store, so the bar is only a view of it.
 * The cover is the song's thumbnail with `noraw=1` (ListCover), never /raw.
 *
 * Music closed to this member (switched off, the role lost access_music)
 * while songs are queued: everything queued is Music, so the player stops.
 */
import { useEffect } from "react";
import { Laptop, Pause, PictureInPicture2, Play, SkipBack, SkipForward, Volume2, VolumeX } from "lucide-react";
import { mmss } from "@dosya-dev/audio-player";
import { useT } from "@/lib/i18n";
import { useMusicState } from "@/lib/use-music-enabled";
import { useMusicPlayer, type QueueTrack } from "@/stores/music-player";
import { ListCover } from "./ListCover";

const ICON_BTN =
  "inline-flex size-9 shrink-0 items-center justify-center rounded-full text-[var(--color-text)] transition-colors hover:bg-[var(--color-bg-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]";

type MiniBridge = { openMiniPlayer?: () => void };

export function PlayerBar() {
  const track = useMusicPlayer((s) => s.queue[s.index] ?? null);
  const music = useMusicState();
  useEffect(() => {
    if (music === "off" && useMusicPlayer.getState().queue.length > 0) useMusicPlayer.getState().clear();
  }, [music, track]);
  if (!track) return null;
  return <PlayerBarInner track={track} />;
}

function PlayerBarInner({ track }: { track: QueueTrack }) {
  const t = useT();
  const playing = useMusicPlayer((s) => s.playing);
  const volume = useMusicPlayer((s) => s.volume);
  const muted = useMusicPlayer((s) => s.muted);
  const player = useMusicPlayer.getState;
  const effectiveVolume = muted ? 0 : volume;
  const openMini = (window.electronAPI as unknown as MiniBridge | undefined)?.openMiniPlayer;

  return (
    <div
      data-player-bar
      role="region"
      aria-label={t("music.label.player")}
      // The app's own surface and ink, so the bar follows the theme and the mode.
      className="grid shrink-0 grid-cols-[minmax(0,1fr)_minmax(0,2fr)_minmax(0,1fr)] items-center gap-5 border-t bg-[var(--color-bg)] px-5 py-3 text-[var(--color-text)]"
      style={{ borderColor: "var(--color-border)" }}
    >
      <div className="flex min-w-0 items-center gap-3">
        <span className="block size-[50px] shrink-0 overflow-hidden rounded-lg">
          <ListCover key={track.fileId} fileIds={[track.fileId]} size="fill" kind="album" />
        </span>
        <span className="flex min-w-0 flex-col">
          <span dir="auto" className="truncate text-sm font-semibold" data-testid="player-title">{track.title}</span>
          {track.artist && <span dir="auto" className="truncate text-xs text-[var(--color-text-muted)]">{track.artist}</span>}
        </span>
      </div>

      <div className="flex min-w-0 flex-col items-center gap-1.5">
        <div className="flex items-center gap-4">
          <button type="button" onClick={() => player().prev()} aria-label={t("common.accessibility.previousTrack")} className={ICON_BTN}>
            <SkipBack className="size-[18px] fill-current rtl:-scale-x-100" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => player().toggle()}
            aria-label={playing ? t("common.accessibility.pause") : t("common.accessibility.play")}
            data-testid="player-toggle"
            className="inline-flex size-10 items-center justify-center rounded-full bg-[var(--color-primary)] text-[var(--color-primary-fg)] transition-transform hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)] motion-reduce:hover:scale-100"
          >
            {playing ? <Pause className="size-4 fill-current" aria-hidden="true" /> : <Play className="size-4 fill-current rtl:-scale-x-100" aria-hidden="true" />}
          </button>
          <button type="button" onClick={() => player().next()} aria-label={t("common.accessibility.nextTrack")} className={ICON_BTN}>
            <SkipForward className="size-[18px] fill-current rtl:-scale-x-100" aria-hidden="true" />
          </button>
        </div>
        <BarProgress />
      </div>

      <div className="flex min-w-0 items-center justify-end gap-3">
        <span
          title={t("music.tooltip.playingOnThisMac")}
          className="inline-flex h-[30px] items-center gap-1.5 whitespace-nowrap rounded-full bg-[var(--color-primary)] px-2.5 text-xs font-medium text-[var(--color-primary-fg)]"
          data-testid="player-device"
        >
          <Laptop className="size-3.5" aria-hidden="true" />
          {t("music.label.thisMac")}
        </span>
        <span className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => player().toggleMute()}
            aria-label={muted ? t("common.accessibility.unmute") : t("common.accessibility.mute")}
            className={ICON_BTN}
          >
            {effectiveVolume === 0 ? <VolumeX className="size-4" aria-hidden="true" /> : <Volume2 className="size-4 rtl:-scale-x-100" aria-hidden="true" />}
          </button>
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={effectiveVolume}
            onChange={(e) => player().setVolume(Number(e.target.value))}
            aria-label={t("common.accessibility.volume")}
            className="h-1 w-20 cursor-pointer accent-[var(--color-primary)]"
          />
        </span>
        {typeof openMini === "function" && (
          <button
            type="button"
            onClick={() => openMini()}
            aria-label={t("music.accessibility.openMiniPlayer")}
            title={t("music.accessibility.openMiniPlayer")}
            data-testid="open-mini-player"
            className="inline-flex size-8 items-center justify-center rounded-lg bg-[var(--color-bg-secondary)] transition-colors hover:bg-[var(--color-bg-tertiary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]"
          >
            <PictureInPicture2 className="size-[15px]" aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}

/** The seek bar and times: the only part of the bar that redraws on every position tick. */
function BarProgress() {
  const t = useT();
  const position = useMusicPlayer((s) => s.position);
  const duration = useMusicPlayer((s) => s.duration);
  const shown = duration > 0 ? Math.min(position, duration) : position;
  return (
    <div className="flex w-full max-w-[520px] items-center gap-2.5 text-[11px] tabular-nums text-[var(--color-text-muted)]">
      <span className="w-10 text-end">{mmss(shown)}</span>
      <input
        type="range"
        min={0}
        max={duration > 0 ? duration : 0}
        step={0.1}
        value={shown}
        disabled={duration <= 0}
        onChange={(e) => useMusicPlayer.getState().seek(Number(e.target.value))}
        aria-label={t("common.accessibility.seek")}
        aria-valuetext={t("music.accessibility.positionOfDuration", { position: mmss(shown), duration: mmss(duration) })}
        data-testid="player-seek"
        className="h-1 flex-1 cursor-pointer accent-[var(--color-primary)] disabled:cursor-default"
      />
      <span className="w-10">{duration > 0 ? mmss(duration) : "--:--"}</span>
    </div>
  );
}
