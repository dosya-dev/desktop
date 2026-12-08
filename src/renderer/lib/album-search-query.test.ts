// Ported from apps/web/src/lib/album-search-query.test.ts - keep the two in step.
// The same vectors run against the desktop (album-search-query.test.ts) and
// mobile (searchQuery.test.ts) parsers - keep the three in step.
import { describe, expect, it } from 'vitest';
import { albumSearchParams, parseAlbumQuery, type PersonLookup } from './album-search-query.ts';

const NOW = new Date(2026, 2, 10, 12, 0, 0); // 10 March 2026, local noon

function people(...names: string[]): PersonLookup {
  const list = names.map((name, i) => ({ id: `p_${i + 1}`, name: name as string | null }));
  list.push({ id: 'p_unnamed', name: null });
  return {
    findByName: (prefix, limit = 8) =>
      list.filter((p) => p.name !== null && p.name.toLowerCase().startsWith(prefix.trim().toLowerCase())).slice(0, limit),
  };
}

function utc(y: number, m: number, d: number, h = 0, mi = 0, s = 0): number {
  return Date.UTC(y, m - 1, d, h, mi, s) / 1000;
}

const parse = (input: string, locale = 'en', lookup: PersonLookup | null = null) =>
  parseAlbumQuery(input, { locale, now: NOW, people: lookup });

describe('parseAlbumQuery: dates', () => {
  it('reads a year and keeps the rest as text', () => {
    const p = parse('dog 2024');
    expect(p.text).toBe('dog');
    expect(p.range).toEqual({ from: utc(2024, 1, 1), to: utc(2024, 12, 31, 23, 59, 59) });
    expect(p.dateLabel).toBe('2024');
    expect(p.person).toBeNull();
    expect(p.countries).toEqual([]);
  });

  it('reads a month name with a year in the UI language', () => {
    const p = parse('haziran 2024', 'tr');
    expect(p.text).toBe('');
    expect(p.range).toEqual({ from: utc(2024, 6, 1), to: utc(2024, 6, 30, 23, 59, 59) });
    expect(p.dateLabel).toBe('Haziran 2024');
  });

  it('reads a month name alone as the most recent such month not in the future', () => {
    const p = parse('June');
    expect(p.range).toEqual({ from: utc(2025, 6, 1), to: utc(2025, 6, 30, 23, 59, 59) });
    expect(p.dateLabel).toBe('June 2025');
    // The current month is not in the future.
    expect(parse('march').range).toEqual({ from: utc(2026, 3, 1), to: utc(2026, 3, 31, 23, 59, 59) });
    // Short names count too.
    expect(parse('Feb').range).toEqual({ from: utc(2026, 2, 1), to: utc(2026, 2, 28, 23, 59, 59) });
  });

  it('reads 06/2024 and 2024-06 as June 2024', () => {
    const june = { from: utc(2024, 6, 1), to: utc(2024, 6, 30, 23, 59, 59) };
    expect(parse('06/2024').range).toEqual(june);
    expect(parse('2024-06').range).toEqual(june);
    expect(parse('6/2024').range).toEqual(june);
  });

  it('reads today and yesterday in the UI language', () => {
    expect(parse('yesterday').range).toEqual({ from: utc(2026, 3, 9), to: utc(2026, 3, 9, 23, 59, 59) });
    expect(parse('today').range).toEqual({ from: utc(2026, 3, 10), to: utc(2026, 3, 10, 23, 59, 59) });
    const tr = parse('dün', 'tr');
    expect(tr.range).toEqual({ from: utc(2026, 3, 9), to: utc(2026, 3, 9, 23, 59, 59) });
    expect(tr.text).toBe('');
    expect(tr.dateLabel).toBe('Dün');
  });

  it('ignores trailing punctuation on date and country tokens', () => {
    expect(parse('june,').range).toEqual({ from: utc(2025, 6, 1), to: utc(2025, 6, 30, 23, 59, 59) });
    expect(parse('june,').text).toBe('');
    expect(parse('beach 2024.')).toMatchObject({ text: 'beach', range: { from: utc(2024, 1, 1), to: utc(2024, 12, 31, 23, 59, 59) } });
    expect(parse('Iceland!').countries).toEqual(['IS']);
  });

  it('keeps one range: the first wins and later date tokens stay in the text', () => {
    const p = parse('2023 beach 2024');
    expect(p.range).toEqual({ from: utc(2023, 1, 1), to: utc(2023, 12, 31, 23, 59, 59) });
    expect(p.text).toBe('beach 2024');
  });

  it('ignores years out of range and impossible months', () => {
    expect(parse('1899').range).toBeNull();
    expect(parse('2028').range).toBeNull(); // now + 2
    expect(parse('2027').range).not.toBeNull(); // now + 1
    expect(parse('2024-13').range).toBeNull();
    expect(parse('13/2024').range).toBeNull();
    expect(parse('1899').text).toBe('1899');
  });
});

describe('parseAlbumQuery: people', () => {
  it('takes the longest run of tokens equal to a persona name', () => {
    const p = parse('Anna Maria beach', 'en', people('Anna', 'Anna Maria'));
    expect(p.person).toEqual({ id: 'p_2', name: 'Anna Maria' });
    expect(p.text).toBe('beach');
  });

  it('matches names case-insensitively', () => {
    expect(parse('anna maria', 'en', people('Anna Maria')).person).toEqual({ id: 'p_1', name: 'Anna Maria' });
  });

  it('does not take a token shorter than 3 characters as a prefix', () => {
    const p = parse('an', 'en', people('Anna Maria'));
    expect(p.person).toBeNull();
    expect(p.text).toBe('an');
  });

  it('takes a prefix only when it names exactly one persona', () => {
    expect(parse('ann', 'en', people('Anna', 'Annabel')).person).toBeNull();
    expect(parse('ann', 'en', people('Anna', 'Annabel')).text).toBe('ann');
    expect(parse('ann beach', 'en', people('Anna Maria')).person).toEqual({ id: 'p_1', name: 'Anna Maria' });
  });

  it('works without a persona index', () => {
    expect(parse('Anna beach', 'en', null)).toMatchObject({ person: null, text: 'Anna beach' });
  });
});

describe('parseAlbumQuery: countries', () => {
  it('turns a localised country name into its code', () => {
    const p = parse('İzlanda', 'tr');
    expect(p.countries).toEqual(['IS']);
    expect(p.text).toBe('');
  });

  it('matches without case or accents and across two tokens', () => {
    expect(parse('izlanda', 'tr').countries).toEqual(['IS']);
    expect(parse('new zealand beach').countries).toEqual(['NZ']);
    expect(parse('new zealand beach').text).toBe('beach');
  });

  it('keeps at most three countries', () => {
    expect(parse('France Spain Italy Greece').countries).toEqual(['FR', 'ES', 'IT']);
    expect(parse('France Spain Italy Greece').text).toBe('Greece');
  });
});

describe('albumSearchParams', () => {
  it('sends q, from, to, tz_offset and cc, never the person', () => {
    const p = parse('Anna Maria beach 2024 İzlanda', 'tr', people('Anna Maria'));
    expect(p.person?.id).toBe('p_1');
    const params = albumSearchParams(p, 600);
    const s = params.toString();
    expect(s).not.toMatch(/anna/i);
    expect(s).not.toMatch(/maria/i);
    expect(s).not.toContain('p_1');
    expect([...params.keys()].sort()).toEqual(['cc', 'from', 'q', 'to', 'tz_offset']);
    expect(params.get('q')).toBe('beach');
    expect(params.get('from')).toBe(String(utc(2024, 1, 1)));
    expect(params.get('to')).toBe(String(utc(2024, 12, 31, 23, 59, 59)));
    expect(params.get('tz_offset')).toBe('600');
    expect(params.get('cc')).toBe('IS');
  });

  it('leaves out what the query does not have', () => {
    const params = albumSearchParams(parse('dog'), -300);
    expect([...params.keys()].sort()).toEqual(['q', 'tz_offset']);
    expect(params.get('tz_offset')).toBe('-300');
  });
});
