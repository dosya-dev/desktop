// Ported from apps/web/src/pages/album/places.tsx, place-trip.tsx and
// apps/web/src/lib/trip-map.ts - keep in sync with the web copies.
// Shared by the Trip album body and the Places trip page: a place's name,
// a section's dates, the route stops and the box the map frames.
//
// Dates: the server sends each section's first and last day as YYYY-MM-DD
// already in the viewer's zone (from_day/to_day); they are read as calendar
// dates, never shifted by a time zone.
import { getActiveLocale, intlLocale } from "./locale-state.ts";
import { intlTag, type Locale } from "../../i18n/locales.ts";
import { UNNAMED_PLACE_KEY, type AlbumPlaceSection, type PlaceTrip } from "./album-api.ts";

export interface RouteStop {
  name: string;
  /** A second line under the name, such as "Aug 3 – 4". */
  detail: string;
  latitude: number;
  longitude: number;
}

const COUNTRY_KEY = /^[A-Z]{2}$/;

/**
 * A country-only place (no town within reach) has the bare ISO country code
 * as its key; its name is the country in the app language, falling back to the
 * server's English name.
 */
export function countryName(code: string, fallback: string, locale: Locale): string {
  try {
    return new Intl.DisplayNames([intlTag(locale) ?? "en"], { type: "region" }).of(code) || fallback;
  } catch {
    return fallback;
  }
}

/** A place's name; the server's "Unnamed place" (key `unknown`) in the app language, a country-only place as its country in the app language. */
export function placeName(place: { key: string; name: string }, unnamed: string, locale: Locale = getActiveLocale()): string {
  if (place.key === UNNAMED_PLACE_KEY) return unnamed;
  return COUNTRY_KEY.test(place.key) ? countryName(place.key, place.name, locale) : place.name;
}

/**
 * "Kaş · Kalkan · Fethiye +2". The title lists names only, so the unnamed
 * place is recognised by the name the trip's `places` give key `unknown`.
 */
export function tripTitle(trip: Pick<PlaceTrip, "title_places" | "extra_places" | "places">, unnamed: string, locale: Locale = getActiveLocale()): string {
  const serverUnnamed = trip.places.find((p) => p.key === UNNAMED_PLACE_KEY)?.name;
  const names = trip.title_places
    .map((n) => {
      if (serverUnnamed !== undefined && n === serverUnnamed) return unnamed;
      const country = trip.places.find((p) => p.name === n && COUNTRY_KEY.test(p.key));
      return country ? placeName(country, unnamed, locale) : n;
    })
    .join(" · ");
  return trip.extra_places > 0 ? `${names} +${trip.extra_places.toLocaleString(intlLocale())}` : names;
}

// English follows en-US ("Jul 12 – 20"); other languages their own order.
const RANGE_EN_TAG = "en-US";

/** A YYYY-MM-DD calendar day as the UTC midnight of that date, so formatting it in UTC never shifts the day. */
function calendarDay(day: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function formatRange(fromDay: string, toDay: string, opts: Intl.DateTimeFormatOptions): string {
  const f = new Intl.DateTimeFormat(intlLocale(RANGE_EN_TAG), { ...opts, timeZone: "UTC" });
  let a = calendarDay(fromDay);
  let b = calendarDay(toDay);
  if (a.getTime() > b.getTime()) [a, b] = [b, a];
  if (typeof f.formatRange === "function") return f.formatRange(a, b);
  const x = f.format(a);
  const y = f.format(b);
  return x === y ? x : `${x} – ${y}`;
}

/** "Jul 12 – 20, 2025", or "Dec 28, 2025 – Jan 3, 2026" across a new year, in the app language. */
export function tripRange(fromDay: string, toDay: string): string {
  return formatRange(fromDay, toDay, { day: "numeric", month: "short", year: "numeric" });
}

/** "Jul 12 – 15": a section inside a trip, whose header already carries the year. */
export function sectionRange(fromDay: string, toDay: string): string {
  return formatRange(fromDay, toDay, { day: "numeric", month: "short" });
}

/** The sections that have a position, as map stops, in route order. */
export function routeStops(sections: Pick<AlbumPlaceSection, "key" | "name" | "latitude" | "longitude" | "from_day" | "to_day">[], unnamed: string): RouteStop[] {
  return sections
    .filter((s) => Number.isFinite(s.latitude) && Number.isFinite(s.longitude))
    .map((s) => ({ name: placeName(s, unnamed), detail: sectionRange(s.from_day, s.to_day), latitude: s.latitude, longitude: s.longitude }));
}

/** A single stop, or stops in a line, still shows this much around them (degrees, about 22 km). */
export const MIN_SPAN_DEG = 0.2;

export type Bounds = [[west: number, south: number], [east: number, north: number]];

/** The stops' box, each side at least MIN_SPAN_DEG wide; null for none. */
export function stopsBounds(stops: { latitude: number; longitude: number }[]): Bounds | null {
  if (stops.length === 0) return null;
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const p of stops) {
    w = Math.min(w, p.longitude); e = Math.max(e, p.longitude);
    s = Math.min(s, p.latitude); n = Math.max(n, p.latitude);
  }
  if (e - w < MIN_SPAN_DEG) { const c = (w + e) / 2; w = c - MIN_SPAN_DEG / 2; e = c + MIN_SPAN_DEG / 2; }
  if (n - s < MIN_SPAN_DEG) { const c = (s + n) / 2; s = c - MIN_SPAN_DEG / 2; n = c + MIN_SPAN_DEG / 2; }
  return [[w, s], [e, n]];
}

/** "Mar 2024" or "Mar 2024 – Jun 2024": the span of unix-second times, empty while there are none. */
function albumRange(from: number | null, to: number | null): string {
  if (from === null || to === null) return "";
  const f = new Intl.DateTimeFormat(intlLocale(RANGE_EN_TAG), { month: "short", year: "numeric" });
  const a = f.format(from * 1000);
  const b = f.format(to * 1000);
  return a === b ? a : `${a} – ${b}`;
}

/**
 * The header of a Trip album: the whole album's span (every photo, located or not, as the Albums range reads)
 * and how many named places it covers. The unnamed place is not counted; no dated photo gives no range.
 */
export function tripSummary(
  sections: readonly { key: string; items: readonly { taken_at: number }[] }[],
  noLocation: readonly { taken_at: number }[],
): { range: string; places: number } {
  let from: number | null = null;
  let to: number | null = null;
  for (const f of [...sections.flatMap((s) => s.items), ...noLocation]) {
    if (!Number.isFinite(f.taken_at)) continue;
    if (from === null || f.taken_at < from) from = f.taken_at;
    if (to === null || f.taken_at > to) to = f.taken_at;
  }
  return { range: albumRange(from, to), places: sections.filter((s) => s.key !== UNNAMED_PLACE_KEY).length };
}
