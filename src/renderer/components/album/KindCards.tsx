// The four album kinds as radio cards: a little preview, the name and a
// one-liner, and the picked kind's longer line in a box underneath. Used by
// New album (and Change kind later).
import { useRef, type KeyboardEvent } from "react";
import { Check } from "lucide-react";
import { ALBUM_LAYOUTS, type AlbumLayout } from "@/lib/album-layout";
import { useT } from "@/lib/i18n";
import type { MessageKey } from "../../../i18n/keys";
import { KIND_ICON, KIND_NAME_KEY } from "./KindBadge";

const LINE_KEY: Record<AlbumLayout, MessageKey> = {
  gallery: "album.description.kindGalleryLine",
  trip: "album.description.kindTripLine",
  story: "album.description.kindStoryLine",
  board: "album.description.kindBoardLine",
};
const MORE_KEY: Record<AlbumLayout, MessageKey> = {
  gallery: "album.description.kindGalleryMore",
  trip: "album.description.kindTripMore",
  story: "album.description.kindStoryMore",
  board: "album.description.kindBoardMore",
};

// Plain coloured shapes stand in for photos so the previews read in light and dark.
const PHOTO = ["#fcd34d", "#7dd3fc", "#34d399", "#a78bfa", "#fda4af", "#38bdf8", "#a3e635", "#fdba74", "#a5b4fc"];
const cell = (c: string, extra = "") => <span className={`rounded-[3px] ${extra}`} style={{ background: c }} />;

function Preview({ layout }: { layout: AlbumLayout }) {
  if (layout === "gallery") {
    return <div className="absolute inset-[5px] grid grid-cols-3 grid-rows-3 gap-[2px]">{PHOTO.map((c, i) => <span key={i}>{cell(c, "block size-full")}</span>)}</div>;
  }
  if (layout === "trip") {
    return (
      <div className="absolute inset-[5px] grid grid-cols-3 grid-rows-[1.4fr_1fr] gap-[2px]">
        <span className="col-span-3 rounded-[3px]" style={{ background: "#13212f" }} />
        {cell(PHOTO[0])}{cell(PHOTO[1])}{cell(PHOTO[2])}
      </div>
    );
  }
  if (layout === "story") {
    return (
      <div className="absolute inset-[5px] grid grid-rows-[1.3fr_1fr] gap-[2px]">
        {cell(PHOTO[4], "block")}{cell(PHOTO[0], "block")}
      </div>
    );
  }
  return (
    <div className="absolute inset-[5px] grid grid-cols-3 grid-rows-4 gap-[2px]">
      <span className="row-span-2 rounded-[3px]" style={{ background: "#fbbf24" }} />
      {cell(PHOTO[2])}
      <span className="row-span-3 rounded-[3px]" style={{ background: "#d6d3d1" }} />
      <span className="row-span-2 rounded-[3px]" style={{ background: "#64748b" }} />
      <span className="row-span-2 rounded-[3px]" style={{ background: "#f97316" }} />
      {cell(PHOTO[7])}
    </div>
  );
}

export function KindCards({ value, onChange }: { value: AlbumLayout; onChange: (l: AlbumLayout) => void }) {
  const t = useT();
  const refs = useRef<Partial<Record<AlbumLayout, HTMLButtonElement | null>>>({});
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const rtl = getComputedStyle(e.currentTarget).direction === "rtl";
    let step = 0;
    if (e.key === "ArrowDown" || e.key === (rtl ? "ArrowLeft" : "ArrowRight")) step = 1;
    else if (e.key === "ArrowUp" || e.key === (rtl ? "ArrowRight" : "ArrowLeft")) step = -1;
    if (!step) return;
    e.preventDefault();
    const next = ALBUM_LAYOUTS[(i + step + ALBUM_LAYOUTS.length) % ALBUM_LAYOUTS.length];
    onChange(next);
    refs.current[next]?.focus();
  };
  return (
    <div className="flex flex-col gap-3">
      <div role="radiogroup" aria-label={t("album.label.albumKind")} className="grid grid-cols-4 gap-2.5">
        {ALBUM_LAYOUTS.map((l, i) => {
          const on = l === value;
          const Icon = KIND_ICON[l];
          return (
            <button
              key={l}
              ref={(el) => { refs.current[l] = el; }}
              type="button"
              role="radio"
              aria-checked={on}
              data-kind={l}
              tabIndex={on ? 0 : -1}
              onClick={() => onChange(l)}
              onKeyDown={(e) => onKeyDown(e, i)}
              className={`flex flex-col gap-2 rounded-xl bg-[var(--color-bg-secondary)] p-2 text-start outline-none transition-colors hover:bg-[var(--color-bg-tertiary)] focus-visible:ring-2 focus-visible:ring-[var(--color-primary)] ${
                on ? "ring-2 ring-[var(--color-primary)]" : "ring-1 ring-[var(--color-border)]"
              }`}
            >
              <div aria-hidden="true" className="relative h-[84px] overflow-hidden rounded-lg bg-[var(--color-bg)]">
                <Preview layout={l} />
                {on && (
                  <span className="absolute end-1.5 top-1.5 grid size-[18px] place-items-center rounded-full bg-[var(--color-primary)] text-white">
                    <Check size={11} strokeWidth={3.2} />
                  </span>
                )}
              </div>
              <span className="flex items-center gap-1.5 text-sm font-semibold text-[var(--color-text)]">
                <Icon size={14} aria-hidden="true" />
                {t(KIND_NAME_KEY[l])}
              </span>
              <span className="text-xs leading-snug text-[var(--color-text-secondary)]">{t(LINE_KEY[l])}</span>
            </button>
          );
        })}
      </div>
      <p data-kind-more aria-live="polite" className="m-0 rounded-[10px] bg-[var(--color-bg-secondary)] px-3 py-2.5 text-[13px] leading-normal text-[var(--color-text)]">
        {t(MORE_KEY[value])}
      </p>
    </div>
  );
}
