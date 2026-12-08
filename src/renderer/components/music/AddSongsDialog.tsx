/**
 * Add songs: a search over the workspace's audio (the Music library) with
 * tick boxes, and one button that adds the ticked songs as pointers. Nothing
 * is moved or copied. Songs already in the list are marked and cannot be
 * ticked, and the songs go in the order they were ticked. Ported from
 * apps/web/src/components/music/add-songs-dialog.tsx.
 *
 * With `onPicked` the ticked songs go back to the caller instead (the New
 * album form, whose album does not exist yet).
 */
import { useEffect, useRef, useState } from "react";
import { Check, Loader2, Music, Search } from "lucide-react";
import { toast } from "sonner";
import { Modal } from "@/components/files/Modal";
import { useT } from "@/lib/i18n";
import { ListFullError, type LibrarySong } from "@/lib/music-api";
import { useAddMusicItems, useMusicLibrary } from "@/lib/use-music";
import { BTN_OUTLINE, BTN_PRIMARY, FIELD, MusicEmpty, RowSkeletons } from "./ui";
import { songTitleOf } from "./queue-tracks";
import { songTime } from "./format";

export interface AddSongsDialogProps {
  /** The list to add to. Not needed when `onPicked` takes the songs instead. */
  listId?: string;
  /** Hand the ticked songs (in tick order) to the caller instead of adding them. */
  onPicked?: (songs: LibrarySong[]) => void;
  /** Songs already in the list. */
  existingIds: ReadonlySet<string>;
  onClose: () => void;
}

export function AddSongsDialog({ listId, onPicked, existingIds, onClose }: AddSongsDialogProps) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [q, setQ] = useState("");
  // Tick order is the order the songs go in.
  const [selected, setSelected] = useState<string[]>([]);
  const add = useAddMusicItems();
  // Every song ticked so far, so a tick survives a new search.
  const seen = useRef(new Map<string, LibrarySong>());

  useEffect(() => {
    const id = setTimeout(() => setQ(query.trim()), 250);
    return () => clearTimeout(id);
  }, [query]);

  const lib = useMusicLibrary({ view: "songs", ...(q ? { q } : {}), limit: 200 });
  const songs = (lib.data?.items ?? []) as LibrarySong[];

  const toggle = (song: LibrarySong) => {
    if (existingIds.has(song.file_id)) return;
    seen.current.set(song.file_id, song);
    setSelected((prev) => (prev.includes(song.file_id) ? prev.filter((x) => x !== song.file_id) : [...prev, song.file_id]));
  };

  const close = () => { if (!add.isPending) onClose(); };

  const onAdd = () => {
    const ids = selected.filter((id) => !existingIds.has(id));
    if (ids.length === 0) return;
    if (onPicked || !listId) {
      onPicked?.(ids.map((id) => seen.current.get(id)).filter((s): s is LibrarySong => !!s));
      onClose();
      return;
    }
    add.mutate({ id: listId, fileIds: ids }, {
      onSuccess: () => { toast.success(t("music.status.addedCountSongs", { count: ids.length })); onClose(); },
      onError: (err) => toast.error(err instanceof ListFullError ? t("music.error.playlistIsFull") : t("common.error.somethingWentWrong")),
    });
  };

  return (
    <Modal onClose={close} maxWidth={576} labelledBy="music-add-songs-title">
      <div className="flex max-h-[75vh] flex-col gap-3" data-testid="add-songs-dialog">
        <h2 id="music-add-songs-title" className="text-lg font-semibold">{t("music.heading.addSongs")}</h2>
        <div className="relative">
          <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-[var(--color-text-muted)]" aria-hidden="true" />
          <input
            autoFocus
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("music.placeholder.searchYourSongs")}
            aria-label={t("music.placeholder.searchYourSongs")}
            className={`${FIELD} ps-9`}
            style={{ borderColor: "var(--color-border)" }}
            dir="auto"
            data-testid="add-songs-search"
          />
        </div>
        <p className="text-xs font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">{t("music.label.audioInFiles")}</p>
        <div className="-mx-1 min-h-48 flex-1 overflow-y-auto px-1">
          {lib.isLoading ? (
            <RowSkeletons />
          ) : songs.length === 0 ? (
            <MusicEmpty icon={Music} title={t("music.empty.noSongsFound")} />
          ) : (
            <ul className="flex flex-col" data-testid="add-songs-list">
              {songs.map((s) => {
                const inList = existingIds.has(s.file_id);
                const on = selected.includes(s.file_id);
                return (
                  <li key={s.file_id}>
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={on || inList}
                      disabled={inList}
                      data-song={s.file_id}
                      onClick={() => toggle(s)}
                      className="flex w-full items-center gap-3 rounded-lg px-2 py-1.5 text-start text-sm hover:bg-black/5 focus-visible:outline-2 focus-visible:outline-[var(--color-primary)] disabled:opacity-60"
                    >
                      <span
                        className={`flex size-5 shrink-0 items-center justify-center rounded border ${on || inList ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-[var(--color-primary-fg)]" : ""}`}
                        style={on || inList ? undefined : { borderColor: "var(--color-border)" }}
                      >
                        {(on || inList) && <Check className="size-3.5" aria-hidden="true" />}
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate font-medium" dir="auto">{songTitleOf(s)}</span>
                        {s.artist && <span className="truncate text-xs text-[var(--color-text-secondary)]" dir="auto">{s.artist}</span>}
                      </span>
                      {inList && <span className="text-xs text-[var(--color-text-muted)]">{t("music.label.inPlaylist")}</span>}
                      <span className="text-xs tabular-nums text-[var(--color-text-muted)]">{songTime(s.duration_ms)}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {!lib.isLoading && songs.length > 0 && (lib.data?.total ?? 0) > songs.length && (
            <p className="px-2 pt-3 text-xs text-[var(--color-text-muted)]" data-testid="add-songs-truncated">{t("music.label.showingFirstCountSongs", { count: songs.length })}</p>
          )}
        </div>
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" className={BTN_OUTLINE} style={{ borderColor: "var(--color-border)" }} onClick={close} disabled={add.isPending}>
            {t("common.cancel")}
          </button>
          <button type="button" className={BTN_PRIMARY} onClick={onAdd} disabled={selected.length === 0 || add.isPending} data-action="confirm-add-songs">
            {add.isPending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
            {t("music.action.addCountSongs", { count: selected.length })}
          </button>
        </div>
      </div>
    </Modal>
  );
}
