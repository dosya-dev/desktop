// Ported from apps/web/src/lib/vcard.ts (reading only) - keep in sync with the web copy.
// The desktop viewer is read-only, so the half that writes
// (serializeVCards, applyEdits and what they need) is intentionally absent.

export interface VProp {
  name: string;                        // base name, uppercased (group stripped), e.g. "TEL"; '' for a line that is no property
  group: string | null;               // "item1" for grouped lines, else null
  params: Record<string, string[]>;   // uppercased keys → values
  head: string;                        // everything before the colon, as in the source
  value: string;                       // as in the source (escaped, encoded), folds removed
  raw: string;                         // the line as it stands in the file, folds and line end included
}

/** `line` is the property a row was read from (its index in `props`); a row the person added has none. */
export interface VPhone { type: string; value: string; line?: number; }
export interface VEmail { type: string; value: string; line?: number; }
export interface VAddress { type: string; value: string; }

export interface ParsedVCard {
  fullName: string;
  org: string | null;
  title: string | null;
  phones: VPhone[];
  emails: VEmail[];
  addresses: VAddress[];
  urls: string[];
  birthday: string | null;
  note: string | null;
  photo: { dataUrl: string } | null;
  props: VProp[];
  lead: string;                        // text above the first property: the BEGIN line and anything before it
  tail: string;                        // the END line and what follows it, up to the next card
}


// ── text escaping ──────────────────────────────────────────
function unescapeText(s: string): string {
  return s.replace(/\\([\\nN,;:])/g, (_, c: string) => (c === 'n' || c === 'N' ? '\n' : c));
}

// ── quoted-printable (vCard 2.1, what Android exports) ─────
const isQuotedPrintable = (params: VProp['params']) => !!params.ENCODING?.some((v) => v.toUpperCase() === 'QUOTED-PRINTABLE');

function decodeBytes(bytes: Uint8Array, charset?: string): string {
  if (charset) {
    try { return new TextDecoder(charset).decode(bytes); } catch { /* not a charset the browser knows */ }
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return new TextDecoder('windows-1252').decode(bytes); }
}
// Only ASCII belongs in quoted-printable; a file that has more in it keeps it.
function decodeQuotedPrintable(s: string, charset?: string): string {
  return s.replace(/[^\u0080-\uFFFF]+/g, (run) => {
    const bytes = run.replace(/=([0-9A-F]{2})|=$/gi, (_, hex?: string) => (hex ? String.fromCharCode(parseInt(hex, 16)) : ''));
    return decodeBytes(Uint8Array.from(bytes, (c) => c.charCodeAt(0)), charset);
  }).replace(/\r\n?/g, '\n');
}

// What a value says, for the screen.
function textOf(p: VProp, value = p.value): string {
  const text = unescapeText(value);
  return isQuotedPrintable(p.params) ? decodeQuotedPrintable(text, p.params.CHARSET?.[0]) : text;
}
// Split a structured value (N, ORG, ADR) on unescaped ';', then decode each part.
function splitStructured(p: VProp): string[] {
  return p.value.split(/(?<!\\);/).map((part) => textOf(p, part));
}

// ── lines ──────────────────────────────────────────────────
interface Line { raw: string; text: string }

// One entry per property. A property goes on in the next line of the file when
// that one starts with a space or tab (a fold), or when it is quoted-printable
// and breaks off with "=": then the next line counts from its first character.
// A BEGIN or END line is never the rest of a property, even after a cut-off one.
function splitLines(text: string): Line[] {
  const lines: { raw: string[]; text: string[] }[] = [];
  let quoted = false;
  for (const raw of text.match(/[^\r\n]*(?:\r?\r?\n|\r)|[^\r\n]+$/g) ?? []) {
    const line = raw.replace(/[\r\n]+$/, '');
    const cur = lines[lines.length - 1];
    const last = cur ? cur.text[cur.text.length - 1] : '';
    if (cur && quoted && last.endsWith('=') && !/^\s*(BEGIN|END):VCARD\s*$/i.test(line)) {
      cur.text[cur.text.length - 1] = last.slice(0, -1);
      cur.text.push(line);
      cur.raw.push(raw);
    } else if (cur && /^[ \t]/.test(line)) {
      cur.text.push(line.slice(1));
      cur.raw.push(raw);
    } else {
      lines.push({ raw: [raw], text: [line] });
      quoted = /QUOTED-PRINTABLE/i.test(line.slice(0, Math.max(headEnd(line), 0)));
    }
  }
  return lines.map((l) => ({ raw: l.raw.join(''), text: l.text.join('') }));
}

// ── property parsing ───────────────────────────────────────
// v2.1 may leave the name of a parameter out, e.g. TEL;HOME;VOICE.
function parseParam(seg: string): { key: string; values: string[] } {
  const eq = seg.indexOf('=');
  const bare = /^(QUOTED-PRINTABLE|BASE64|[78]BIT)$/i.test(seg) ? 'ENCODING' : 'TYPE';
  return {
    key: eq === -1 ? bare : seg.slice(0, eq).toUpperCase(),
    values: seg.slice(eq + 1).split(',').map((v) => v.replace(/^"|"$/g, '')),
  };
}
function parseParams(segments: string[]): Record<string, string[]> {
  const params: Record<string, string[]> = {};
  for (const seg of segments) {
    if (!seg) continue;
    const { key, values } = parseParam(seg);
    (params[key] ??= []).push(...values);
  }
  return params;
}

// The head at its semicolons: the name of the line, then its parameters. A quoted
// one may hold a semicolon; a quote that never closes is just a character.
function splitHead(head: string): string[] {
  const out: string[] = [];
  let quoted = false;
  for (const part of head.split(';')) {
    if (quoted) out[out.length - 1] += `;${part}`;
    else out.push(part);
    if (part.split('"').length % 2 === 0) quoted = !quoted;
  }
  return quoted ? head.split(';') : out;
}

// The colon that ends the head: the first one that is not inside a quoted parameter.
function headEnd(line: string): number {
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') quoted = !quoted;
    else if (line[i] === ':' && !quoted) return i;
  }
  return line.indexOf(':');
}

function parseLine({ raw, text }: Line): VProp {
  const colon = headEnd(text);
  // Not a property: shown nowhere, but still a line of the file.
  if (colon === -1) return { name: '', group: null, params: {}, head: '', value: '', raw };
  const head = text.slice(0, colon);
  const segments = splitHead(head);
  let nameSeg = segments[0];
  let group: string | null = null;
  const dot = nameSeg.indexOf('.');
  if (dot !== -1) {
    group = nameSeg.slice(0, dot);
    nameSeg = nameSeg.slice(dot + 1);
  }
  return {
    name: nameSeg.toUpperCase(),
    group,
    params: parseParams(segments.slice(1)),
    head,
    value: text.slice(colon + 1),
    raw,
  };
}

// ── type labels ────────────────────────────────────────────
// The words that name a type, strongest first, with the label each one gets,
// and the words to skip: they say something else about the line.
interface TypeWords { labels: Record<string, string>; skip: string[] }
const PHONE_WORDS: TypeWords = {
  labels: { CELL: 'mobile', MOBILE: 'mobile', IPHONE: 'mobile', WORK: 'work', HOME: 'home', FAX: 'fax', MAIN: 'main' },
  skip: ['VOICE', 'PREF', 'INTERNET', 'CANONICAL'],
};
const EMAIL_WORDS: TypeWords = { labels: { HOME: 'home', WORK: 'work' }, skip: ['INTERNET', 'PREF'] };

// The word that decides the label of a line, spelled as the line spells it.
function typeWord(types: string[], words: TypeWords): string | undefined {
  for (const known of Object.keys(words.labels)) {
    const hit = types.find((t) => t.toUpperCase() === known);
    if (hit) return hit;
  }
  return types.find((t) => t && !words.skip.includes(t.toUpperCase()));
}
function typeLabel(types: string[], words: TypeWords): string {
  const word = typeWord(types, words);
  return word ? words.labels[word.toUpperCase()] ?? word.toLowerCase() : 'other';
}

function photoDataUrl(prop: VProp): string {
  if (prop.value.startsWith('data:')) return prop.value;
  const t = (prop.params.TYPE?.[0] ?? 'JPEG').toUpperCase();
  const mime = t.includes('PNG') ? 'image/png' : t.includes('GIF') ? 'image/gif' : t.includes('WEBP') ? 'image/webp' : 'image/jpeg';
  return `data:${mime};base64,${prop.value}`;
}

function formatAddress(p: VProp): string {
  const [po, ext, street, city, region, postal, country] = splitStructured(p);
  const streetLine = [po, ext, street].filter(Boolean).join(' ');
  const cityLine = [city, [region, postal].filter(Boolean).join(' ').trim()].filter(Boolean).join(', ');
  return [streetLine, cityLine, country].filter(Boolean).join(', ');
}

// ── build the display view from raw props ──────────────────
function fromProps(props: VProp[], lead: string, tail: string): ParsedVCard {
  const first = (name: string) => props.find((p) => p.name === name);
  const all = (name: string) => props.filter((p) => p.name === name);
  const text = (name: string) => { const p = first(name); return p ? textOf(p) : null; };
  const rows = (name: string, words: TypeWords) => props.flatMap((p, line) =>
    (p.name === name ? [{ type: typeLabel(p.params.TYPE ?? [], words), value: textOf(p), line }] : []));

  let fullName = text('FN') ?? '';
  if (!fullName && first('N')) {
    const [family, given] = splitStructured(first('N')!);
    fullName = [given, family].filter(Boolean).join(' ').trim();
  }
  const orgProp = first('ORG');
  const org = orgProp ? (splitStructured(orgProp).find(Boolean) ?? null) : null;
  const photoProp = first('PHOTO');

  return {
    fullName,
    org,
    title: text('TITLE'),
    phones: rows('TEL', PHONE_WORDS),
    emails: rows('EMAIL', EMAIL_WORDS),
    addresses: all('ADR').map((p) => ({ type: typeLabel(p.params.TYPE ?? [], PHONE_WORDS), value: formatAddress(p) })),
    urls: all('URL').map((p) => textOf(p)),
    birthday: text('BDAY'),
    note: text('NOTE'),
    photo: photoProp ? { dataUrl: photoDataUrl(photoProp) } : null,
    props,
    lead,
    tail,
  };
}

// ── public API ─────────────────────────────────────────────
export function parseVCards(text: string): ParsedVCard[] {
  const cards: ParsedVCard[] = [];
  let lead = '';
  let cur: VProp[] | null = null;
  const close = (tail: string) => {
    cards.push(fromProps(cur ?? [], lead, tail));
    lead = '';
    cur = null;
  };
  // Tolerate a missing END: it is still a contact, unless there is nothing in it.
  const closeUnended = () => {
    if (cur?.some((p) => p.name)) close('');
    else lead += cur?.map((p) => p.raw).join('') ?? '';
    cur = null;
  };
  for (const line of splitLines(text)) {
    const upper = line.text.trim().toUpperCase();
    if (upper === 'BEGIN:VCARD') {
      closeUnended();
      lead += line.raw;
      cur = [];
    } else if (cur === null) {
      if (cards.length) cards[cards.length - 1].tail += line.raw;
      else lead += line.raw;
    } else if (upper === 'END:VCARD') close(line.raw);
    else cur.push(parseLine(line));
  }
  closeUnended();
  if (cards.length) cards[cards.length - 1].tail += lead;
  return cards;
}
