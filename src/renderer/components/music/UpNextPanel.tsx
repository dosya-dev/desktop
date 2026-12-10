/**
 * Up next, beside the song table on a list page (Desktop app · Playlist
 * board): the songs the player will play after the current one, read from
 * the player's queue (shuffled order when shuffle is on). A row jumps the
 * player to that song.
 */
import { ListOrdered } from "lucide-react";
import { useT } from "@/lib/i18n";
import { useMusicPlayer } from "@/stores/music-player";
import { ListCover } from "./ListCover";
import { songTime } from "./format";
import { MusicEmpty } from "./ui";

/** How many upcoming songs the panel lists. */
export const UP_NEXT_MAX = 50;

export function UpNextPanel() {
  const t = useT();
  const queue = useMusicPlayer((s) => s.queue);
  const index = useMusicPlayer((s) => s.index);
  const upcoming = queue.slice(index + 1, index + 1 + UP_NEXT_MAX);

  return (
    <aside
      aria-labelledby="music-up-next"
      className="flex flex-col gap-3 rounded-2xl border p-4"
      style={{ borderColor: "var(--color-border)" }}
      data-testid="up-next"
    >
      <h2 id="music-up-next" className="text-sm font-semibold">{t("music.label.upNext")}</h2>
      {upcoming.length === 0 ? (
        <MusicEmpty size="compact" icon={ListOrdered} title={t("music.empty.nothingUpNext")} description={t("music.description.playASongAndTheRestOfTheListQueuesHere")} />
      ) : (
        <ol className="-mx-2 flex flex-col">
          {upcoming.map((track, i) => (
            <li key={`${track.fileId}:${index + 1 + i}`}>
              <button
                type="button"
                data-up-next={track.fileId}
                onClick={() => useMusicPlayer.getState().playAt(index + 1 + i)}
                className="flex w-full items-center gap-3 rounded-lg px-2 py-1.5 text-start hover:bg-[var(--color-bg-secondary)] focus-visible:outline-2 focus-visible:outline-[var(--color-primary)]"
              >
                {/* Named by its own text after a hidden verb (WCAG 2.5.3, label in name). */}
                <span className="sr-only">{t("common.accessibility.play")} </span>
                <ListCover fileIds={[track.fileId]} size="row" kind="album" />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-sm font-medium" dir="auto">{track.title}</span>
                  {track.artist && <span className="truncate text-xs text-[var(--color-text-secondary)]" dir="auto">{track.artist}</span>}
                </span>
                <span className="text-xs tabular-nums text-[var(--color-text-muted)]">{songTime(track.durationMs)}</span>
              </button>
            </li>
          ))}
        </ol>
      )}
    </aside>
  );
}
