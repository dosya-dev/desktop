/**
 * Sidecar captions: a subtitle file that sits next to the video in the same
 * folder, named after it. `Trip.mp4` picks up `Trip.vtt` or `Trip.srt`, and
 * language-tagged ones such as `Trip.en.vtt` or `Trip.tr.srt`.
 *
 * Everything here is pure (no fetch, no DOM) so hosts and tests can use it
 * directly. The player itself only ever sees WebVTT through a <track>; an SRT
 * file is converted first with srtToVtt.
 */

/** A subtitle track the player shows through a <track> element. */
export interface CaptionTrack {
  /** A WebVTT resource, usually an object URL the host created and will revoke. */
  src: string;
  /** BCP 47 language of the cues, when known. */
  srclang?: string;
  /** What a track menu calls it. */
  label: string;
  /** Default 'subtitles'. */
  kind?: 'subtitles' | 'captions';
}

/** The fields of a folder listing row that discovery reads. */
export interface SidecarFile {
  id: string;
  name: string;
  size_bytes?: number;
}

export interface SidecarCandidate<F extends SidecarFile = SidecarFile> {
  file: F;
  format: 'vtt' | 'srt';
  /** The language tag from the name (`Trip.en.vtt` -> 'en'), or null when untagged. */
  lang: string | null;
}

/** Bigger than any real subtitle file; anything over this is not fetched. */
export const MAX_CAPTION_BYTES = 5 * 1024 * 1024;
/** At most this many tracks per video. */
export const MAX_CAPTION_TRACKS = 8;

const LANG_TAG = /^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})*$/i;

const stem = (name: string) => {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
};

function canonicalLang(tag: string): string | null {
  if (!LANG_TAG.test(tag)) return null;
  try {
    return Intl.getCanonicalLocales(tag.replace(/_/g, '-'))[0] ?? null;
  } catch {
    return null;
  }
}

/** 3: the UI language exactly, 2: same base language, 1: untagged, 0: another language. */
function score(lang: string | null, ui: string): number {
  if (!lang) return 1;
  const a = lang.toLowerCase();
  const b = ui.toLowerCase();
  if (a === b) return 3;
  if (a.split('-')[0] === b.split('-')[0]) return 2;
  return 0;
}

/**
 * The caption files for `video` among `files` (its folder's listing), best
 * first: the UI language, then the same base language, then an untagged file,
 * then the rest by name. One per language; a .vtt beats an .srt of the same
 * language. Names compare without case.
 */
export function findSidecarCaptions<F extends SidecarFile>(video: SidecarFile, files: readonly F[], uiLang: string): SidecarCandidate<F>[] {
  const base = stem(video.name).toLowerCase();
  if (!base) return [];
  const byLang = new Map<string, SidecarCandidate<F>>();
  for (const file of files) {
    if (file.id === video.id) continue;
    if (file.size_bytes != null && file.size_bytes > MAX_CAPTION_BYTES) continue;
    const m = /^(.*)\.(vtt|srt)$/i.exec(file.name);
    if (!m) continue;
    const format = m[2].toLowerCase() as 'vtt' | 'srt';
    const rest = m[1];
    let lang: string | null = null;
    if (rest.toLowerCase() !== base) {
      const dot = rest.lastIndexOf('.');
      if (dot <= 0 || rest.slice(0, dot).toLowerCase() !== base) continue;
      lang = canonicalLang(rest.slice(dot + 1));
      if (!lang) continue;
    }
    const key = lang?.toLowerCase() ?? '';
    const have = byLang.get(key);
    if (!have || (have.format === 'srt' && format === 'vtt')) byLang.set(key, { file, format, lang });
  }
  return [...byLang.values()]
    .sort((a, b) => score(b.lang, uiLang) - score(a.lang, uiLang) || a.file.name.localeCompare(b.file.name))
    .slice(0, MAX_CAPTION_TRACKS);
}

/** A track's label: the language's own name in the UI language, or the file name when untagged. */
export function captionLabel(candidate: SidecarCandidate, uiLang: string): string {
  if (!candidate.lang) return candidate.file.name;
  try {
    return new Intl.DisplayNames([uiLang], { type: 'language' }).of(candidate.lang) ?? candidate.lang;
  } catch {
    return candidate.lang;
  }
}

const TIME = /(\d+):(\d{1,2}):(\d{1,2})[,.](\d{1,3})/;

function vttTime(t: string): string | null {
  const m = TIME.exec(t.trim());
  if (!m) return null;
  const [, h, min, s, ms] = m;
  return `${h.padStart(2, '0')}:${min.padStart(2, '0')}:${s.padStart(2, '0')}.${ms.padEnd(3, '0')}`;
}

/**
 * SubRip (.srt) to WebVTT. Keeps cue numbers as cue ids, rewrites the
 * timestamps (comma to dot, padded), drops SRT's X1/Y1 box coordinates,
 * <font> tags and {\an8}-style override codes, and skips blocks with no
 * readable timing. Text that already is WebVTT comes back with its line
 * endings normalised.
 */
export function srtToVtt(srt: string): string {
  const text = srt.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  if (/^WEBVTT(?:[ \t\n]|$)/.test(text)) return text;
  const cues: string[] = [];
  for (const block of text.split(/\n[ \t]*\n/)) {
    const lines = block.split('\n').filter((l) => l.trim() !== '');
    const at = lines.findIndex((l) => l.includes('-->'));
    if (at < 0) continue;
    const [from, to] = lines[at].split('-->');
    const start = vttTime(from);
    const end = vttTime(to ?? '');
    if (!start || !end) continue;
    const id = at > 0 ? lines[at - 1].trim() : '';
    const body = lines
      .slice(at + 1)
      .map((l) => l.replace(/<\/?font[^>]*>/gi, '').replace(/\{\\[^}]*\}/g, '').replace(/-->/g, '->'))
      .join('\n')
      .trim();
    if (!body) continue;
    cues.push(`${id && !id.includes('-->') ? `${id}\n` : ''}${start} --> ${end}\n${body}`);
  }
  return `WEBVTT\n\n${cues.join('\n\n')}${cues.length ? '\n' : ''}`;
}

/**
 * Fetches each candidate through the host's own (authenticated) reader,
 * converts SRT, and hands back WebVTT tracks as object URLs, best first.
 * A file that fails to load is skipped. The caller owns the URLs: revoke them
 * with revokeCaptionTracks when the video closes. If `signal` has aborted by
 * the time the files are read, no URL is made and nothing is returned.
 */
export async function loadCaptionTracks<F extends SidecarFile>(
  candidates: readonly SidecarCandidate<F>[],
  uiLang: string,
  readText: (file: F, signal: AbortSignal) => Promise<string>,
  signal: AbortSignal,
): Promise<CaptionTrack[]> {
  const loaded = await Promise.all(candidates.map(async (c) => {
    try {
      const raw = await readText(c.file, signal);
      return { c, vtt: c.format === 'srt' ? srtToVtt(raw) : raw.replace(/^\uFEFF/, '') };
    } catch {
      return null;
    }
  }));
  if (signal.aborted) return [];
  const tracks: CaptionTrack[] = [];
  for (const item of loaded) {
    if (!item || !/^WEBVTT/.test(item.vtt)) continue;
    const src = URL.createObjectURL(new Blob([item.vtt], { type: 'text/vtt' }));
    tracks.push({ src, kind: 'subtitles', label: captionLabel(item.c, uiLang), ...(item.c.lang ? { srclang: item.c.lang } : {}) });
  }
  return tracks;
}

/** Revokes the object URLs loadCaptionTracks made. */
export function revokeCaptionTracks(tracks: readonly CaptionTrack[]): void {
  for (const t of tracks) URL.revokeObjectURL(t.src);
}
