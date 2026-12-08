// Ported from apps/web/src/lib/album-search-query.ts - keep the two in step.
/**
 * Album search (B1): the search box's text split into what the server is
 * asked (`q`, a date range, country codes) and what stays on this device
 * (a persona). Person names and ids are never sent: `albumSearchParams`
 * only writes q, from, to, tz_offset and cc.
 *
 * The web copy and apps/mobile/src/album/searchQuery.ts share one set of
 * test vectors with this file - keep the three in step.
 *
 * Dates are in the Library sort-key domain: the viewer's local wall time
 * written as UTC seconds, inclusive at both ends. Month names and
 * today/yesterday come from Intl in the UI language.
 */
import { intlTag, type Locale } from '../../i18n/locales.ts';

export interface PersonLookup {
  findByName(prefix: string, limit?: number): Array<{ id: string; name: string | null }>;
}

export interface ParsedAlbumQuery {
  /** What is sent as q (person, date and country tokens removed). */
  text: string;
  /** Sort-key-domain seconds, inclusive. */
  range: { from: number; to: number } | null;
  /** Chip text, e.g. "June 2024", in the UI language. */
  dateLabel: string | null;
  /** Never sent. */
  person: { id: string; name: string } | null;
  /** ISO codes, at most 3, sent as cc. */
  countries: string[];
}

const MAX_COUNTRIES = 3;
const MAX_PERSON_RUN = 3;
const MAX_COUNTRY_RUN = 2;
const MIN_PREFIX = 3;
const MIN_YEAR = 1900;
/** Region codes Intl names that are not countries. */
const NOT_COUNTRIES = new Set(['EU', 'EZ', 'UN', 'QO', 'XA', 'XB', 'ZZ']);

/** Case- and accent-insensitive form (Latin combining marks only, so other scripts keep their letters; Hermes-safe); Turkish dotless/dotted i fold to i; trailing punctuation dropped. */
function fold(s: string): string {
  return s
    .replace(/ı/g, 'i')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[.,;:!?]+$/, '')
    .trim();
}

function tagOf(locale: string): string {
  return intlTag(locale as Locale) ?? 'en';
}

const monthCache = new Map<string, Map<string, number>>();

/** Folded full and short month names (Intl, in the UI language) to month index 0..11. */
function monthNames(tag: string): Map<string, number> {
  const cached = monthCache.get(tag);
  if (cached) return cached;
  const map = new Map<string, number>();
  for (const month of ['long', 'short'] as const) {
    let f: Intl.DateTimeFormat;
    try {
      f = new Intl.DateTimeFormat(tag, { month, timeZone: 'UTC' });
    } catch {
      f = new Intl.DateTimeFormat('en', { month, timeZone: 'UTC' });
    }
    for (let m = 0; m < 12; m++) {
      const key = fold(f.format(new Date(Date.UTC(2024, m, 15))));
      if (key && !/^\d+$/.test(key) && !map.has(key)) map.set(key, m);
    }
  }
  monthCache.set(tag, map);
  return map;
}

/** "today" and "yesterday" as Intl.RelativeTimeFormat renders day 0 and -1 (English where it is missing). */
function dayWords(tag: string): Array<{ phrase: string; offset: 0 | -1 }> {
  try {
    const rtf = new Intl.RelativeTimeFormat(tag, { numeric: 'auto' });
    return [
      { phrase: rtf.format(0, 'day'), offset: 0 },
      { phrase: rtf.format(-1, 'day'), offset: -1 },
    ];
  } catch {
    return [
      { phrase: 'today', offset: 0 },
      { phrase: 'yesterday', offset: -1 },
    ];
  }
}

const countryCache = new Map<string, Map<string, string>>();

/** Folded country names in the UI language to ISO code. */
function countryNames(tag: string): Map<string, string> {
  const cached = countryCache.get(tag);
  if (cached) return cached;
  const map = new Map<string, string>();
  try {
    const en = new Intl.DisplayNames(['en'], { type: 'region' });
    const local = new Intl.DisplayNames([tag], { type: 'region' });
    const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    for (const a of A) {
      for (const b of A) {
        const code = a + b;
        if (NOT_COUNTRIES.has(code)) continue;
        const enName = en.of(code);
        if (!enName || enName === code || enName === 'Unknown Region') continue;
        const name = local.of(code);
        if (!name || name === code) continue;
        const key = fold(name);
        if (key && !map.has(key)) map.set(key, code);
      }
    }
  } catch {
    // No Intl.DisplayNames: no country tokens.
  }
  countryCache.set(tag, map);
  return map;
}

function monthRange(y: number, m: number): { from: number; to: number } {
  return { from: Date.UTC(y, m, 1) / 1000, to: Date.UTC(y, m + 1, 1) / 1000 - 1 };
}

function capitalise(s: string, tag: string): string {
  return s ? s.charAt(0).toLocaleUpperCase(tag) + s.slice(1) : s;
}

type DateHit =
  | { kind: 'year'; year: number; len: 1 }
  | { kind: 'month'; year: number; month: number; len: 1 }
  | { kind: 'monthName'; month: number; len: 1 }
  | { kind: 'day'; offset: 0 | -1; phrase: string; len: number };

export function parseAlbumQuery(
  input: string,
  opts: { locale: string; now: Date; people: PersonLookup | null },
): ParsedAlbumQuery {
  const tag = tagOf(opts.locale);
  const tokens = input.trim().split(/\s+/).filter(Boolean);
  const keys = tokens.map(fold);
  const used = tokens.map(() => false);
  const free = (i: number, len: number) => i + len <= tokens.length && used.slice(i, i + len).every((u) => !u);
  const take = (i: number, len: number) => {
    for (let k = i; k < i + len; k++) used[k] = true;
  };
  const lower = (s: string) => s.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();

  // 1. A persona named exactly by the longest run of 1-3 tokens.
  let person: ParsedAlbumQuery['person'] = null;
  if (opts.people) {
    outer: for (let len = MAX_PERSON_RUN; len >= 1; len--) {
      for (let i = 0; i + len <= tokens.length; i++) {
        if (!free(i, len)) continue;
        const run = tokens.slice(i, i + len).join(' ');
        const hit = opts.people.findByName(run, 8).find((p) => p.name !== null && lower(p.name) === lower(run));
        if (hit && hit.name !== null) {
          person = { id: hit.id, name: hit.name };
          take(i, len);
          break outer;
        }
      }
    }
  }

  // 2. One date range: the first date token wins (a month name pairs with a year token).
  const nowYear = opts.now.getFullYear();
  const months = monthNames(tag);
  const days = dayWords(tag).map((d) => ({ ...d, words: fold(d.phrase).split(' ') }));
  const yearOf = (k: string): number | null => {
    if (!/^\d{4}$/.test(k)) return null;
    const y = Number(k);
    return y >= MIN_YEAR && y <= nowYear + 1 ? y : null;
  };
  const dateAt = (i: number): DateHit | null => {
    const k = keys[i];
    const year = yearOf(k);
    if (year !== null) return { kind: 'year', year, len: 1 };
    let m = /^(\d{4})-(\d{1,2})$/.exec(k) ?? null;
    let y: number | null = null;
    let mo = 0;
    if (m) {
      y = yearOf(m[1]);
      mo = Number(m[2]);
    } else if ((m = /^(\d{1,2})\/(\d{4})$/.exec(k))) {
      y = yearOf(m[2]);
      mo = Number(m[1]);
    }
    if (m) return y !== null && mo >= 1 && mo <= 12 ? { kind: 'month', year: y, month: mo - 1, len: 1 } : null;
    const month = months.get(k);
    if (month !== undefined) return { kind: 'monthName', month, len: 1 };
    for (const d of days) {
      if (free(i, d.words.length) && d.words.every((w, j) => keys[i + j] === w)) {
        return { kind: 'day', offset: d.offset, phrase: d.phrase, len: d.words.length };
      }
    }
    return null;
  };

  let range: ParsedAlbumQuery['range'] = null;
  let dateLabel: string | null = null;
  const monthLabel = (y: number, m: number) =>
    new Intl.DateTimeFormat(tag, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m, 15)));
  for (let i = 0; i < tokens.length && !range; i++) {
    if (used[i]) continue;
    const hit = dateAt(i);
    if (!hit) continue;
    take(i, hit.len);
    if (hit.kind === 'year') {
      const j = keys.findIndex((k, n) => !used[n] && months.has(k));
      if (j >= 0) {
        take(j, 1);
        const m = months.get(keys[j])!;
        range = monthRange(hit.year, m);
        dateLabel = monthLabel(hit.year, m);
      } else {
        range = { from: Date.UTC(hit.year, 0, 1) / 1000, to: Date.UTC(hit.year + 1, 0, 1) / 1000 - 1 };
        dateLabel = new Intl.DateTimeFormat(tag, { year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(hit.year, 6, 1)));
      }
    } else if (hit.kind === 'month') {
      range = monthRange(hit.year, hit.month);
      dateLabel = monthLabel(hit.year, hit.month);
    } else if (hit.kind === 'monthName') {
      const j = keys.findIndex((k, n) => !used[n] && yearOf(k) !== null);
      let y: number;
      if (j >= 0) {
        take(j, 1);
        y = yearOf(keys[j])!;
      } else {
        y = hit.month > opts.now.getMonth() ? nowYear - 1 : nowYear;
      }
      range = monthRange(y, hit.month);
      dateLabel = monthLabel(y, hit.month);
    } else {
      const d = new Date(opts.now.getFullYear(), opts.now.getMonth(), opts.now.getDate() + hit.offset);
      const from = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 1000;
      range = { from, to: from + 86_399 };
      dateLabel = capitalise(hit.phrase, tag);
    }
  }

  // 3. Country names (a token or a two-token run), at most three.
  const countries: string[] = [];
  const names = countryNames(tag);
  for (let i = 0; i < tokens.length && countries.length < MAX_COUNTRIES; i++) {
    for (let len = MAX_COUNTRY_RUN; len >= 1; len--) {
      if (!free(i, len)) continue;
      const code = names.get(keys.slice(i, i + len).join(' '));
      if (!code) continue;
      take(i, len);
      if (!countries.includes(code)) countries.push(code);
      i += len - 1;
      break;
    }
  }

  // 4. Else a single token of 3+ characters that starts exactly one named persona.
  if (opts.people && !person) {
    for (let i = 0; i < tokens.length; i++) {
      if (used[i] || [...tokens[i]].length < MIN_PREFIX) continue;
      const named = opts.people.findByName(tokens[i], 2).filter((p) => p.name !== null);
      if (named.length === 1) {
        person = { id: named[0].id, name: named[0].name! };
        take(i, 1);
        break;
      }
    }
  }

  return {
    text: tokens.filter((_, i) => !used[i]).join(' '),
    range,
    dateLabel,
    person,
    countries,
  };
}

/** The search request's parameters: q, from, to, tz_offset and cc only (never the person). */
export function albumSearchParams(p: ParsedAlbumQuery, tzOffsetMinutes: number): URLSearchParams {
  const params = new URLSearchParams();
  if (p.text) params.set('q', p.text);
  if (p.range) {
    params.set('from', String(p.range.from));
    params.set('to', String(p.range.to));
  }
  params.set('tz_offset', String(tzOffsetMinutes));
  if (p.countries.length) params.set('cc', p.countries.slice(0, MAX_COUNTRIES).join(','));
  return params;
}
