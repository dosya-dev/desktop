/**
 * Ported in behaviour from apps/web/src/components/album/memories/memory-story.tsx
 * - keep the two in step.
 *
 * One memory as a story, built on the app's FileViewer: each photo for 5 s
 * with one progress bar per photo, then the next. The bars, the title, Pause
 * and the ⋯ menu ride in the viewer's `overlay`, with a start-half and an
 * end-half tap zone and visible previous/next buttons on the logical sides
 * (they mirror in a right-to-left layout). The viewer keeps its own keys:
 * Escape closes, ArrowLeft/ArrowRight step and follow the language's
 * direction (in RTL ArrowRight goes back). Space pauses when focus is not on
 * a control. With reduced motion nothing advances on its own: the person
 * steps through. A video moves on when it ends (the viewer's player owns its
 * own keys while it plays). The last photo stays until the story is closed.
 *
 * The ⋯ menu pauses the story while it is open and offers: Save as album (a
 * private Story album), Hide this memory, Don't show this photo in Memories,
 * and Don't show memories from this day (the current photo's month-day).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ChevronLeft, ChevronRight, Loader2, MoreHorizontal, Pause, Play, RefreshCw, X } from "lucide-react";
import { FileViewer, type ViewerFile } from "@/components/files/FileViewer";
import { Menu } from "@/components/ui/Menu";
import { useMemoryItems, useMemoryWrites } from "@/lib/use-memories";
import { ALBUMS_QUERY_ROOT } from "@/lib/use-albums";
import { createAlbum, localDateParam, type MemoryCard } from "@/lib/album-api";
import { isVideoItem, type LibraryItem } from "@/lib/library-request";
import { useLocale, useT } from "@/lib/i18n";
import { memoryTitle } from "./memoryTitle";

/** How long one photo shows before the story moves on. */
export const MEMORY_PHOTO_MS = 5000;

const pad2 = (n: number) => String(n).padStart(2, "0");

/**
 * "MM-DD" of a photo's day: the camera's own digits for a wall-clock date,
 * this device's day for a real instant (the server reads it the same way).
 */
export function monthDayOf(item: LibraryItem): string {
  const d = new Date(item.taken_at * 1000);
  return item.taken_is_wall_clock
    ? `${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
    : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

const REDUCED = "(prefers-reduced-motion: reduce)";

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(REDUCED).matches);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const m = window.matchMedia(REDUCED);
    const on = () => setReduced(m.matches);
    m.addEventListener?.("change", on);
    return () => m.removeEventListener?.("change", on);
  }, []);
  return reduced;
}

/**
 * Space belongs to a focused control (it presses it), not to the story. The
 * tap zones are not controls: they never take focus on a click, and if one
 * has it anyway Space still pauses.
 */
const OWNS_SPACE = "button, a[href], input, textarea, select, [contenteditable='true'], [role='menu'], [role='slider']";

const iconButton =
  "flex h-8 w-8 items-center justify-center rounded-md text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-tertiary)] hover:text-[var(--color-text)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-primary)]";

export function MemoryStory({ ws, card, onClose }: { ws: string; card: MemoryCard; onClose: () => void }) {
  const t = useT();
  const { locale } = useLocale();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const reduced = useReducedMotion();
  // The day this story was opened for: fixed, so a story left open past
  // midnight never re-reads a card the new day no longer has.
  const [date] = useState(() => localDateParam());
  const query = useMemoryItems(ws, card.key, date);
  const writes = useMemoryWrites(ws);
  const title = memoryTitle(card, t, locale);

  const [removed, setRemoved] = useState<Set<string>>(() => new Set());
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  const items = (query.data?.items ?? []).filter((f) => !removed.has(f.id));
  const at = Math.min(index, Math.max(items.length - 1, 0));
  const current = items[at] as LibraryItem | undefined;
  const isFirst = at === 0;
  const isLast = at >= items.length - 1;
  const isVideo = !!current && isVideoItem(current);
  const halted = paused || menuOpen;
  // A failed re-read keeps the list it already has; the error shows only without one.
  const showViewer = !!query.data && !!current;

  const go = useCallback((step: 1 | -1) => {
    setIndex((i) => {
      const n = Math.min(i, Math.max(items.length - 1, 0)) + step;
      return n < 0 || n >= items.length ? Math.min(i, Math.max(items.length - 1, 0)) : n;
    });
  }, [items.length]);

  const onNavigate = (f: ViewerFile) => {
    const i = items.findIndex((x) => x.id === f.id);
    if (i >= 0) setIndex(i);
  };

  // The 5 s timer. A pause keeps what is left of the current photo's time.
  // Keyed by the photo, not the position: after a hide, a new photo can take
  // the same index and must get its full 5 s (in step with its bar).
  const currentId = current?.id ?? "";
  const left = useRef<{ id: string; ms: number }>({ id: "", ms: MEMORY_PHOTO_MS });
  useEffect(() => {
    if (reduced || halted || isVideo || !current || isLast) return;
    if (left.current.id !== currentId) left.current = { id: currentId, ms: MEMORY_PHOTO_MS };
    const started = Date.now();
    const id = setTimeout(() => go(1), left.current.ms);
    return () => {
      clearTimeout(id);
      if (left.current.id === currentId) left.current.ms = Math.max(0, left.current.ms - (Date.now() - started));
    };
  }, [reduced, halted, isVideo, current, currentId, isLast, go]);

  // A video plays muted (as on web), follows the pause, and moves on when it
  // ends. The player starts it on its own, so the mute is also set as soon as
  // a video in the viewer starts loading or playing. `loadstart`, `play` and
  // `ended` do not bubble, so they are caught on the way down (capture).
  useEffect(() => {
    if (!isVideo || reduced) return;
    const v = document.querySelector<HTMLVideoElement>('[data-testid="file-viewer"] video');
    if (!v) return;
    v.muted = true;
    if (halted) v.pause();
    else void v.play()?.catch?.(() => {});
  }, [halted, reduced, isVideo, currentId]);
  useEffect(() => {
    const mute = (e: Event) => {
      if (e.target instanceof HTMLVideoElement && e.target.closest('[data-testid="file-viewer"]')) e.target.muted = true;
    };
    document.addEventListener("loadstart", mute, true);
    document.addEventListener("play", mute, true);
    return () => {
      document.removeEventListener("loadstart", mute, true);
      document.removeEventListener("play", mute, true);
    };
  }, []);
  useEffect(() => {
    if (reduced || isLast) return;
    const onEnded = (e: Event) => { if (e.target instanceof HTMLVideoElement) go(1); };
    document.addEventListener("ended", onEnded, true);
    return () => document.removeEventListener("ended", onEnded, true);
  }, [reduced, isLast, go]);

  // Space pauses, unless a control has focus. Escape closes while the viewer
  // is not up yet (loading, error); once it is, the viewer owns Escape.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === "Escape" && !showViewer) { onClose(); return; }
      if (e.key !== " " && e.key !== "Spacebar") return;
      if (menuOpen || !showViewer) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest(OWNS_SPACE) && !target.closest("[data-memory-zone]")) return;
      e.preventDefault();
      setPaused((p) => !p);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [menuOpen, showViewer, onClose]);

  // Focus lands on the story when it opens, so the keys and a screen reader start there.
  useEffect(() => {
    if (showViewer) panelRef.current?.focus({ preventScroll: true });
    else closeRef.current?.focus({ preventScroll: true });
  }, [showViewer]);

  const fail = () => toast.error(t("common.error.somethingWentWrong"));

  const saveAsAlbum = async () => {
    setMenuOpen(false);
    try {
      const album = await createAlbum(ws, { title, layout: "story", fileIds: items.map((f) => f.id) });
      void qc.invalidateQueries({ queryKey: [ALBUMS_QUERY_ROOT, ws] });
      toast.success(t("album.memories.saved"), {
        action: { label: t("album.memories.openAlbum"), onClick: () => navigate(`/album/${album.id}`) },
      });
    } catch {
      fail();
    }
  };

  const hideMemory = async () => {
    setMenuOpen(false);
    try {
      await writes.dismiss.mutateAsync(card.key);
    } catch {
      fail();
      return;
    }
    onClose();
    toast.info(t("album.memories.hiddenToast"), {
      action: { label: t("album.memories.undo"), onClick: () => { writes.undismiss.mutateAsync(card.key).catch(fail); } },
    });
  };

  const hidePhoto = async () => {
    setMenuOpen(false);
    if (!current) return;
    const id = current.id;
    try {
      await writes.hideFiles.mutateAsync([id]);
    } catch {
      fail();
      return;
    }
    toast.info(t("album.memories.photoHiddenToast"));
    if (items.length <= 1) { onClose(); return; }
    setRemoved((s) => new Set(s).add(id));
  };

  const hideDay = async () => {
    setMenuOpen(false);
    if (!current) return;
    const key = `day:${monthDayOf(current)}`;
    try {
      await writes.dismiss.mutateAsync(key);
    } catch {
      fail();
      return;
    }
    onClose();
    toast.info(t("album.memories.dayHiddenToast"), {
      action: { label: t("album.memories.undo"), onClick: () => { writes.undismiss.mutateAsync(key).catch(fail); } },
    });
  };

  if (!showViewer || !current) {
    // Before the viewer has a photo: the same full-window surface, with a way out.
    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid="memory-story"
        data-index={at}
        data-paused={halted ? "true" : "false"}
        className="fixed inset-0 z-[300] flex flex-col bg-[var(--color-bg)]"
      >
        <div className="titlebar-inset titlebar-drag flex shrink-0 items-center gap-2 border-b pe-4 py-2.5" style={{ borderColor: "var(--color-border)" }}>
          <h2 dir="auto" className="m-0 min-w-0 flex-1 truncate text-sm font-semibold">{title}</h2>
          <button ref={closeRef} type="button" className={`titlebar-no-drag ${iconButton}`} aria-label={t("common.close")} title={t("common.close")} onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="flex min-h-0 flex-1 items-center justify-center bg-[var(--color-bg-secondary)] p-6">
          {query.isPending ? (
            <Loader2 size={28} className="animate-spin text-[var(--color-text-muted)]" aria-hidden="true" />
          ) : (
            <div className="flex flex-col items-center gap-3 text-center" data-testid="memory-error">
              <p className="m-0 text-sm font-medium">{t("album.memories.error")}</p>
              <button
                type="button"
                onClick={() => void query.refetch()}
                className="flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium hover:bg-[var(--color-bg)]"
                style={{ borderColor: "var(--color-border)" }}
              >
                <RefreshCw size={12} /> {t("common.action.tryAgain")}
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  const menuItems = [
    { label: t("album.memories.saveAsAlbum"), run: saveAsAlbum },
    { label: t("album.memories.hideMemory"), run: hideMemory },
    { label: t("album.memories.hidePhoto"), run: hidePhoto },
    { label: t("album.memories.hideDay"), run: hideDay },
  ];

  const overlay = (
    <div
      ref={panelRef}
      tabIndex={-1}
      role="group"
      aria-label={title}
      data-testid="memory-story"
      data-index={at}
      data-paused={halted ? "true" : "false"}
      className="flex h-full flex-col outline-none"
    >
      <div className="pointer-events-auto m-3 flex flex-col gap-2 rounded-xl border bg-[var(--color-bg)] px-3 py-2 shadow-lg" style={{ borderColor: "var(--color-border)" }}>
        <div className="flex gap-1" aria-hidden="true">
          {items.map((f, i) => (
            <div key={f.id} className="h-0.5 flex-1 overflow-hidden rounded-full bg-[var(--color-border)]">
              {i < at || (i === at && (reduced || isLast || isVideo)) ? (
                <div className="h-full w-full bg-[var(--color-primary)]" />
              ) : i === at ? (
                <div
                  key={f.id}
                  data-testid="memory-progress-current"
                  className="memory-progress h-full bg-[var(--color-primary)]"
                  style={{ animationDuration: `${MEMORY_PHOTO_MS}ms`, animationPlayState: halted ? "paused" : "running" }}
                />
              ) : null}
            </div>
          ))}
        </div>
        <div className="flex items-center gap-1">
          <h2 dir="auto" className="m-0 min-w-0 flex-1 truncate text-sm font-semibold">{title}</h2>
          <button
            type="button"
            className={iconButton}
            aria-label={halted ? t("album.memories.play") : t("album.memories.pause")}
            title={halted ? t("album.memories.play") : t("album.memories.pause")}
            aria-pressed={paused}
            onClick={() => setPaused((p) => !p)}
          >
            {halted ? <Play size={16} /> : <Pause size={16} />}
          </button>
          <div className="relative">
            <button
              ref={moreRef}
              type="button"
              className={iconButton}
              aria-label={t("album.memories.more")}
              title={t("album.memories.more")}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((o) => !o)}
            >
              <MoreHorizontal size={16} />
            </button>
            {menuOpen && (
              <>
                <div className="fixed inset-0 z-40" aria-hidden="true" onClick={() => setMenuOpen(false)} />
                <Menu
                  onClose={() => setMenuOpen(false)}
                  returnFocusRef={moreRef}
                  initialFocus="first"
                  aria-label={t("album.memories.more")}
                  // Left and right stay in the menu: the viewer would otherwise step to another photo.
                  onKeyDown={(e) => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") e.stopPropagation(); }}
                  className="absolute end-0 top-full z-50 mt-1 w-60 rounded-lg border bg-[var(--color-bg)] py-1 shadow-lg"
                  style={{ borderColor: "var(--color-border)" }}
                >
                  {menuItems.map((m) => (
                    <button
                      key={m.label}
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      onClick={() => void m.run()}
                      className="flex w-full items-center px-3 py-1.5 text-start text-sm hover:bg-[var(--color-bg-secondary)] focus:bg-[var(--color-bg-secondary)] focus:outline-none"
                    >
                      {m.label}
                    </button>
                  ))}
                </Menu>
              </>
            )}
          </div>
        </div>
      </div>
      <div className="relative min-h-0 flex-1">
        <p className="sr-only" data-testid="memory-position">{t("album.memories.photoOf", { current: at + 1, total: items.length })}</p>
        {/* Tap zones: start half back, end half forward (logical, so they mirror in RTL).
            Left off a video, so the player's own controls stay reachable. */}
        {!isVideo && (
          <>
            <button type="button" tabIndex={-1} aria-hidden="true" data-testid="memory-zone-previous" data-memory-zone onMouseDown={(e) => e.preventDefault()} onClick={() => go(-1)} className="pointer-events-auto absolute inset-y-0 start-0 w-1/2 cursor-w-resize focus:outline-none rtl:cursor-e-resize" />
            <button type="button" tabIndex={-1} aria-hidden="true" data-testid="memory-zone-next" data-memory-zone onMouseDown={(e) => e.preventDefault()} onClick={() => go(1)} className="pointer-events-auto absolute inset-y-0 end-0 w-1/2 cursor-e-resize focus:outline-none rtl:cursor-w-resize" />
          </>
        )}
        {/* Visible steps for the keyboard and the mouse. aria-disabled, not
            disabled, at the ends: a disabled button would drop keyboard focus. */}
        <button
          type="button"
          data-testid="memory-previous"
          aria-label={t("album.memories.previous")}
          title={t("album.memories.previous")}
          aria-disabled={isFirst}
          onClick={() => { if (!isFirst) go(-1); }}
          className={`pointer-events-auto absolute start-3 top-1/2 z-10 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full border bg-[var(--color-bg)] text-[var(--color-text)] shadow-lg hover:bg-[var(--color-bg-secondary)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-primary)] ${isFirst ? "opacity-0 focus-visible:opacity-50" : ""}`}
          style={{ borderColor: "var(--color-border)" }}
        >
          <ChevronLeft size={18} className="rtl:-scale-x-100" />
        </button>
        <button
          type="button"
          data-testid="memory-next"
          aria-label={t("album.memories.next")}
          title={t("album.memories.next")}
          aria-disabled={isLast}
          onClick={() => { if (!isLast) go(1); }}
          className={`pointer-events-auto absolute end-3 top-1/2 z-10 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full border bg-[var(--color-bg)] text-[var(--color-text)] shadow-lg hover:bg-[var(--color-bg-secondary)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-primary)] ${isLast ? "opacity-0 focus-visible:opacity-50" : ""}`}
          style={{ borderColor: "var(--color-border)" }}
        >
          <ChevronRight size={18} className="rtl:-scale-x-100" />
        </button>
      </div>
    </div>
  );

  return (
    <FileViewer
      file={current}
      files={items}
      workspaceId={ws}
      onClose={onClose}
      onNavigate={onNavigate}
      overlay={overlay}
    />
  );
}
