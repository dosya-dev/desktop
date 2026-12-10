/**
 * Ported from apps/web/src/components/album/memories/memories-strip.tsx -
 * keep the two in step.
 *
 * The Memories strip at the top of Album > Photos: a horizontal row of
 * rounded cards (cover, title, date line). While loading or with Memories
 * turned off it renders nothing, so the Photos tab looks as it did. A day
 * with nothing to show is one small card ("No memories today"), and a failed
 * read (a 429 too) is the same card with the red mark and Try again: hiding
 * it would look the same as a day with no memories. A card opens the memory
 * as a story.
 */
import { useEffect, useRef, useState } from "react";
import { Images, Sparkles } from "lucide-react";
import { EmptyState } from "@/components/EmptyState";
import { FilePreviewImage } from "@/components/files/FilePreviewImage";
import { ErrorState } from "@/components/ErrorState";
import { useMemories } from "@/lib/use-memories";
import type { MemoryCard } from "@/lib/album-api";
import { useLocale, useT } from "@/lib/i18n";
import { memoryKeyLabel, memoryTitle } from "./memoryTitle";
import { MemoryStory } from "./MemoryStory";

export function MemoriesStrip({ wsId }: { wsId: string }) {
  const t = useT();
  const { locale } = useLocale();
  const { data, isError, refetch, isFetching } = useMemories(wsId);
  const [open, setOpen] = useState<MemoryCard | null>(null);
  // The card that opened the story gets focus back when the story closes.
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (open || !opener.current) return;
    if (opener.current.isConnected) opener.current.focus({ preventScroll: true });
    opener.current = null;
  }, [open]);
  const cards = data && !data.memories_off ? data.cards : [];

  return (
    <>
      {isError && !data && (
        <ErrorState
          compact
          inline
          testId="memories-error"
          icon={Sparkles}
          title={t("album.memories.loadFailed")}
          description={t("album.error.yourPhotosAreStillHereTryAgain")}
          onRetry={() => { void refetch(); }}
          retrying={isFetching}
          className="max-w-xl"
        />
      )}
      {data && !data.memories_off && cards.length === 0 && (
        <EmptyState
          size="inline"
          testId="memories-empty"
          icon={Sparkles}
          title={t("album.empty.noMemoriesToday")}
          body={t("album.empty.photosFromThisDayInPastYearsLandHere")}
          className="max-w-xl"
        />
      )}
      {cards.length > 0 && (
        <section aria-labelledby="album-memories-heading" data-testid="memories-strip" className="flex flex-col gap-3">
          <h2 id="album-memories-heading" className="m-0 text-base font-semibold">{t("album.memories.title")}</h2>
          <ul className="m-0 flex list-none gap-3 overflow-x-auto p-0 pb-1">
            {cards.map((c) => {
              const title = memoryTitle(c, t, locale);
              return (
                <li key={c.key} className="shrink-0">
                  <button
                    type="button"
                    data-memory-key={c.key}
                    aria-label={t("album.memories.open", { title })}
                    onClick={(e) => { opener.current = e.currentTarget; setOpen(c); }}
                    className="group relative block h-56 w-40 overflow-hidden rounded-xl bg-[var(--color-bg-tertiary)] text-start outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]"
                  >
                    <FilePreviewImage
                      fileId={c.cover_file_id}
                      fileName=""
                      size={512}
                      className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03] motion-reduce:transition-none motion-reduce:group-hover:scale-100"
                      fallback={<div className="flex h-full w-full items-center justify-center"><Images size={28} className="text-[var(--color-text-muted)]" aria-hidden="true" /></div>}
                    />
                    {/* Text over a photo: white on a dark scrim in every theme. */}
                    <span className="absolute inset-x-0 bottom-0 flex flex-col gap-0.5 bg-gradient-to-t from-black/75 via-black/40 to-transparent px-3 pt-10 pb-3 text-white">
                      <span dir="auto" className="line-clamp-2 text-sm font-semibold leading-snug">{title}</span>
                      <span className="text-xs text-white/80">{memoryKeyLabel(c.key, locale)}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {open && <MemoryStory ws={wsId} card={open} onClose={() => setOpen(null)} />}
    </>
  );
}
