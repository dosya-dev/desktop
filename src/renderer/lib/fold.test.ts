import { describe, expect, it } from 'vitest';
import { foldForMatch, foldText } from './fold';

// Names on the left are found by every text on the right, whatever keyboard or
// computer either of them came from. The server's own search finds these too.
const FOUND: [string, string[]][] = [
  ['İstanbul raporu.pdf', ['istanbul', 'Istanbul', 'İSTANBUL', 'İstanbul'.normalize('NFD'), 'İstanbul'.toLowerCase()]],
  ['İstanbul raporu.pdf'.normalize('NFD'), ['istanbul', 'İstanbul', 'İSTANBUL RAPORU']],
  ['ISTANBUL.txt', ['istanbul', 'İstanbul']],
  ['Diyarbakır.pdf', ['DİYARBAKIR', 'diyarbakır', 'Diyarbakir']],
  ['ızgara.jpg', ['Izgara', 'ızgara', 'IZGARA']],
  ['IŞIK.txt', ['ışık', 'Işık', 'IŞIK'.normalize('NFD')]],
  ['IBAN ve satış.pdf', ['iban ve satış', 'Iban ve Satış', 'IBAN VE SATIŞ']],
  ['Überblick.txt'.normalize('NFD'), ['überblick', 'ÜBERBLICK']],
  ['ΙΣΟΛΟΓΙΣΜΟΣ.xlsx', ['ισολογισμος', 'ισολογισμοσ', 'ς']],
  ['МОСКВА.png', ['москва']],
  ['VI\u00CA\u0323T NAM.docx', ['việt nam', 'vi\u00EA\u0323t']],
  ['\u212Bngström.txt', ['ångström', 'ÅNGSTRÖM']],
  ['한글 문서.hwp'.normalize('NFD'), ['한글', '문서'.normalize('NFD')]],
];

describe('foldForMatch', () => {
  it.each(FOUND)('%s is found by what people type for it', (name, queries) => {
    for (const q of queries) expect(foldForMatch(name).includes(foldForMatch(q)), q).toBe(true);
  });

  it('keeps other letters apart', () => {
    expect(foldForMatch('Resume.pdf')).not.toContain(foldForMatch('résumé'));
    expect(foldForMatch('isik')).not.toBe(foldForMatch('ışık'));
  });
});

describe('foldText', () => {
  it('leads from every place in the folded text back to the text it came from', () => {
    for (const [name, queries] of FOUND) {
      const text = `İİ 🙂 ${name} İ é ${name}`;
      const { folded, from, to } = foldText(text);
      expect(folded).toBe(foldForMatch(text));
      for (const q of queries) {
        const needle = foldForMatch(q);
        for (let i = folded.indexOf(needle); i !== -1; i = folded.indexOf(needle, i + needle.length)) {
          expect(foldForMatch(text.slice(from(i), to(i + needle.length))), `${q} in ${name}`).toBe(needle);
        }
      }
    }
  });

  it('is quick on a long text with accents of its own', () => {
    const { folded, from } = foldText('İstanbul é '.repeat(100_000));
    let last = -1;
    for (let i = folded.indexOf('istanbul'); i !== -1; i = folded.indexOf('istanbul', i + 1)) last = from(i);
    expect(last).toBeGreaterThan(1_000_000);
  }, 5_000);
});
