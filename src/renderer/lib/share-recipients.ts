// apps/web/src/lib/share-recipients.ts
//
// Reads the recipients field of the share dialog. An address that loses a part
// of itself, or takes on a part of what stands beside it, is the address of
// somebody else, and the share goes there. So only what is surely an address
// becomes one. The rest stays in the field to be seen.
//
// This file is copied VERBATIM into desktop (test-all diffs the two, as it does
// archive-save.ts). It therefore imports nothing: the server's own rule for an
// address is handed in.

/** `validateEmail` of the shared policy: null when the server takes the address. */
type Check = (email: string) => string | null;

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** What stands between addresses. The brackets too: mail apps copy a contact as `Ada <ada@example.com>`. */
const BETWEEN = /[,;\s<>]+/;

/**
 * What ends a word of a pasted text: spaces, brackets, double quotes, commas and
 * the like in other scripts. A sign that is not listed stays in its word: cut
 * there, "o’brien@" or "joan@gmail.co…" would become the address of
 * somebody else, and whole it is none.
 */
const ENDS = String.raw`\s\p{Ps}\p{Pe}"\u201c\u201d\u201f\u00ab\u00bb\u2039\u203a|<>,;\u060c\u061b\u061f\u06d4\u0964\u0965\u3001\u3002\uff01\uff02\uff0c\uff1b\uff1c\uff1e\uff1f\uff5c\uff61\uff64`;
/**
 * A link is one word, with its colons. A Chinese full stop with Latin letters
 * behind it stands for the dot of an address, and does not end the word.
 */
const PASTED_WORD = new RegExp(String.raw`[a-z][a-z\d+.-]*://[^${ENDS}]+|(?:[^${ENDS}:\uff1a]|[\u3002\uff61](?=[a-z\d\u3002\uff61]))+`, 'giu');

/** Something was cut off here, or hidden: "…", two dots or bullets in a row, three stars. */
const HIDDEN = /([.\u00b7\u2022\u2219\u22c5\u30fb\u25a0-\u25ff])\1|\*{3}|[\u2025\u2026\u22ef]/u;
/** Little pictures and arrows. Not a letter in a circle, the sign for a lost letter, or a block that blacks one out. */
const PICTURE = String.raw`(?![\ufffd\u2580-\u259f\p{Alphabetic}])\p{So}|[\u{1f3fb}-\u{1f3ff}\u2190-\u21ff\u25a0-\u25ff]|[\ufe0e\ufe0f\u20e3\u200d]`;
/** What clings to the front of an address: a dash, a quote, a star, a bullet, the number of a list. */
const IN_FRONT = new RegExp(String.raw`^(?:[-'\x60*/\u00a1\u00ad\u00b7\u00bf\u2012-\u2015\u2018\u2019\u201b\u2022\u2023\u2043\u2212\u2219\u22c5\u30fb]|${PICTURE}|\p{No}|\d\ufe0f?\u20e3|\p{Nd}{1,3}\uff0e)+`, 'u');
/** What clings to its end. No hyphen: there the line was cut, and the address goes on in the next one. */
const BEHIND = new RegExp(String.raw`(?:[.!?'\x60*/\\\u00ad\u00b7\u0387\u2018\u2019\u2122\u30fb\uff0e]|${PICTURE})+$`, 'u');
/** An ending of the language: "ada@example.com's", in Turkish "ada@example.com'dan". */
const ENDING = /['\u2019\u02bc\uff07]\p{L}{1,6}$/u;

/** Marks for the direction of a text and for its line breaks. Nobody sees them. */
const MARKS = String.raw`[\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f]+`;
/**
 * They go, unless one is all that keeps an address apart from the name or the
 * number in front of it, or from the word behind it.
 */
const UNSEEN = new RegExp(String.raw`([\p{L}\p{N}]${MARKS}(?=[\p{L}\p{N}])|\.${MARKS}(?=[^\s@]{1,64}@))|${MARKS}`, 'gu');

/**
 * No mail gets there, though the server takes them: it sees to it that a domain
 * can be written in Latin letters, and that works with a dash or a bullet in it.
 */
const NO_ADDRESS = /^\.|\/@|\*{3}|[^!-~\p{L}\p{M}\p{Nd}\p{Nl}\u00b7\u30fb\u200c\u200d]/u;
/** A link, or a name on some other service: "@ada", "@ada@mastodon.example", "youtube.com/@ada". */
const NO_PERSON = /^https?:|\/@|^@(?!.*\.\p{L}{2})[^@]*$|^@[^@]+@[^@]+$/iu;
/** An "@" with something on both sides: an address, right or wrong. */
const WHOLE = /[^\s@]@[^\s@]/;

export interface SplitEmails { found: string[]; rest: string }

export const canMailTo = (email: string, check: Check): boolean => check(email) === null && !NO_ADDRESS.test(email);

/**
 * The addresses in what was typed, and the rest of it. The rest stays in the
 * field: a mistyped address that vanished would look as if it had been added,
 * and that person would never hear of the share.
 */
export function splitEmails(text: string): SplitEmails {
  const parts = text.split(BETWEEN).filter(Boolean);
  return {
    found: parts.filter((p) => EMAIL_REGEX.test(p)).map((p) => p.toLowerCase()),
    rest: parts.filter((p) => !EMAIL_REGEX.test(p)).join(' '),
  };
}

/**
 * Signs that stand for another one: the wide "@" of Chinese and Japanese
 * keyboards, the hyphens of a typesetter, "\_" as Markdown writes "_", and "[.]"
 * as an address is written against robots that collect them.
 */
const setRight = (text: string): string => text
  .replace(/[\uff20\ufe6b]/g, '@')
  .replace(/[\u2010\u2011]/g, '-')
  .replace(/\\([!-/:-@[-`{-~])/g, '$1')
  .replace(/[[({]([.@])[\])}]/g, '$1')
  .replace(/\ufeff/g, '\u2060')
  .replace(UNSEEN, (_, kept?: string) => kept ?? '');

/** A word without what clings to it. */
function bare(word: string, check: Check): string {
  if (!word.includes('@') || word.length > 320 || HIDDEN.test(word)) return word;
  const rid = word.replace(IN_FRONT, '').replace(BEHIND, '');
  const ended = rid.replace(ENDING, '');
  return canMailTo(ended, check) ? ended : rid;
}

/**
 * As the field hands over a typed address: a domain with letters of another
 * language comes in Latin ones. A private link compares letter by letter.
 */
function asTyped(email: string): string {
  const at = email.lastIndexOf('@') + 1;
  const domain = email.slice(at);
  return (email.slice(0, at) + (/^[!-~]+$/.test(domain) ? domain : new URL(`http://${domain}`).hostname)).toLowerCase();
}

/**
 * The addresses in a pasted text. It brings along what stood beside them (names,
 * bullets, numbers, "and"), and that goes, unless `all` is wanted. A word with
 * an "@" that is no address stays: it looks like a mistyped one.
 */
function readPasted(pasted: string, check: Check, all = false): SplitEmails {
  const text = setRight(pasted);
  const words = (text.match(PASTED_WORD) ?? []).map((w) => bare(w, check));
  const good = words.map((w) => canMailTo(w, check));
  // "ada @ example.com" is an address with spaces in it; the sign in "Ada @ Work" is not one.
  const apart = (i: number) => words[i] === '@' && /^[^@]+\.\p{L}{2}/u.test(words[i + 1] ?? '');
  const stays = (w: string, i: number) => all || (w.includes('@') && !NO_PERSON.test(w)) || apart(i - 1) || apart(i) || apart(i + 1);
  const found = words.filter((_, i) => good[i]).map(asTyped);
  const kept = words.filter((w, i) => !good[i] && stays(w, i));
  // Without any address, right or wrong, it is just a text and stays as it is.
  if (!found.length && !kept.some((w) => WHOLE.test(w))) return { found, rest: text };
  return { found, rest: kept.join(' ') };
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/**
 * The same for the field after a paste: `value` is what it holds now, `had` what
 * it held before. An address that was pasted never runs together with what stood
 * there: "Ada" and "ada@example.com" are not "adaada@example.com". But "ada" and
 * "@example.com" are the two halves of one address.
 */
export function splitPasted(value: string, had: string, pasted: string, check: Check): SplitEmails {
  const field = oneLine(value), before = oneLine(had);
  // In an older browser an add-on can keep the paste from us. Then it is what the field has more than before.
  const text = oneLine(pasted) || (field.startsWith(before) ? field.slice(before.length) : field.endsWith(before) ? field.slice(0, -before.length) : '');
  if (!text) return { found: [], rest: value };
  const came = readPasted(text, check);

  /** What stands in front of and behind the pasted text: it was in the field before. */
  const around = (piece: string): [string, string] | null => {
    for (let at = 0; piece && at <= before.length + 1; at++) {
      if (!field.startsWith(piece, at)) continue;
      const front = field.slice(0, at).trim(), back = field.slice(at + piece.length).trim();
      if (before.startsWith(front) && before.endsWith(back)) return [front, back];
    }
    return null;
  };
  // The browser has written the domain in Latin letters, if the field is one address with others in it.
  const [front, back] = around(text) ?? around(came.found.join(' ')) ?? [before, ''];
  // ".com" and ".lovelace@example.com" are nothing on their own: they go on with the word in front of them.
  const goesOn = !!front && /^\.[\p{L}\p{N}]/u.test(text);

  if (WHOLE.test(setRight(text)) && !goesOn) {
    const own = splitEmails(`${front} ${back}`);
    return { found: [...own.found, ...came.found], rest: [own.rest, came.rest].filter(Boolean).join(' ') };
  }
  // A piece put into the middle of a word corrects it, like typing.
  if (front && back) return { found: [], rest: setRight(field) };
  return readPasted(WHOLE.test(front || back) && !goesOn ? `${front} ${text} ${back}` : field, check, true);
}
