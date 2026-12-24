// Ported from apps/web/src/lib/fold.ts - keep in sync with the web copy.
/**
 * One spelling for every way a word can be typed or stored, for matching names
 * in the page as the server's search does: composed letters (a Mac stores "ü"
 * as two characters), Turkish İ, I, ı and i as one letter, small letters, one
 * Greek sigma. Accents still count.
 */
export function foldForMatch(text: string): string {
  return text.normalize('NFC').replace(/İ/g, 'i').toLowerCase().normalize('NFC').replace(/i\u0307|ı/g, 'i').replace(/ς/g, 'σ');
}

/** What the fold can make longer or shorter: a letter with marks of its own, Korean syllables in parts, letters with two spellings. */
const CLUSTER = /[\u1100-\u1112][\u1161-\u1175][\u11a8-\u11c2]?|\P{M}\p{M}+|[\u0958-\u095f\uf900-\ufaff]/gu;

export interface FoldedText {
  folded: string;
  /** Where in the text a match starts, or ends, that is at `i` in `folded`. */
  from(i: number): number;
  to(i: number): number;
}

/**
 * foldForMatch for a text in which a match has to be marked. The folded text can
 * have fewer characters, so each place in it leads back to one in the text. A
 * match that ends inside a letter takes in the whole letter.
 */
export function foldText(text: string): FoldedText {
  // Without marks the fold keeps every letter in its place.
  const plain = (s: string) => s.replace(/[İı]/g, 'i').toLowerCase().replace(/ς/g, 'σ');
  /** The letters that changed their length: [place in folded, length there, place in text, length there]. */
  const jumps: [number, number, number, number][] = [];
  let folded = '';
  let last = 0;
  for (const m of text.matchAll(CLUSTER)) {
    folded += plain(text.slice(last, m.index));
    const letter = foldForMatch(m[0]);
    if (letter.length !== m[0].length) jumps.push([folded.length, letter.length, m.index, m[0].length]);
    folded += letter;
    last = m.index + m[0].length;
  }
  folded += plain(text.slice(last));

  const place = (i: number, end: boolean): number => {
    // The last jump that begins before `i`, or at it.
    let lo = 0, hi = jumps.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (jumps[mid][0] <= i) lo = mid + 1; else hi = mid;
    }
    if (lo === 0) return i;
    const [f, fLength, o, oLength] = jumps[lo - 1];
    if (i === f) return o;
    if (i < f + fLength) return end ? o + oLength : o;
    return o + oLength + (i - f - fLength);
  };
  return { folded, from: (i) => place(i, false), to: (i) => place(i, true) };
}
