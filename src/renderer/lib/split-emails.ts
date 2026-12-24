import { isValidEmail } from "@dosya-dev/shared";

const QUOTES = "\"'“”„‘’";

/** The word without quotes around it and `mailto:` in front, as mail apps and web pages copy an address. */
function bareAddress(word: string): string {
  let start = 0;
  let end = word.length;
  while (end - start > 1 && QUOTES.includes(word[start]) && QUOTES.includes(word[end - 1])) { start++; end--; }
  return word.slice(start, end).replace(/^mailto:/i, "");
}

/**
 * What stands before `<address>`, without the contact's name: the text in
 * quotes, or the words since the last separator. A word with an @ is no name
 * but somebody else's address, perhaps a mistyped one, so it stays.
 */
function withoutName(before: string): string {
  let head = before.trimEnd();
  if (head.endsWith('"')) {
    const open = head.lastIndexOf('"', head.length - 2);
    if (!head.slice(open).includes("@")) head = head.slice(0, open);
  }
  const from = Math.max(head.lastIndexOf(","), head.lastIndexOf(";"), head.lastIndexOf("\n")) + 1;
  const at = head.lastIndexOf("@");
  if (at < from) return head.slice(0, from);
  const wordEnd = head.slice(at).search(/\s/);
  return wordEnd < 0 ? head : head.slice(0, at + wordEnd);
}

/**
 * The addresses in what was typed or pasted, once each, and the rest of it.
 * The rest stays in the field: a mistyped address that vanished would look as
 * if it had been added, and that person would never hear of the request. By
 * the server's own rule, because it leaves out what fails it.
 */
export function splitEmails(text: string): { found: string[]; rest: string } {
  const found = new Set<string>();
  const rest: string[] = [];
  const take = (piece: string) => {
    for (const word of piece.split(/[,;\s<>]+/)) {
      const address = bareAddress(word);
      if (isValidEmail(address)) found.add(address.toLowerCase());
      else if ([...address].some((c) => !QUOTES.includes(c))) rest.push(word);
    }
  };
  let last = 0;
  // Mail apps copy a contact as `Ada <ada@example.com>`.
  for (const m of text.matchAll(/<([^<>]*)>/g)) {
    const before = text.slice(last, m.index);
    const inside = m[1].trim();
    last = m.index + m[0].length;
    if (isValidEmail(bareAddress(inside))) {
      take(withoutName(before));
      take(inside);
    } else {
      take(before);
      // Still in its brackets, so that the name goes too once it is put right.
      if (inside && !/[,;\s]/.test(inside)) rest.push(`<${inside}>`);
      else take(inside);
    }
  }
  take(text.slice(last));
  return { found: [...found], rest: rest.join(" ") };
}
