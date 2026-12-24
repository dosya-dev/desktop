// Ported from apps/web/src/lib/share-recipients.test.ts - keep in sync. Its name
// ends in .tsx because the shared package is only found by the runner that takes
// those (see vitest.config.ts).
import { describe, it, expect } from 'vitest';
import { canMailTo, splitEmails, splitPasted } from './share-recipients';
import { validateEmail } from '@dosya-dev/shared';

const ADA = 'ada.lovelace@example.com';
const GRACE = 'grace.hopper@example.org';

/** Pastes `text` into a field that holds `had`, over what stands there from `at` to `to`. */
function paste(text: string, had = '', at = had.length, to = at) {
  const value = (had.slice(0, at) + text + had.slice(to)).replace(/\n/g, ' ').trim();
  return splitPasted(value, had, text, validateEmail);
}

// Glued together, or cut, an address is the one of somebody else.
describe('two pieces of text never become one address', () => {
  it.each(['Ada', 'Ada Lovelace', 'ada@example', '@adalovelace', 'CTO @ Example.io', 'Ada <'])('wherever one is pasted into "%s"', (had) => {
    const texts: [string, string[]][] = [
      [ADA, [ADA]],
      [`Ada Lovelace <${ADA}>`, [ADA]],
      [`Ada\t${ADA}\nGrace\t${GRACE}`, [ADA, GRACE]],
    ];
    for (const [text, people] of texts) {
      for (let at = 0; at <= had.length; at++) {
        for (let to = at; to <= had.length; to++) {
          const left = `${had.slice(0, at)} ${had.slice(to)}`.split(/[\s<>]+/).filter(Boolean).join(' ');
          expect(paste(text, had, at, to), `"${text}" over ${at} to ${to}`).toEqual({ found: people, rest: left });
        }
      }
    }
  });

  it('when the page does not hear of the paste, and has only the field before and after', () => {
    expect(splitPasted(`Ada${ADA}`, 'Ada', '', validateEmail)).toEqual({ found: [ADA], rest: 'Ada' });
    expect(splitPasted(`${ADA} Grace`, 'Grace', '', validateEmail)).toEqual({ found: [ADA], rest: 'Grace' });
    expect(splitPasted(ADA, '', '', validateEmail)).toEqual({ found: [ADA], rest: '' });
  });

  it('when the browser has written the domain in Latin letters', () => {
    expect(splitPasted('adainfo@xn--bcher-kva.example.com', 'ada', 'info@b\u00fccher.example.com', validateEmail))
      .toEqual({ found: ['info@xn--bcher-kva.example.com'], rest: 'ada' });
  });

  it('but the halves of an address do, and a letter that was missing', () => {
    expect(paste('@example.com', 'ada.lovelace')).toEqual({ found: [ADA], rest: '' });
    expect(paste('ada.lovelace@', 'example.com', 0)).toEqual({ found: [ADA], rest: '' });
    expect(paste('.lovelace@example.com', 'ada')).toEqual({ found: [ADA], rest: '' });
    expect(paste('.uk', 'ada@example.co')).toEqual({ found: ['ada@example.co.uk'], rest: '' });
    // In the middle of a word it is a correction, and stays in the field as if it had been typed.
    expect(paste('a', 'ada@exmple.com', 6)).toEqual({ found: [], rest: 'ada@example.com' });
  });
});

describe('a pasted address is taken whole or not at all', () => {
  it('whatever sign is in it, unless it is one that ends a word', () => {
    const ends = /[\p{Ps}\p{Pe}"\u201c\u201d\u201f\u00ab\u00bb\u2039\u203a|<>,;:\u060c\u061b\u061f\u06d4\u0964\u0965\u3001\u3002\uff01\uff02\uff0c\uff1a\uff1b\uff1c\uff1e\uff1f\uff5c\uff61\uff64]/u;
    const cut: string[] = [];
    for (let i = 0x21; i < 0x10000; i++) {
      const sign = String.fromCharCode(i);
      if (/[\p{L}\p{N}\p{Cn}\p{Cs}\p{Co}\s]/u.test(sign) || ends.test(sign)) continue;
      const inTheName = paste(`ada${sign}lovelace@example.com`).found;
      const inTheDomain = paste(`ada@physics.uni${sign}bonn.example`).found;
      if (inTheName.includes('lovelace@example.com') || inTheDomain.includes('ada@physics.uni')) cut.push(sign);
    }
    expect(cut).toEqual([]);
  }, 30_000);

  it.each([
    ['the hyphen of a typesetter', 'ada.lovelace@uni\u2010bonn.example', ['ada.lovelace@uni-bonn.example']],
    ['the escapes of a text program', 'ada\\.lovelace@example\\.com', [ADA]],
    ['signs against robots', 'ada.lovelace[@]example[.]com', [ADA]],
    ['unseen marks inside', 'ada.lovelace@\u200bexample.\u2060com', [ADA]],
    ['endings of the language', `${ADA}'dan, ${GRACE}\u2019un`, [ADA, GRACE]],
    ['a Chinese full stop behind it', `${ADA}\u3002\u8c22\u8c22`, [ADA]],
    ['pictures around it', `\ud83c\udde9\ud83c\uddea${ADA} \ud83d\udc69\ud83c\udffd\u200d\ud83d\udcbb${GRACE}\ud83d\udce7`, [ADA, GRACE]],
    ['the lines of a tree before it', `\u251c\u2500 ${ADA}\n\u2514\u2500${GRACE}`, [ADA, GRACE]],
    ['a link beside it that has a sign in', `https://ada:secret@files.example.com/x https://maps.example.com/@52.52,13.40 ${ADA}`, [ADA]],
    ['wide letters in its domain', 'ada.lovelace@\uff45\uff58\uff41\uff4d\uff50\uff4c\uff45.com', [ADA]],
    ['a letter in its domain that is written apart from its dots', 'info@bu\u0308cher.example.com', ['info@xn--bcher-kva.example.com']],
  ])('with %s', (_what, text, people) => {
    expect(paste(text)).toEqual({ found: people, rest: '' });
  });

  it.each([
    ['a letter lost', 'j\ufffdrgen@example.com'],
    ['its letters in the wrong code', 'm\u00c3\u00bcller@example.com'],
    ['bullets over its letters', 'a\u2022\u2022\u2022n@example.com'],
    ['its beginning cut off', '...velace@example.com'],
    ['its end cut off, in Japanese', 'ada@example.co\u30fb\u30fb\u30fb'],
    ['a question mark for a letter', 'info@sm?rgas.example.com'],
    ['a dash in its domain', 'ada@my\u2014shop.example.com'],
    ['a domain before it, as Windows writes it', 'CORP\\ada@example.com'],
    ['a line break before it that was written out', 'Ada\\nada@example.com'],
    ['the next one run on to it', 'ada@example.comgrace@example.org'],
  ])('not at all with %s', (_what, text) => {
    expect(paste(text)).toEqual({ found: [], rest: text });
    expect(paste(`Joan\tjoan@example.com\nAda\t${text}`)).toEqual({ found: ['joan@example.com'], rest: text });
    // Left in the field it comes to the list like a typed one. The last check is before it is sent.
    expect(splitEmails(text).found.filter((e) => canMailTo(e, validateEmail))).toEqual([]);
  });
});

it('knows the addresses no mail gets to, also the ones the server takes', () => {
  const good = [ADA, "pat.o'brien@example.com", '_ada+news@mail.example.co.uk', 'ada..l@example.jp', 'info@b\u00fccher.example.com', 'info@xn--bcher-kva.example.com'];
  const bad = ['', 'ada', 'ada@example', 'ada@example.com.', 'ada@@example.com', '.lovelace@example.com', '***lace@example.com', 'youtube.com/@ada.lovelace', 'ada@my\u2014shop.com', 'ada@exam\u00adple.com'];
  expect([...good, ...bad].filter((e) => canMailTo(e, validateEmail))).toEqual(good);
});

it('reads a list of twenty thousand people', () => {
  const list = Array.from({ length: 20_000 }, (_, i) => `Ada ${i} <ada.${i}@example.com>`);
  expect(paste(list.join('\n')).found).toHaveLength(20_000);
});
