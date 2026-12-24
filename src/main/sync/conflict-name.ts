/**
 * Naming for conflict copies.
 *
 * When both sides changed the same file since the last sync, the safe move is
 * to keep both and let the user choose - the alternative is silently throwing
 * away somebody's edit. The copy's name has to answer the question the user
 * will actually ask when they see two files: WHEN did this fork, and WHERE did
 * the other version come from.
 *
 * Hence date, time and device, in that order. Seconds matter: a fast
 * edit-sync-edit cycle produces two conflicts on the same day from the same
 * machine, and a date alone would collide. If even the second collides, a
 * numeric suffix breaks the tie rather than overwriting - which would destroy
 * the very edit this exists to preserve.
 *
 * Pure (the clock, the hostname and the "does this exist" check are all
 * injected) so the rules are testable without a filesystem.
 */

/** Split a FILE NAME into base and extension. */
export function splitExtension(fileName: string): { base: string; ext: string } {
  const dotIdx = fileName.lastIndexOf(".");
  // dotIdx > 0 guards dotfiles (".env" is all base, no extension).
  if (dotIdx <= 0) return { base: fileName, ext: "" };
  return { base: fileName.substring(0, dotIdx), ext: fileName.substring(dotIdx) };
}

/** "2026-08-21 14-33-05" - filename-safe, sorts chronologically. */
export function conflictStamp(at: Date): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())} ` +
    `${p(at.getHours())}-${p(at.getMinutes())}-${p(at.getSeconds())}`;
}

/** Strip characters that are illegal in a filename on any supported platform. */
function safeDevice(device: string): string {
  const cleaned = device.replace(/[\\/:*?"<>|]/g, "").trim();
  // The cut may leave the first half of a character that takes two units.
  return cleaned.length > 0 ? cleaned.slice(0, 40).replace(/[\uD800-\uDBFF]$/, "") : "another device";
}

/** The longest file name there is, on the server and on any disk. */
const MAX_NAME_LENGTH = 255;

/** What follows the last dot of a longer one is part of the name, not a file type. */
const MAX_EXTENSION_LENGTH = 32;

/** `base` with `tail` behind it, the base cut by whole characters when that is too long. */
export function withRoomFor(tail: string, base: string, ext: string, fits: (name: string) => boolean): string {
  if (fits(base + tail + ext)) return base + tail + ext;
  if (ext.length > MAX_EXTENSION_LENGTH) {
    base += ext;
    ext = "";
  }
  const chars = [...base];
  const cutTo = (n: number): string => chars.slice(0, n).join("").trimEnd() + tail + ext;
  let fitting = 1;
  let tooMany = chars.length;
  while (tooMany - fitting > 1) {
    const middle = (fitting + tooMany) >> 1;
    if (fits(cutTo(middle))) fitting = middle;
    else tooMany = middle;
  }
  return cutTo(fitting);
}

export interface ConflictNameInput {
  /** The file's name, WITHOUT its directory. */
  fileName: string;
  at: Date;
  device: string;
  /** True when that name is already taken in the same folder. */
  taken: (candidate: string) => boolean;
  /** True when the place the copy goes to can hold that name. The server's limit when left out. */
  fits?: (candidate: string) => boolean;
}

/**
 * The name for a conflict copy of `fileName`, guaranteed not to be `taken`.
 *
 * The extension is preserved so the copy still opens in the same application -
 * a conflict copy nobody can double-click is a conflict copy nobody reads. A
 * long name loses its end rather than its label: without room for the label
 * the copy could not be made at all, and the conflict would stay for good.
 */
export function conflictCopyName(input: ConflictNameInput): string {
  const { base, ext } = splitExtension(input.fileName);
  const label = `(conflict copy ${conflictStamp(input.at)} from ${safeDevice(input.device)})`;
  const fits = input.fits ?? ((name: string) => name.length <= MAX_NAME_LENGTH);
  const named = (number: string): string => withRoomFor(` ${label}${number}`, base, ext, fits);

  const first = named("");
  if (!input.taken(first)) return first;

  // Same file, same second, same device: number the copies rather than
  // overwrite one - losing an edit here would defeat the whole point.
  for (let n = 2; n < 1000; n++) {
    const candidate = named(` #${n}`);
    if (!input.taken(candidate)) return candidate;
  }
  // Pathological: fall back to something unique rather than returning a name
  // known to be taken.
  return named(` #${Date.now()}`);
}

/** Matches the label conflictCopyName() writes, with or without a #n tie-break. */
const COPY_LABEL = /\(conflict copy \d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2} from [^)]*\)/;

/** True when `fileName` is a conflict copy this engine (or another device) made. */
export function isConflictCopyName(fileName: string): boolean {
  return COPY_LABEL.test(fileName);
}

/** How long a path that was just kept-both waits before it may be again. */
export const AUTO_KEEP_BOTH_COOLDOWN_MS = 60 * 60 * 1000;

/**
 * Whether a keep-both pair may resolve this conflict on its own by writing a
 * conflict copy, or must leave it for the user.
 *
 * Automatic copies are only safe while they converge. A conflict copy that is
 * itself flagged again, or a path that comes back as a conflict right after
 * being kept-both, means the engine is looping: on 2026-10-15 a 16-file folder
 * grew to 10,600 files of "x (conflict copy ...) (conflict copy ...)" in three
 * hours, uploaded to the cloud as it went. Either sign stops the automatic
 * copy; the conflict still shows in Issues for the user to decide.
 */
export function mayAutoKeepBoth(input: { fileName: string; lastAutoAt: number | undefined; now: number }): boolean {
  if (isConflictCopyName(input.fileName)) return false;
  if (input.lastAutoAt !== undefined && input.now - input.lastAutoAt < AUTO_KEEP_BOTH_COOLDOWN_MS) return false;
  return true;
}
