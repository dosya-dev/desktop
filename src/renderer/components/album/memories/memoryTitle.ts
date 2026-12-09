/**
 * Ported from apps/web/src/components/album/memories/memory-title.ts - keep
 * the two in step (apps/mobile/src/album/memories/memoryTitle.ts too).
 *
 * The words on a Memories card, built on the device from the card's parts:
 * the server sends numbers, places and dates, never sentences, so a language
 * switch re-titles every card. "N years ago" is an ICU plural from the
 * catalog; month and day names come from Intl in the viewer's language.
 *
 * Dates are read in UTC: a memory day ("2023-12-09"), a month ("2026-11") and
 * a trip's `taken_at` bounds are calendar values, not instants in this zone.
 */
import type { T } from "../../../../i18n/translator";
import { intlTag, type Locale } from "../../../../i18n/locales";
import type { MemoryCard } from "@/lib/album-api";

function fmt(locale: Locale, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  // English reads as English, not as whatever the system's default locale is.
  return new Intl.DateTimeFormat(intlTag(locale) ?? "en", { ...opts, timeZone: "UTC" });
}

/** "2026-11" or "2026-11-30" at UTC midnight; null when malformed. */
function utcDate(s: string): Date | null {
  const d = new Date(`${s.length === 7 ? `${s}-01` : s}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

const monthYear = (locale: Locale, month: string): string => {
  const d = utcDate(month);
  return d ? fmt(locale, { month: "long", year: "numeric" }).format(d) : month;
};

/** The card's title in the viewer's language. */
export function memoryTitle(card: MemoryCard, t: T, locale: Locale): string {
  const p = card.title_parts ?? {};
  const years = p.years_ago ?? card.years_ago ?? 0;
  const place = p.places?.[0];
  switch (card.kind) {
    case "on_this_day":
      return p.window === "week"
        ? t("album.memories.thisWeekYearsAgo", { count: years })
        : t("album.memories.yearsAgo", { count: years });
    case "trip_anniversary":
      return place ? t("album.memories.tripYearsAgo", { place, count: years }) : t("album.memories.yearsAgo", { count: years });
    case "recent_trip":
      return place ? t("album.memories.recentTrip", { place }) : t("album.memories.title");
    case "month_highlights":
      return t("album.memories.monthHighlights", { month: monthYear(locale, p.month ?? card.key.slice("month:".length)) });
    default:
      return t("album.memories.title");
  }
}

/**
 * What a memory key stands for, as a date, for the settings lists and the
 * card's second line: a full date for a day (otd/otdw), the date span for a
 * trip, month and year for a month, month and day for a hidden day.
 */
export function memoryKeyLabel(key: string, locale: Locale): string {
  const i = key.indexOf(":");
  const kind = key.slice(0, i);
  const rest = key.slice(i + 1);
  if (kind === "otd" || kind === "otdw") {
    const d = utcDate(rest);
    return d ? fmt(locale, { day: "numeric", month: "long", year: "numeric" }).format(d) : rest;
  }
  if (kind === "month") return monthYear(locale, rest);
  if (kind === "day") {
    // 2000 is a leap year, so a hidden 29 February still has a name.
    const d = utcDate(`2000-${rest}`);
    return d ? fmt(locale, { day: "numeric", month: "long" }).format(d) : rest;
  }
  if (kind === "trip") {
    const m = /^(-?\d+)-(-?\d+)$/.exec(rest);
    if (!m) return rest;
    const a = new Date(Number(m[1]) * 1000);
    const b = new Date(Number(m[2]) * 1000);
    const f = fmt(locale, { day: "numeric", month: "short", year: "numeric" });
    if (typeof f.formatRange === "function") return f.formatRange(a, b);
    const x = f.format(a);
    const y = f.format(b);
    return x === y ? x : `${x} – ${y}`;
  }
  return key;
}
