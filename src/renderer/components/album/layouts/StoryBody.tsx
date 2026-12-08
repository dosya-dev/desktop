// An album drawn as a Story: a cover hero (the album's cover, else its first
// photo: never a video, never a locked one) with the Story badge, title and
// "dates · N photos" over it, then a narrow column, one section per day: a
// small date heading, the day's caption, one large photo and the rest two per
// row. Days are UTC days (storyDayKey), the same key the API files captions
// under, so a caption never moves between days with the viewer's zone.
// Owners and editors write the caption in place (1–280 characters; emptying
// it deletes it); everyone else reads it.
// Ported from apps/web/src/components/album/layouts/story-body.tsx.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { BookOpen, Images } from "lucide-react";
import { toast } from "sonner";
import { FilePreviewImage } from "@/components/files/FilePreviewImage";
import { useAlbumCaptions, useSetAlbumCaption } from "@/lib/use-albums";
import type { AlbumRow } from "@/lib/album-api";
import { storyDayKey } from "@/lib/album-layout";
import { intlLocale } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { isVideoItem, plural, type LibraryItem } from "@/lib/library-request";
import { AlbumTile, BodyEmpty, BodyError, LoadMore, useTileHandlers } from "./parts";
import type { AlbumBodyProps } from "./types";

export type StoryBodyProps = AlbumBodyProps & { album: AlbumRow; canEdit: boolean };

export const CAPTION_MAX = 280;

interface StoryDay { key: string; takenAt: number; files: LibraryItem[] }

/** The loaded photos as days, in the order they come (a day appears once, where its first photo is). */
function storyDays(files: LibraryItem[]): StoryDay[] {
  const byDay = new Map<string, StoryDay>();
  for (const f of files) {
    const key = storyDayKey(f.taken_at);
    const d = byDay.get(key);
    if (d) d.files.push(f); else byDay.set(key, { key, takenAt: f.taken_at, files: [f] });
  }
  return [...byDay.values()];
}

function formatUtc(ts: number, opts: Intl.DateTimeFormatOptions): string {
  return new Date(ts * 1000).toLocaleDateString(intlLocale(), { ...opts, timeZone: "UTC" });
}

function DayCaption({ albumId, day, caption, canEdit }: { albumId: string; day: string; caption: string | undefined; canEdit: boolean }) {
  const t = useT();
  const set = useSetAlbumCaption();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  // One save per edit: Enter saves, and the blur that follows must not save again.
  const settled = useRef(true);

  const open = () => { settled.current = false; setDraft(caption ?? ""); setEditing(true); };
  const finish = (save: boolean) => {
    if (settled.current) return;
    settled.current = true;
    setEditing(false);
    const next = draft.trim();
    if (!save || next === (caption ?? "")) return;
    set.mutate({ albumId, day, caption: next }, { onError: () => toast.error(t("files.error.somethingWentWrong")) });
  };
  const onKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      // An IME is still composing: this Enter confirms a candidate, not the caption.
      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
      e.preventDefault();
      finish(true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      finish(false);
    }
  };

  const text = "m-0 text-[21px] font-medium leading-[1.3] tracking-tight";
  if (editing) {
    return (
      <textarea
        data-story-caption-input
        aria-label={t("album.label.addACaption")}
        autoFocus
        rows={2}
        value={draft}
        maxLength={CAPTION_MAX}
        dir="auto"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKey}
        onBlur={() => finish(true)}
        className={`${text} w-full resize-none rounded-lg border bg-[var(--color-bg)] px-3 py-2 outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]`}
        style={{ borderColor: "var(--color-border)" }}
      />
    );
  }
  if (!canEdit) {
    return caption ? <p dir="auto" data-story-caption className={`${text} whitespace-pre-line`}>{caption}</p> : null;
  }
  return (
    <button
      type="button"
      data-story-caption-button
      onClick={open}
      dir="auto"
      className={`${text} rounded-lg text-start whitespace-pre-line hover:bg-[var(--color-bg-secondary)] focus-visible:outline-2 focus-visible:outline-[var(--color-primary)] ${caption ? "" : "text-[var(--color-text-muted)]"}`}
    >
      {caption || t("album.label.addACaption")}
    </button>
  );
}

export function StoryBody(props: StoryBodyProps) {
  const { albumId, album, canEdit, items, selected, selectable, favourites, activeId, onFilesChange } = props;
  const t = useT();
  const handlers = useTileHandlers(props);
  const captions = useAlbumCaptions(albumId);
  const captionOf = useMemo(() => new Map((captions.data ?? []).map((c) => [c.day, c.caption])), [captions.data]);

  const loaded = useMemo(() => items.months.flatMap((m) => m.files), [items.months]);
  const days = useMemo(() => storyDays(loaded), [loaded]);
  // What the viewer and the right-click menu walk: the days as drawn.
  const files = useMemo(() => days.flatMap((d) => d.files), [days]);
  useEffect(() => { onFilesChange?.(files); }, [files, onFilesChange]);

  if (items.error && items.months.length === 0) return <BodyError message={items.error} onRetry={items.refresh} />;
  if (items.isLoading && items.months.length === 0) {
    return (
      <div className="flex flex-col gap-6" aria-busy="true" data-album-loading>
        <div className="h-[300px] w-full animate-pulse rounded-2xl bg-[var(--color-bg-tertiary)]" />
        <div className="mx-auto h-60 w-full max-w-[680px] animate-pulse rounded-[14px] bg-[var(--color-bg-tertiary)]" />
      </div>
    );
  }
  if (loaded.length === 0) return <BodyEmpty />;

  const opts = { handlers, selected, favourites, activeId, selectable };
  // Hero: the album's cover, else its first photo that is neither a video nor locked.
  const coverFile = album.cover_file_id ? loaded.find((f) => f.id === album.cover_file_id) : undefined;
  const coverUsable = !!album.cover_file_id && coverFile?.lock_mode !== "full_lock";
  const firstPhoto = loaded.find((f) => !isVideoItem(f) && f.lock_mode !== "full_lock");
  const cover = coverUsable
    ? { id: album.cover_file_id!, name: coverFile?.name ?? "cover.jpg", version: coverFile?.current_version }
    : firstPhoto ? { id: firstPhoto.id, name: firstPhoto.name, version: firstPhoto.current_version } : null;
  const stamps = loaded.map((f) => f.taken_at);
  const monthYear = (s: number) => formatUtc(s, { month: "long", year: "numeric" });
  const from = monthYear(Math.min(...stamps));
  const to = monthYear(Math.max(...stamps));
  const range = from === to ? from : `${from} – ${to}`;
  const total = items.isPlaceholder ? loaded.length : (items.total || loaded.length);
  const fallback = <div className="flex size-full items-center justify-center"><Images size={40} className="text-[var(--color-text-muted)]" aria-hidden="true" /></div>;

  return (
    <div className={`flex flex-col gap-6 ${items.isPlaceholder ? "opacity-60" : ""}`} data-story-body>
      <div data-story-hero className="relative h-[300px] shrink-0 overflow-hidden rounded-2xl bg-[var(--color-bg-tertiary)]">
        {cover ? (
          <FilePreviewImage fileId={cover.id} fileName={cover.name} version={cover.version} size={1600} className="absolute inset-0 size-full object-cover" fallback={fallback} />
        ) : fallback}
        <div className="absolute inset-0 bg-gradient-to-b from-transparent from-45% to-black/75" aria-hidden="true" />
        <div className="absolute inset-x-7 bottom-6 flex flex-col gap-[7px] text-white">
          <span className="inline-flex h-[22px] items-center gap-1 self-start rounded-full bg-black/55 pe-2 ps-1.5 text-[11.5px] font-semibold">
            <BookOpen size={11} strokeWidth={2.3} aria-hidden="true" />{t("album.label.kindStory")}
          </span>
          <h2 dir="auto" className="m-0 text-[40px] font-bold leading-[1.05] tracking-[-0.02em]">{album.title}</h2>
          <p className="m-0 text-sm text-white/85">{range} · {plural("photos", total)}</p>
        </div>
      </div>

      <div className="mx-auto flex w-full max-w-[680px] flex-col gap-8">
        {days.map((d) => {
          const [large, ...rest] = d.files;
          return (
            <section key={d.key} data-story-day={d.key} className="flex flex-col gap-2.5">
              <h3 className="m-0 text-[12.5px] font-semibold text-[var(--color-text-secondary)]">
                {formatUtc(d.takenAt, { weekday: "long", day: "numeric", month: "long", year: "numeric" })}
              </h3>
              <DayCaption albumId={albumId} day={d.key} caption={captionOf.get(d.key)} canEdit={canEdit} />
              <div data-story-large className="[&>div]:aspect-[3/2] [&>div]:rounded-[14px]"><AlbumTile file={large} opts={opts} thumbSize={512} /></div>
              {rest.length > 0 && (
                <div data-story-rest className="grid grid-cols-2 gap-2 [&>div]:rounded-xl">
                  {rest.map((f) => <AlbumTile key={f.id} file={f} opts={opts} thumbSize={512} />)}
                </div>
              )}
            </section>
          );
        })}
        <LoadMore hasMore={items.hasMore} isLoadingMore={items.isLoadingMore} loadMore={items.loadMore} />
      </div>
    </div>
  );
}
