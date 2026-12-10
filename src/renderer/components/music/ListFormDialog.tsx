/**
 * New / edit a playlist (a name and an optional description) or a music
 * album (cover, title, artist, type, release date, genre, description and,
 * for a new album, its songs in the order they will play). Ported from
 * apps/web/src/components/music/{create-playlist-dialog,album-dialog}.tsx.
 *
 * Making an album: the album is created empty, its home folder is made, and
 * then the songs go in the background so the page can open the album at
 * once: picked files upload into the album's folder, and every song (from
 * Files or uploaded) is added in the order shown, even when a later upload
 * finishes first (lib/music-album-upload.ts). A chosen cover uploads to the
 * same folder and is saved as the album's cover.
 *
 * When the album was made but its folder could not be (a network blip), the
 * form stays open and Create tries again WITH THE SAME ALBUM: it never makes
 * a second one. Nothing touches React state after the dialog is gone.
 */
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ArrowDown, ArrowUp, ImagePlus, Loader2, Lock, Music, Plus, Trash2, Upload, X } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Modal } from "@/components/files/Modal";
import { isAudio, isImage } from "@/lib/file-type";
import { useT } from "@/lib/i18n";
import {
  createMusicList, ensureMusicHomeFolder, PartialCreateError, updateMusicList,
  type LibrarySong, type MusicAlbumType, type MusicList, type MusicListPatch,
} from "@/lib/music-api";
import { addAlbumSongs, uploadAlbumCover, type AlbumPick } from "@/lib/music-album-upload";
import { musicQueryKey } from "@/lib/use-music";
import { useWorkspace } from "@/lib/workspace-context";
import type { T } from "../../../i18n/translator";
import { AddSongsDialog } from "./AddSongsDialog";
import { ALBUM_TYPES } from "./ListCard";
import { ListCover } from "./ListCover";
import { moved } from "./SongTable";
import { songTitleOf, bareName } from "./queue-tracks";
import { BTN_OUTLINE, BTN_PRIMARY, FIELD } from "./ui";

export const TITLE_MAX = 120;
export const ARTIST_MAX = 120;
export const GENRE_MAX = 60;
export const DESCRIPTION_MAX = 2000;

/** The server's rule: YYYY-MM-DD and a day that exists. */
export function isRealDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

export interface ListFormDialogProps {
  kind: "playlist" | "album";
  /** The list being edited; absent makes a new one. */
  list?: MusicList;
  onClose: () => void;
  /** After a new list exists (the caller opens it). */
  onCreated?: (list: MusicList) => void;
}

export function ListFormDialog(props: ListFormDialogProps) {
  return props.kind === "album" ? <AlbumForm {...props} /> : <PlaylistForm {...props} />;
}

const fieldStyle = { borderColor: "var(--color-border)" };

function useWs(): string {
  return useWorkspace().active?.id ?? "";
}

/** Set false on unmount, so async work never navigates or sets state after the dialog is gone. */
function useMounted() {
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  return mounted;
}

function Footer({ pending, disabled, label, onCancel, testId }: { pending: boolean; disabled: boolean; label: string; onCancel: () => void; testId: string }) {
  const t = useT();
  return (
    <div className="flex justify-end gap-2 pt-1">
      <button type="button" className={BTN_OUTLINE} style={fieldStyle} onClick={onCancel} disabled={pending}>{t("common.cancel")}</button>
      <button type="submit" className={BTN_PRIMARY} disabled={disabled || pending} data-action={testId}>
        {pending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
        {label}
      </button>
    </div>
  );
}

// ── Playlist ───────────────────────────────────────────────

function PlaylistForm({ list, onClose, onCreated }: ListFormDialogProps) {
  const t = useT();
  const ws = useWs();
  const qc = useQueryClient();
  const mounted = useMounted();
  const [title, setTitle] = useState(list?.title ?? "");
  const [description, setDescription] = useState(list?.description ?? "");
  const [pending, setPending] = useState(false);

  const close = () => { if (!pending) onClose(); };

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const name = title.trim();
    if (!name || pending || !ws) return;
    const desc = description.trim();
    setPending(true);
    try {
      if (list) {
        await updateMusicList(ws, list.id, { title: name, description: desc || null });
        void qc.invalidateQueries({ queryKey: musicQueryKey(ws) });
        if (mounted.current) onClose();
        return;
      }
      let made: MusicList;
      try {
        made = await createMusicList(ws, { kind: "playlist", title: name, ...(desc ? { description: desc } : {}) });
      } catch (err) {
        if (!(err instanceof PartialCreateError)) throw err;
        toast.error(t("music.status.createdWithoutAllSongs"));
        made = err.list;
      }
      void qc.invalidateQueries({ queryKey: musicQueryKey(ws) });
      if (!mounted.current) return;
      onClose();
      onCreated?.(made);
    } catch {
      toast.error(t("common.error.somethingWentWrong"));
      if (mounted.current) setPending(false);
    }
  };

  return (
    <Modal onClose={close} labelledBy="music-playlist-form-title">
      <form onSubmit={onSubmit} className="flex flex-col gap-4" data-testid="playlist-form">
        <div className="flex flex-col gap-1">
          <h2 id="music-playlist-form-title" className="text-lg font-semibold">{list ? t("music.heading.editPlaylist") : t("music.heading.newPlaylist")}</h2>
          {!list && (
            <p className="flex items-center gap-1.5 text-sm text-[var(--color-text-secondary)]">
              <Lock className="size-3.5 shrink-0" aria-hidden="true" />
              {t("music.description.onlyYouSeeThisPlaylistUntilYouShareIt")}
            </p>
          )}
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="playlist-title" className="text-sm font-medium">{t("common.label.name")}</label>
          <input id="playlist-title" autoFocus value={title} maxLength={TITLE_MAX} placeholder={t("music.placeholder.playlistName")} onChange={(e) => setTitle(e.target.value)} dir="auto" className={FIELD} style={fieldStyle} />
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="playlist-description" className="text-sm font-medium">{t("album.label.descriptionOptional")}</label>
          <textarea id="playlist-description" value={description} maxLength={DESCRIPTION_MAX} rows={3} onChange={(e) => setDescription(e.target.value)} dir="auto" className={FIELD} style={fieldStyle} />
        </div>
        <Footer pending={pending} disabled={!title.trim()} label={list ? t("common.save") : t("common.action.create")} onCancel={close} testId="submit-playlist" />
      </form>
    </Modal>
  );
}

// ── Album ──────────────────────────────────────────────────

interface Entry extends AlbumPick {
  key: string;
  title: string;
  name: string;
}

let entrySeq = 0;
const fromSong = (s: LibrarySong): Entry => ({ key: `f:${s.file_id}`, fileId: s.file_id, title: songTitleOf(s), name: s.name });
const fromFile = (f: File): Entry => ({ key: `u:${entrySeq++}`, file: f, title: bareName(f.name), name: f.name });

/** Only what differs from the album as it is now, so an unchanged field is never rewritten. */
export function changedFields(list: MusicList, next: Required<Pick<MusicListPatch, "title" | "artist" | "album_type" | "release_date" | "genre" | "description">>, removeCover: boolean): MusicListPatch {
  const patch: MusicListPatch = {};
  if (next.title !== list.title) patch.title = next.title;
  if (next.artist !== list.artist) patch.artist = next.artist;
  if (next.album_type !== list.album_type) patch.album_type = next.album_type;
  if (next.release_date !== list.release_date) patch.release_date = next.release_date;
  if (next.genre !== list.genre) patch.genre = next.genre;
  if (next.description !== list.description) patch.description = next.description;
  if (removeCover && list.cover_file_id !== null) patch.cover_file_id = null;
  return patch;
}

/**
 * The background half of making (or re-covering) an album: the cover and the
 * songs. Runs on after the dialog closes; it only toasts and refreshes queries
 * (once per batch of songs added, once for a saved cover).
 */
export async function finishAlbum(o: { ws: string; listId: string; folderId: string | null; picks: AlbumPick[]; cover: File | null; refresh: () => void; t: T }): Promise<void> {
  const { ws, listId, folderId, picks, cover, refresh, t } = o;
  const jobs: Promise<unknown>[] = [];
  if (cover && folderId) {
    jobs.push(uploadAlbumCover({ workspaceId: ws, listId, folderId, file: cover }).then((r) => {
      if (r === "ok") refresh();
      else if (r === "not_image") toast.error(t("music.error.onlyImagesAsCover"));
      else toast.error(t("music.status.coverUploadFailed"));
    }));
  }
  if (picks.length > 0) {
    jobs.push(addAlbumSongs({ workspaceId: ws, listId, folderId, picks, onAdded: refresh }).then((r) => {
      if (r.failedUploads > 0 || r.addFailed) toast.error(t("music.status.someUploadsFailed"));
    }));
  }
  // Each batch of songs refreshes as it lands (onAdded) and a saved cover refreshes once: no extra refetch at the end.
  try {
    await Promise.all(jobs);
  } catch {
    toast.error(t("common.error.somethingWentWrong"));
    refresh();
  }
}

function AlbumForm({ list, onClose, onCreated }: ListFormDialogProps) {
  const t = useT();
  const ws = useWs();
  const qc = useQueryClient();
  const mounted = useMounted();
  const editing = !!list;

  const [title, setTitle] = useState(list?.title ?? "");
  const [artist, setArtist] = useState(list?.artist ?? "");
  const [albumType, setAlbumType] = useState<MusicAlbumType>(list?.album_type ?? "album");
  const [releaseDate, setReleaseDate] = useState(list?.release_date ?? "");
  const [genre, setGenre] = useState(list?.genre ?? "");
  const [description, setDescription] = useState(list?.description ?? "");
  const [cover, setCover] = useState<File | null>(null);
  const [coverUrl, setCoverUrl] = useState<string | null>(null);
  const [coverRemoved, setCoverRemoved] = useState(false);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [picking, setPicking] = useState(false);
  const [pending, setPending] = useState(false);
  // The album an earlier, half-failed Create already made: a retry reuses it.
  const made = useRef<MusicList | null>(null);
  const coverInput = useRef<HTMLInputElement>(null);
  const songInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!cover || typeof URL.createObjectURL !== "function") { setCoverUrl(null); return; }
    const url = URL.createObjectURL(cover);
    setCoverUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [cover]);

  const name = title.trim();
  const dateOk = releaseDate.trim() === "" || isRealDate(releaseDate.trim());
  const valid = name.length > 0 && name.length <= TITLE_MAX && artist.trim().length <= ARTIST_MAX && genre.trim().length <= GENRE_MAX && dateOk;
  const existingIds = useMemo(() => new Set(entries.flatMap((e) => (e.fileId ? [e.fileId] : []))), [entries]);
  const showExisting = editing && !cover && !coverRemoved && (!!list.cover_file_id || list.cover_file_ids.length > 0);

  const close = () => { if (!pending) onClose(); };
  const refresh = () => { void qc.invalidateQueries({ queryKey: musicQueryKey(ws) }); };

  const takeCover = (files: FileList | null) => {
    const all = files ? Array.from(files) : [];
    const f = all.find((x) => isImage(x.name));
    if (!f) { if (all.length > 0) toast.error(t("music.error.onlyImagesAsCover")); return; }
    setCover(f);
    setCoverRemoved(false);
  };
  const takeSongs = (files: FileList | null) => {
    const all = files ? Array.from(files) : [];
    const audio = all.filter((f) => isAudio(f.name));
    if (audio.length < all.length) toast.error(t("music.error.onlyAudioFiles"));
    if (audio.length > 0) setEntries((prev) => [...prev, ...audio.map(fromFile)]);
  };
  const addPicked = (songs: LibrarySong[]) => setEntries((prev) => {
    const have = new Set(prev.flatMap((e) => (e.fileId ? [e.fileId] : [])));
    return [...prev, ...songs.filter((s) => !have.has(s.file_id)).map(fromSong)];
  });
  const move = (from: number, to: number) => setEntries((prev) => {
    const keys = moved(prev.map((e) => e.key), from, to);
    const byKey = new Map(prev.map((e) => [e.key, e]));
    return keys.map((k) => byKey.get(k)!);
  });

  const fields = () => ({
    title: name,
    artist: artist.trim() || null,
    album_type: albumType,
    release_date: releaseDate.trim() || null,
    genre: genre.trim() || null,
    description: description.trim() || null,
  });

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!valid || pending || !ws) return;
    setPending(true);

    if (editing && list) {
      try {
        const patch = changedFields(list, fields(), coverRemoved && !cover);
        if (Object.keys(patch).length > 0) await updateMusicList(ws, list.id, patch);
        const folderId = cover ? await ensureMusicHomeFolder(ws, list.id) : null;
        refresh();
        if (cover) void finishAlbum({ ws, listId: list.id, folderId, picks: [], cover, refresh, t });
        if (mounted.current) onClose();
      } catch {
        toast.error(t("common.error.somethingWentWrong"));
        if (mounted.current) setPending(false);
      }
      return;
    }

    const picks: AlbumPick[] = entries.map((x) => (x.fileId ? { fileId: x.fileId } : { file: x.file }));
    const coverFile = cover;
    try {
      let album = made.current;
      if (!album) {
        try {
          album = await createMusicList(ws, { kind: "album", ...fields() });
        } catch (err) {
          if (!(err instanceof PartialCreateError)) throw err;
          album = err.list;
        }
        made.current = album;
        refresh();
      }
      const needsFolder = !!coverFile || picks.some((p) => p.file);
      const folderId = needsFolder ? await ensureMusicHomeFolder(ws, album.id) : null;
      void finishAlbum({ ws, listId: album.id, folderId, picks, cover: coverFile, refresh, t });
      if (!mounted.current) return;
      onClose();
      onCreated?.(album);
    } catch {
      toast.error(t("common.error.somethingWentWrong"));
      if (mounted.current) setPending(false);
    }
  };

  // The song picker replaces the form while it is open (one dialog at a time); the form's state stays here.
  if (picking) {
    return <AddSongsDialog existingIds={existingIds} onPicked={addPicked} onClose={() => setPicking(false)} />;
  }

  return (
    <Modal onClose={close} maxWidth={760} labelledBy="music-album-form-title">
      <form onSubmit={onSubmit} className="flex max-h-[80vh] flex-col gap-5 overflow-y-auto" data-testid="album-form">
        <h2 id="music-album-form-title" className="text-lg font-semibold">{editing ? t("music.heading.editAlbum") : t("music.heading.newAlbum")}</h2>

        <div className="grid gap-5 md:grid-cols-[12rem_minmax(0,1fr)]">
          <div className="flex flex-col gap-2">
            <span className="text-sm font-medium" id="album-cover-label">{t("music.label.cover")}</span>
            <div className="relative aspect-square w-full overflow-hidden rounded-2xl border-2 border-dashed bg-[var(--color-bg-tertiary)]" style={fieldStyle}>
              {coverUrl ? (
                <img src={coverUrl} alt="" className="size-full object-cover" />
              ) : showExisting ? (
                <ListCover fileIds={list.cover_file_ids} coverFileId={list.cover_file_id} size="fill" kind="album" />
              ) : cover ? (
                <div className="flex size-full items-center justify-center p-3 text-center text-xs text-[var(--color-text-secondary)]" dir="auto">{cover.name}</div>
              ) : (
                <div className="flex size-full flex-col items-center justify-center gap-2 p-3 text-center text-xs text-[var(--color-text-secondary)]">
                  <ImagePlus className="size-6" aria-hidden="true" />
                </div>
              )}
            </div>
            <input ref={coverInput} type="file" accept="image/*" className="sr-only" tabIndex={-1} aria-labelledby="album-cover-label" data-testid="album-cover-input" onChange={(e) => { takeCover(e.target.files); e.target.value = ""; }} />
            <div className="flex flex-wrap gap-2">
              <button type="button" className={`${BTN_OUTLINE} !h-8 !px-3`} style={fieldStyle} onClick={() => coverInput.current?.click()}>
                <ImagePlus className="size-4" aria-hidden="true" /> {t("music.action.chooseImage")}
              </button>
              {(cover || (editing && list?.cover_file_id && !coverRemoved)) && (
                <button type="button" className={`${BTN_OUTLINE} !h-8 !px-3`} style={fieldStyle} onClick={() => { setCover(null); if (editing) setCoverRemoved(true); }}>
                  <X className="size-4" aria-hidden="true" /> {t("music.action.removeCover")}
                </button>
              )}
            </div>
            <p className="text-xs text-[var(--color-text-secondary)]">{t("music.description.coverFallback")}</p>
          </div>

          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="album-title" className="text-sm font-medium">{t("music.label.albumTitle")}</label>
              <input id="album-title" autoFocus value={title} maxLength={TITLE_MAX} onChange={(e) => setTitle(e.target.value)} dir="auto" className={FIELD} style={fieldStyle} />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <label htmlFor="album-artist" className="text-sm font-medium">{t("music.label.artist")}</label>
                <input id="album-artist" value={artist} maxLength={ARTIST_MAX} onChange={(e) => setArtist(e.target.value)} dir="auto" className={FIELD} style={fieldStyle} />
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor="album-type" className="text-sm font-medium">{t("files.label.type")}</label>
                <select id="album-type" value={albumType} onChange={(e) => setAlbumType(e.target.value as MusicAlbumType)} className={FIELD} style={fieldStyle}>
                  {ALBUM_TYPES.map((x) => <option key={x.id} value={x.id}>{t(x.labelKey)}</option>)}
                </select>
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor="album-release" className="text-sm font-medium">{t("music.label.releaseDate")}</label>
                <input
                  id="album-release"
                  value={releaseDate}
                  placeholder="YYYY-MM-DD"
                  inputMode="numeric"
                  maxLength={10}
                  aria-invalid={!dateOk}
                  aria-describedby={dateOk ? undefined : "album-release-error"}
                  onChange={(e) => setReleaseDate(e.target.value)}
                  dir="ltr"
                  className={FIELD}
                  style={fieldStyle}
                />
                {!dateOk && <p id="album-release-error" role="alert" className="text-xs text-[var(--color-danger)]" data-testid="album-date-error">{t("music.error.useARealDate")}</p>}
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor="album-genre" className="text-sm font-medium">{t("music.label.genre")}</label>
                <input id="album-genre" value={genre} maxLength={GENRE_MAX} onChange={(e) => setGenre(e.target.value)} dir="auto" className={FIELD} style={fieldStyle} />
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="album-description" className="text-sm font-medium">{t("album.label.descriptionOptional")}</label>
              <textarea id="album-description" value={description} maxLength={DESCRIPTION_MAX} rows={3} onChange={(e) => setDescription(e.target.value)} dir="auto" className={FIELD} style={fieldStyle} />
            </div>
          </div>
        </div>

        {!editing && (
          <section className="flex flex-col gap-2" aria-labelledby="album-songs-heading">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 id="album-songs-heading" className="text-sm font-medium">{t("music.label.songs")}</h3>
              <div className="flex gap-2">
                <button type="button" className={`${BTN_OUTLINE} !h-8 !px-3`} style={fieldStyle} onClick={() => setPicking(true)} data-action="add-from-files">
                  <Plus className="size-4" aria-hidden="true" /> {t("music.action.addFromFiles")}
                </button>
                <button type="button" className={`${BTN_OUTLINE} !h-8 !px-3`} style={fieldStyle} onClick={() => songInput.current?.click()} data-action="upload-songs">
                  <Upload className="size-4" aria-hidden="true" /> {t("common.action.upload")}
                </button>
                <input ref={songInput} type="file" multiple accept="audio/*" className="sr-only" tabIndex={-1} aria-labelledby="album-songs-heading" data-testid="album-songs-input" onChange={(e) => { takeSongs(e.target.files); e.target.value = ""; }} />
              </div>
            </div>
            {entries.length === 0 ? (
              <p className="rounded-lg border border-dashed px-3 py-6 text-center text-sm text-[var(--color-text-secondary)]" style={fieldStyle}>{t("music.description.noSongsPickedYet")}</p>
            ) : (
              <ol className="flex flex-col rounded-lg border" style={fieldStyle} data-testid="album-entries">
                {entries.map((en, i) => (
                  <li key={en.key} data-entry={en.key} className="flex items-center gap-2 border-b px-2 py-1.5 text-sm last:border-b-0" style={fieldStyle}>
                    <span className="w-5 text-end text-xs tabular-nums text-[var(--color-text-muted)]">{i + 1}</span>
                    <Music className="size-4 shrink-0 text-[var(--color-text-muted)]" aria-hidden="true" />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate font-medium" dir="auto">{en.title}</span>
                      <span className="truncate text-xs text-[var(--color-text-secondary)]" dir="auto">
                        {en.name}{en.file ? ` · ${t("music.label.uploadsWhenCreated")}` : ""}
                      </span>
                    </span>
                    <button type="button" aria-label={t("music.action.moveUp")} title={t("music.action.moveUp")} disabled={i === 0} onClick={() => move(i, i - 1)} className="rounded p-1 text-[var(--color-text-muted)] hover:bg-[var(--color-bg-secondary)] focus-visible:outline-2 focus-visible:outline-[var(--color-primary)] disabled:opacity-40">
                      <ArrowUp className="size-4" aria-hidden="true" />
                    </button>
                    <button type="button" aria-label={t("music.action.moveDown")} title={t("music.action.moveDown")} disabled={i === entries.length - 1} onClick={() => move(i, i + 1)} className="rounded p-1 text-[var(--color-text-muted)] hover:bg-[var(--color-bg-secondary)] focus-visible:outline-2 focus-visible:outline-[var(--color-primary)] disabled:opacity-40">
                      <ArrowDown className="size-4" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-label={t("music.accessibility.removeSongFromAlbum", { title: en.title })}
                      onClick={() => setEntries((prev) => prev.filter((x) => x.key !== en.key))}
                      className="rounded p-1 text-[var(--color-text-muted)] hover:bg-[var(--color-bg-secondary)] focus-visible:outline-2 focus-visible:outline-[var(--color-primary)]"
                    >
                      <Trash2 className="size-4" aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ol>
            )}
          </section>
        )}

        <Footer
          pending={pending}
          disabled={!valid}
          label={editing ? t("common.save") : t("music.action.createAlbumWithSongs", { count: entries.length })}
          onCancel={close}
          testId="submit-album"
        />
      </form>
    </Modal>
  );
}
