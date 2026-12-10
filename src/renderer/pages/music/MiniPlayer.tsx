/**
 * The mini player window (src/main/mini-player-window.ts loads the bundle at
 * `#/mini`; the Desktop app · Mini player board): the app theme, a big cover, the
 * title and artist with the favourite heart, the seek bar with times,
 * previous / play / next, and a button back to the full window.
 *
 * It plays nothing itself. The main window's renderer is the player; this
 * page shows the state main relays (onPlayerState) and sends commands back
 * (sendPlayerCommand). The window closes when the queue clears.
 *
 * The cover is the song's thumbnail with `noraw=1`, never /raw: this window
 * shares the main window's session, so the image request carries the same
 * sign-in.
 */
import { useEffect, useState } from "react";
import { Heart, Maximize2, Music, Pause, Play, SkipBack, SkipForward } from "lucide-react";
import { mmss } from "@dosya-dev/audio-player";
import { EmptyState } from "@/components/EmptyState";
import { useT } from "@/lib/i18n";
import { fileThumbUrl } from "@/lib/file-url";
import type { PlayerCommand, PlayerStateMsg } from "../../../main/player-messages";

const ICON_BTN =
  "titlebar-no-drag inline-flex size-10 shrink-0 items-center justify-center rounded-full text-[var(--color-text)] transition-colors hover:bg-[var(--color-bg-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]";

interface MiniBridge {
  onPlayerState?: (cb: (s: PlayerStateMsg) => void) => () => void;
  sendPlayerCommand?: (c: PlayerCommand) => void;
  showMainWindow?: () => void;
}

const bridge = () => window.electronAPI as unknown as MiniBridge | undefined;

export function MiniPlayer() {
  const t = useT();
  const [state, setState] = useState<PlayerStateMsg | null>(null);
  // While the member drags the seek bar, the bar follows the finger, not the relayed position.
  const [scrub, setScrub] = useState<number | null>(null);

  useEffect(() => bridge()?.onPlayerState?.((s) => setState(s)), []);
  useEffect(() => {
    document.title = t("music.label.miniPlayer");
  }, [t]);

  const send = (c: PlayerCommand) => bridge()?.sendPlayerCommand?.(c);
  const duration = state?.duration ?? 0;
  const position = scrub ?? (state ? (duration > 0 ? Math.min(state.position, duration) : state.position) : 0);
  const endScrub = () => {
    if (scrub !== null) send({ seek: scrub });
    setScrub(null);
  };

  return (
    <div
      data-mini-player
      role="region"
      aria-label={t("music.label.miniPlayer")}
      // The app's own surface and ink, so the window follows the theme and the mode.
      className="flex h-screen select-none flex-col bg-[var(--color-bg)] px-6 pb-6 text-[var(--color-text)]"
    >
      {/* The window has no title bar: this strip moves it (the traffic lights sit at its start). */}
      <div className="titlebar-drag flex h-11 shrink-0 items-center justify-end">
        <button
          type="button"
          onClick={() => bridge()?.showMainWindow?.()}
          aria-label={t("music.accessibility.backToFullWindow")}
          title={t("music.accessibility.backToFullWindow")}
          data-testid="mini-back-to-full"
          className="titlebar-no-drag inline-flex size-8 items-center justify-center rounded-lg bg-[var(--color-bg-secondary)] transition-colors hover:bg-[var(--color-bg-tertiary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]"
        >
          <Maximize2 className="size-[15px] rtl:-scale-x-100" aria-hidden="true" />
        </button>
      </div>

      {/* Before the first state arrives (or after the queue clears), say so instead of a blank cover. */}
      {!state ? (
        <EmptyState
          size="compact"
          icon={Music}
          cards="rows"
          title={t("music.empty.nothingPlaying")}
          body={t("music.description.playASongInDosyaAndItShowsUpHere")}
          className="!px-0"
          testId="mini-empty"
        />
      ) : (<>
      <div className="mx-auto aspect-square w-full max-w-[288px] shrink-0 overflow-hidden rounded-2xl bg-[var(--color-bg-tertiary)] shadow-2xl">
        <Cover key={state.coverFileId ?? "none"} fileId={state.coverFileId ?? null} />
      </div>

      <div className="mt-5 flex min-w-0 items-center gap-3">
        <div className="flex min-w-0 flex-1 flex-col">
          <span dir="auto" className="truncate text-base font-semibold" data-testid="mini-title">{state?.title ?? ""}</span>
          {state?.artist && <span dir="auto" className="truncate text-sm text-[var(--color-text-muted)]" data-testid="mini-artist">{state.artist}</span>}
        </div>
        {state && state.favourite !== undefined && (
          <button
            type="button"
            onClick={() => send("favourite")}
            aria-pressed={state.favourite}
            aria-label={state.favourite ? t("files.accessibility.removeFromFavourites") : t("files.label.addToFavourites")}
            title={state.favourite ? t("files.accessibility.removeFromFavourites") : t("files.label.addToFavourites")}
            data-testid="mini-favourite"
            className={ICON_BTN}
          >
            <Heart className={`size-5 ${state.favourite ? "fill-current text-[var(--color-danger)]" : ""}`} aria-hidden="true" />
          </button>
        )}
      </div>
      </>)}

      <div className="mt-4 flex flex-col gap-1">
        <input
          type="range"
          min={0}
          max={duration > 0 ? duration : 0}
          step={0.1}
          value={position}
          disabled={!state || duration <= 0}
          onChange={(e) => setScrub(Number(e.target.value))}
          onPointerUp={endScrub}
          onKeyUp={endScrub}
          onBlur={endScrub}
          aria-label={t("common.accessibility.seek")}
          aria-valuetext={t("music.accessibility.positionOfDuration", { position: mmss(position), duration: mmss(duration) })}
          data-testid="mini-seek"
          className="titlebar-no-drag h-1 w-full cursor-pointer accent-[var(--color-primary)] disabled:cursor-default"
        />
        <div className="flex justify-between text-[11px] tabular-nums text-[var(--color-text-muted)]">
          <span data-testid="mini-position">{mmss(position)}</span>
          <span data-testid="mini-duration">{duration > 0 ? mmss(duration) : "--:--"}</span>
        </div>
      </div>

      <div className="mt-auto flex items-center justify-center gap-6">
        <button type="button" onClick={() => send("prev")} disabled={!state} aria-label={t("common.accessibility.previousTrack")} className={ICON_BTN}>
          <SkipBack className="size-5 fill-current rtl:-scale-x-100" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={() => send("toggle")}
          disabled={!state}
          aria-label={state?.playing ? t("common.accessibility.pause") : t("common.accessibility.play")}
          data-testid="mini-toggle"
          className="titlebar-no-drag inline-flex size-14 items-center justify-center rounded-full bg-[var(--color-primary)] text-[var(--color-primary-fg)] transition-transform hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)] motion-reduce:hover:scale-100"
        >
          {state?.playing ? <Pause className="size-6 fill-current" aria-hidden="true" /> : <Play className="size-6 fill-current rtl:-scale-x-100" aria-hidden="true" />}
        </button>
        <button type="button" onClick={() => send("next")} disabled={!state} aria-label={t("common.accessibility.nextTrack")} className={ICON_BTN}>
          <SkipForward className="size-5 fill-current rtl:-scale-x-100" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

/** The song's thumbnail (noraw=1); a music note when there is none or it fails. */
function Cover({ fileId }: { fileId: string | null }) {
  const [failed, setFailed] = useState(false);
  if (!fileId || failed) {
    return (
      <div className="flex size-full items-center justify-center" data-cover="empty">
        <Music className="size-16 text-[var(--color-text-muted)]" aria-hidden="true" />
      </div>
    );
  }
  return (
    <img
      src={fileThumbUrl({ fileId, query: "noraw=1", size: 512 })}
      alt=""
      draggable={false}
      onError={() => setFailed(true)}
      className="size-full object-cover"
      data-testid="mini-cover"
    />
  );
}
