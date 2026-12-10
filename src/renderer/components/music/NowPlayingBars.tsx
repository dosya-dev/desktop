import { useMusicPlayer } from "@/stores/music-player";
import { useT } from "@/lib/i18n";

export type NowPlayingState = "playing" | "paused" | null;

/**
 * What the player is doing, as one primitive: a song loaded and sounding,
 * loaded and paused, or nothing loaded. A string, not the store slice, so a
 * subscriber re-renders only when that flips - never on the position updates
 * the player writes several times a second.
 */
export function useNowPlayingState(): NowPlayingState {
  return useMusicPlayer((s) => (s.queue[s.index] ? (s.playing ? "playing" : "paused") : null));
}

/**
 * The tiny equaliser beside Music in the sidebar (and beside Files while the
 * tree is shut): three thin bars in the primary colour bouncing while a song
 * plays, standing still and muted while it is paused, absent when nothing is
 * loaded. It subscribes to the player itself, so the sidebar around it never
 * re-renders for playback.
 *
 * The bars are decoration (aria-hidden); a screen reader hears "Playing" on
 * the row instead. The motion lives in styles/index.css (.now-playing-bar) and
 * only runs under prefers-reduced-motion: no-preference and without the
 * resource budget's reduced effects - otherwise the bars stand at their mixed
 * resting heights, still in the playing colour.
 */
export function NowPlayingBars({ className = "" }: { className?: string }) {
  const t = useT();
  const state = useNowPlayingState();
  if (!state) return null;
  const tone = state === "playing" ? "bg-[var(--color-primary-text)]" : "bg-[var(--color-text-muted)] opacity-60";
  return (
    <span data-testid="now-playing-bars" data-state={state} className={`now-playing inline-flex shrink-0 ${className}`}>
      <span aria-hidden="true" className="flex h-3 items-end gap-0.5">
        <span className={`now-playing-bar h-full w-0.5 rounded-full ${tone}`} />
        <span className={`now-playing-bar h-full w-0.5 rounded-full ${tone}`} />
        <span className={`now-playing-bar h-full w-0.5 rounded-full ${tone}`} />
      </span>
      {state === "playing" && <span className="sr-only">{t("music.accessibility.currentlyPlaying")}</span>}
    </span>
  );
}
