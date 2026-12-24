import { describe, it, expect } from 'vitest';
import { collectMatchRanges } from './find-matches';

function el(html: string): HTMLElement {
  const d = document.createElement('div');
  d.innerHTML = html;
  return d;
}

describe('collectMatchRanges', () => {
  it('returns no ranges for an empty query', () => {
    expect(collectMatchRanges(el('hello'), '')).toEqual([]);
  });

  it('finds all case-insensitive matches in a single text node', () => {
    const ranges = collectMatchRanges(el('Hello hello HELLO'), 'hello');
    expect(ranges.length).toBe(3);
    expect(ranges[0].toString().toLowerCase()).toBe('hello');
  });

  it('finds matches that live in separate sibling text nodes', () => {
    const ranges = collectMatchRanges(el('foo <span>bar</span> foo'), 'foo');
    expect(ranges.length).toBe(2);
  });

  it('finds a match spanning across element boundaries', () => {
    const ranges = collectMatchRanges(el('ab<span>cd</span>ef'), 'bcde');
    expect(ranges.length).toBe(1);
    expect(ranges[0].toString()).toBe('bcde');
  });

  it('marks the word that was asked for in a Turkish text', () => {
    const box = el('İİİ İstanbul raporu: tutar 100 TL. İstanbul');
    const marked = (q: string) => collectMatchRanges(box, q).map((r) => r.toString());
    expect(marked('tutar')).toEqual(['tutar']);
    expect(marked('100 TL')).toEqual(['100 TL']);
    expect(marked('istanbul')).toEqual(['İstanbul', 'İstanbul']);
    expect(marked('ISTANBUL')).toHaveLength(2);
  });

  it('marks a word that a Mac stored in another spelling, with its accents', () => {
    const box = el('é <b>İzmir</b> ve <i>Üsküdar</i> é'.normalize('NFD'));
    const marked = (q: string) => collectMatchRanges(box, q).map((r) => r.toString().normalize('NFC'));
    expect(marked('izmir')).toEqual(['İzmir']);
    expect(marked('ÜSKÜDAR')).toEqual(['Üsküdar']);
    expect(marked('izmir ve üsk')).toEqual(['İzmir ve Üsk']);
  });
});
