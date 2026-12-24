// ── Shared ignore logic ─────────────────────────────────────────────
// One module for the initial scanner, the reconciler, both watchers and the
// engine's own checks, so an entry is either synced everywhere or skipped
// everywhere. Kept free of electron/chokidar imports and
// TS-parameter-property syntax so plain `node --test` can load it.
//
// The engine hard-codes ONLY what is technical or a security boundary, not a
// preference: its own temp markers, transient editor/office artifacts,
// virtual filesystems, and Git metadata (see PROTECTED_NAMES). Everything a
// user could legitimately want synced - node_modules, /bin, *.log - lives in
// the pair's excludedPatterns,
// which the sync-pair modal seeds with visible, removable defaults
// (SyncPage.tsx DEFAULT_EXCLUDED). The engine used to also hard-code those
// names invisibly, which (a) silently dropped /usr/bin-style folders because
// the match was name-anywhere, and (b) made the modal's chips a lie: deleting
// "node_modules" there changed nothing.

/**
 * Virtual filesystems, matched on the ABSOLUTE path so only the real mount
 * points are affected. Not a preference: entries there report bogus TB+
 * sizes, and reading some (e.g. /proc/kmsg) blocks forever, hanging the
 * hashing pipeline. The sync-pair modal states these are always skipped.
 */
const VIRTUAL_FS_ROOTS = new Set(["/proc", "/sys", "/dev", "/run"]);

/** Transient editor/office artifacts (Office/LibreOffice locks, backups). */
const IGNORED_PREFIXES = ["~$", ".~lock."];

/**
 * AppleDouble sidecars: macOS writes "._name" beside every file on volumes
 * that cannot hold extended attributes (SMB, FAT, exFAT, many USB sticks).
 * They are metadata about the user's file, not the file - syncing them
 * scatters unreadable 4 KB files across every other device and they change
 * on every Finder touch. Files only; a folder named "._x" is a real folder.
 */
const APPLEDOUBLE_PREFIX = "._";

/**
 * The name a small ".photo.jpg.icloud" file stands for, or null. "Optimise Mac
 * Storage" on macOS 13 and older takes a file off the disk and leaves that in
 * its place. The file is in iCloud, not deleted, and the stand-in is not the
 * file. A document that is a folder (.pages) gets one as well.
 */
export function icloudStandInFor(name: string): string | null {
  return /^\.(.+)\.icloud$/is.exec(name)?.[1] ?? null;
}

/** The name of the file iCloud leaves behind when it takes `name` off the disk. */
export const icloudStandInName = (name: string): string => `.${name}.icloud`;

/**
 * Names sync never creates, replaces, moves into, deletes, or uploads, in
 * any mode and whatever the pair's excludes say. A `.git` directory holds
 * hooks Git runs on the next commit, and a `.git` FILE redirects Git to
 * another metadata directory, so a workspace member who could place either
 * under someone's sync root could run code on their machine. The ".git"
 * chip in the sync-pair modal used to be the only guard, and removing it (or
 * a remote pass that never consulted it) wrote a remote
 * `.git/hooks/pre-commit` into a local repository (bounty 2026-11-07,
 * recheck 2026-11-11). Compared through foldName, so `.GIT`, an NFD
 * spelling, or a name padded with characters a filesystem ignores all count.
 */
const PROTECTED_NAMES = new Set([".git"]);

/**
 * Characters some filesystems drop when comparing names (HFS+ ignores
 * several zero-width and bidi controls). Stripped before a protected-name
 * comparison so `.g\u200Bit` cannot stand in for `.git`.
 */
const IGNORABLE_CHARS = /[\u00AD\u034F\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

/**
 * Comparison key for a name on a case-folding filesystem: NFC, then upper
 * and back to lower, so letters whose lower case is not the folded form
 * (U+017F long s, U+212A Kelvin sign) meet their ASCII twins the way APFS and
 * NTFS treat them. Over-matching is the safe direction for an exclude.
 */
export function foldName(name: string): string {
  return name.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
}

/**
 * The sync root's own trash folder: where a delete-local lands when the OS
 * trash refuses (deletion-guard.ts removeLocalFile). Never scanned, watched,
 * uploaded or written into from the server, at any depth or spelling.
 */
export const SYNC_TRASH_DIR = ".dosya-trash";

/**
 * The key a protected-name comparison uses: foldName without ignorable
 * characters, and with the spellings FAT, exFAT and NTFS collapse onto one
 * entry wherever the volume is mounted (Strix pentest 2026-12-01, F19): a
 * `:stream` suffix and trailing dots and spaces (Linux's exfat and vfat
 * drivers drop those too, so `.git.` opens `.git` there). Platform
 * independent on purpose: the filesystem, not the OS, decides the aliasing,
 * and over-matching a protected name only means it is not synced.
 */
function protectedKey(name: string): string {
  const folded = foldName(name.replace(IGNORABLE_CHARS, "")).replace(/:.*$/s, "");
  const trimmed = folded.replace(/[. ]+$/, "");
  return trimmed === "" ? folded : trimmed;
}

/**
 * Whether a (protectedKey'd) name has the 8.3 short-name shape a FAT/NTFS
 * volume gives `longName`: up to six characters of the long name without
 * dots or spaces, `~N`, an optional 3-character extension (`GIT~1` for
 * `.git`). Checked on every platform for the same reason as protectedKey.
 */
function isShortNameOf(key: string, longName: string): boolean {
  const m = /^([^~.]{1,6})~\d+(\.[^.]{0,3})?$/.exec(key);
  if (!m) return false;
  return longName.replace(/[. ]/g, "").slice(0, 6).startsWith(m[1]);
}

export function isSyncTrashName(name: string): boolean {
  const key = protectedKey(name);
  return key === SYNC_TRASH_DIR || isShortNameOf(key, SYNC_TRASH_DIR);
}

/** True when `name` is, or is an alias of, a name sync never touches. */
export function isProtectedName(name: string): boolean {
  const key = protectedKey(name);
  if (PROTECTED_NAMES.has(key)) return true;
  for (const p of PROTECTED_NAMES) if (isShortNameOf(key, p)) return true;
  return false;
}

/** True when any segment of a forward- or back-slash relative path is protected. */
export function hasProtectedSegment(relPath: string): boolean {
  return relPath.split(/[\\/]/).some((segment) => segment.length > 0 && (isProtectedName(segment) || isSyncTrashName(segment)));
}

/**
 * Why a remote-supplied path segment cannot be written safely on Windows, or
 * null. Windows resolves several spellings to a different file than the one
 * named: `GIT~1` is the 8.3 short alias of `.git`, a trailing dot or space is
 * stripped (`.git.` is `.git`), `name:stream` addresses an alternate data
 * stream, and CON/NUL/COM1... open devices whatever the extension. None of
 * them is a name a remote file can be given safely, so they are refused
 * (skipped with an error), never written. Other platforms return null:
 * those spellings are ordinary distinct names there.
 */
export function windowsUnsafeSegment(segment: string, platform: string = process.platform): string | null {
  if (platform !== "win32") return null;
  if (/[<>:"|?*]/.test(segment)) return "contains a character Windows reserves (< > : \" | ? *)";
  if (/[. ]$/.test(segment)) return "ends with a dot or a space, which Windows strips";
  const dot = segment.indexOf(".");
  const base = dot === -1 ? segment : segment.slice(0, dot);
  const ext = dot === -1 ? "" : segment.slice(dot + 1);
  if (/~\d+$/.test(base) && base.length <= 8 && ext.length <= 3 && !ext.includes(".")) {
    return "looks like a Windows short (8.3) name, which can stand for a different file";
  }
  if (/^(con|prn|aux|nul|conin\$|conout\$|com[0-9\u00B9\u00B2\u00B3]|lpt[0-9\u00B9\u00B2\u00B3])$/i.test(base.trimEnd())) {
    return "is a reserved Windows device name";
  }
  return null;
}

/** First Windows-unsafe segment of a relative path, as a reason, or null. */
export function windowsUnsafePath(relPath: string, platform: string = process.platform): string | null {
  if (platform !== "win32") return null;
  for (const segment of relPath.split(/[\\/]/)) {
    if (!segment) continue;
    const reason = windowsUnsafeSegment(segment, platform);
    if (reason) return `"${segment}" ${reason}`;
  }
  return null;
}

/**
 * Why an entry is excluded from sync, or null if it isn't.
 * Exported for the scanner so skips can be logged to the Activity tab with
 * their cause; shouldIgnoreEntry below is the boolean form.
 *
 * It judges this one entry. For a path whose folders have not been judged on
 * the way down, use pathIgnoreTest.
 *
 * @param name         The file/directory name (not path)
 * @param isDirectory  Whether the entry is a directory; undefined when nobody
 *                     has looked yet, then the rules for one kind do not apply
 * @param userPatterns User-configured exclude patterns from the sync pair
 * @param absPath      Absolute path; enables "/bin"-style anchored patterns
 *                     and the virtual-filesystem guard
 */
export function ignoreReason(
  name: string,
  isDirectory: boolean | undefined,
  userPatterns?: string[],
  absPath?: string,
  /** Compare names case-insensitively (macOS/Windows filesystems fold case). */
  foldCase = false,
  /** Path below the synced folder (forward slashes); enables patterns with a slash. */
  relPath?: string,
): string | null {
  // Our own temp/partial-download files. downloadToFile writes them as a
  // SUFFIX ("photo.jpg.dosya-sync-tmp"), so a prefix-only check misses them
  // and the watcher would hash/upload the growing temp as a user file. Match
  // the marker as an infix (covers both prefix and suffix placements).
  if (name.includes(".dosya-sync-")) return "internal temp file";

  // Files and folders alike: a `.git` file points Git at another directory.
  if (isProtectedName(name)) return "Git metadata (never synced)";
  if (isSyncTrashName(name)) return "internal trash folder";

  if (isDirectory === false) {
    for (const prefix of IGNORED_PREFIXES) {
      if (name.startsWith(prefix)) return "transient lock file";
    }
    if (name.endsWith("~")) return "editor backup file";
    if (name.startsWith(APPLEDOUBLE_PREFIX)) return "AppleDouble metadata file";
    if (icloudStandInFor(name) !== null) return "iCloud stand-in for a file that is not on this disk";
  }

  if (isDirectory && absPath && VIRTUAL_FS_ROOTS.has(normalizeAbs(absPath))) {
    return "virtual filesystem (always skipped)";
  }

  // User-configured patterns
  if (userPatterns && userPatterns.length > 0) {
    const pattern = matchingPattern(compiledPatterns(userPatterns), name, absPath, foldCase, relPath);
    if (pattern !== null) return `excluded by pattern "${pattern}"`;
  }

  return null;
}

/**
 * Returns true if a file or directory should be excluded from sync.
 * Exported for use by the initial scan walk and the reconciler.
 */
export function shouldIgnoreEntry(
  name: string,
  isDirectory: boolean | undefined,
  userPatterns?: string[],
  absPath?: string,
  foldCase = false,
  relPath?: string,
): boolean {
  return ignoreReason(name, isDirectory, userPatterns, absPath, foldCase, relPath) !== null;
}

/**
 * Why a path below the synced folder is left out, or null. Every folder on the
 * way is judged as well as the last name: what lies in an excluded folder is
 * excluded, although its own name matches nothing. The answers for folders are
 * kept, because they repeat for every file in them.
 */
export function pathIgnoreTest(
  localRoot: string,
  userPatterns: string[] | undefined,
  foldCase = false,
): (relPath: string, isDirectory: boolean | undefined) => string | null {
  const root = localRoot.replace(/[\\/]+$/, "");
  const folders = new Map<string, string | null>();
  const judge = (path: string, isDirectory: boolean | undefined): string | null => {
    const known = isDirectory ? folders.get(path) : undefined;
    if (known !== undefined) return known;
    const reason = ignoreReason(path.slice(path.lastIndexOf("/") + 1), isDirectory, userPatterns, `${root}/${path}`, foldCase, path);
    if (isDirectory) folders.set(path, reason);
    return reason;
  };
  return (relPath, isDirectory) => {
    const path = /^\/|\/\/|\/$/.test(relPath) ? relPath.split("/").filter(Boolean).join("/") : relPath;
    if (path === "") return null; // the synced folder itself
    const cut = path.lastIndexOf("/");
    // A folder is only kept as clear once every folder above it was clear.
    if (cut !== -1 && folders.get(path.slice(0, cut)) !== null) {
      for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1)) {
        const reason = judge(path.slice(0, at), true);
        if (reason) return reason;
      }
    }
    return judge(path, isDirectory);
  };
}

/**
 * How a REMOTE path is matched against the excludes: always case-folded.
 * FOLDS_CASE follows the OS, not the sync root's volume, and a Linux pair on
 * exFAT, vfat or an SMB share folds case too: there a server-side
 * `NODE_MODULES/x` passed an exact-case `node_modules` exclude and was
 * written into the excluded folder (bounty 2026-12-04). Folding where the
 * volume does not only skips a remote name that differs from an exclude by
 * letter case, which is the safe direction for an exclude.
 */
export const REMOTE_FOLDS_CASE = true;

/**
 * Whether a REMOTE path, placed under the local root, lands on something the
 * pair ignores. Every segment is judged, so a remote `.git/hooks/pre-commit`
 * is caught by a `.git` exclude the same way the local walk never descends
 * into `.git`. The local scan only ever filtered what it found on disk; the
 * remote side was never asked, so a workspace member could create
 * `.git/hooks/pre-commit` and sync wrote it into the excluded local `.git`
 * (bounty 2026-11-07). `foldCase` must be on where the filesystem folds case,
 * or `.GIT/...` walks into `.git` anyway.
 */
export function isRemotePathIgnored(
  relPath: string,
  isDirectory: boolean,
  userPatterns: string[] | undefined,
  localRoot: string,
  foldCase: boolean,
): boolean {
  return pathIgnoreTest(localRoot, userPatterns, foldCase)(relPath, isDirectory) !== null;
}

/** NFC, forward slashes, no trailing slash - so "/proc/" and "\proc" both compare. */
function normalizeAbs(p: string): string {
  const s = p.replace(/\\/g, "/").normalize("NFC");
  return s.length > 1 && s.endsWith("/") ? s.slice(0, -1) : s;
}

// ── Exclude patterns ────────────────────────────────────────────────

/**
 * Counted up when a pattern that did nothing starts to mean something: files
 * that are left out from then on have to be forgotten by the pairs that synced
 * them (SyncEngine.forgetExcluded).
 */
export const EXCLUDE_RULES_VERSION = 1;

/** One exclude, read once. `written` is what the person typed. */
type ExcludePattern = { written: string } & (
  /** "node_modules", "*.log", "test_*": a name, at any depth. */
  | { kind: "simple"; text: string; folded: string }
  /** "/bin": exactly this path on the computer. */
  | { kind: "absolute"; text: string; folded: string }
  /** A name at any depth, with wildcards anywhere or a slash behind it. */
  | { kind: "name"; glob: string }
  /** "private/cache", "./x", "**\/x": a place in the synced folder, folder by folder. */
  | { kind: "path"; globs: string[] }
  /** The same, written with the path of the synced folder in front of it. */
  | { kind: "full-path"; globs: string[] }
);

/** By list; a pair's list is replaced when it changes, never edited in place. */
const compiled = new WeakMap<string[], ExcludePattern[]>();

function compiledPatterns(patterns: string[]): ExcludePattern[] {
  let list = compiled.get(patterns);
  if (!list) {
    list = patterns.map(compilePattern).filter((p) => p !== null);
    compiled.set(patterns, list);
  }
  return list;
}

/**
 * What a pattern means. Everything but the first two forms used to do nothing,
 * without a word, and what it was meant to keep here was uploaded. Those new
 * forms never look at letter case: the server's side is always compared that
 * way, and a file that only one side leaves out is worse than one more left out.
 *
 * A leading slash is a path on this computer, not the top of the synced folder
 * ("./" is), or the default "/tmp" would leave out a "tmp" of the user's own.
 */
function compilePattern(written: string): ExcludePattern | null {
  if (typeof written !== "string") return null; // a list edited by hand
  let text = written.trim().normalize("NFC");
  const windows = process.platform === "win32";
  if (windows) text = text.replace(/\\/g, "/");
  // "//server/share/x" is a path of Windows, where letter case means nothing.
  if (text.startsWith("/") && !/[*?]/.test(text) && !(windows && text.startsWith("//"))) {
    return { written, kind: "absolute", text: normalizeAbs(text), folded: foldName(normalizeAbs(text)) };
  }
  if (/^(?:\*\.[^*?/]*|[^*?/]+\*?)$/.test(text)) return { written, kind: "simple", text, folded: foldName(text) };

  const full = text.startsWith("/") || (windows && /^[a-z]:\//i.test(text));
  const globs = pieces(foldName(text), full);
  if (globs[globs.length - 1] === "**") globs.push("*"); // what is in the folder, not the folder
  if (leavesOutAnything(globs)) return null;
  if (full) return { written, kind: "full-path", globs };
  return globs.length === 1 && !text.startsWith("./") ? { written, kind: "name", glob: globs[0] } : { written, kind: "path", globs };
}

/** A name no pattern was written for: one that fits it anyway fits every name. */
const ANY_NAME = `${"\uE000".repeat(40)}.${"\uE000".repeat(40)}`;

/** "*", "*.*", "**\/*", "./", "/" alone: such a pattern names nothing, so it leaves nothing out. */
function leavesOutAnything(globs: string[]): boolean {
  return globs.every((g) => g === "**" || nameFits(g, ANY_NAME));
}

/** The first pattern an entry matches, as it was written, or null. */
function matchingPattern(
  patterns: ExcludePattern[], rawName: string, absPath: string | undefined, foldCase: boolean, relPath: string | undefined,
): string | null {
  // NFC on both sides always (macOS hands back NFD names); full case
  // folding where the filesystem folds, so an alias spelling the
  // filesystem treats as the same entry cannot slip past an exclude.
  let folded = foldCase ? foldName(rawName) : undefined;
  const name = folded ?? rawName.normalize("NFC");
  let abs: string | undefined;
  let path: string[] | undefined;
  for (const p of patterns) {
    let hit = false;
    switch (p.kind) {
      case "simple":
        hit = matchesSimplePattern(name, foldCase ? p.folded : p.text);
        break;
      case "absolute":
        // Anchored to the entry's full path, so the system-directory defaults
        // only fire at the filesystem root - a project's own bin/ or lib/
        // folder never matches. Matching the directory itself is enough to
        // skip its whole subtree (the walk never descends into it).
        if (absPath === undefined) break;
        abs ??= foldCase ? foldName(normalizeAbs(absPath)) : normalizeAbs(absPath);
        hit = abs === (foldCase ? p.folded : p.text);
        break;
      case "name":
        hit = nameFits(p.glob, (folded ??= foldName(rawName)));
        break;
      case "path":
        if (relPath !== undefined) hit = pathFits(p.globs, (path ??= foldName(relPath).split("/")));
        break;
      case "full-path":
        if (absPath === undefined || relPath === undefined) break;
        path ??= foldName(relPath).split("/");
        hit = fullPathFits(p.globs, foldName(normalizeAbs(absPath)), path);
        break;
    }
    if (hit) return p.written;
  }
  return null;
}

/** Exact names ("node_modules", ".env"), endings ("*.log") and beginnings ("test_*"). */
function matchesSimplePattern(name: string, pattern: string): boolean {
  // Exact name match (e.g. "node_modules", ".env", ".env.local")
  if (name === pattern) return true;

  // Wildcard extension match (e.g. "*.log", "*.tmp")
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1); // ".log"
    if (name.endsWith(suffix)) return true;
  }

  // Wildcard prefix match (e.g. "test_*")
  if (pattern.endsWith("*") && !pattern.startsWith("*")) {
    const prefix = pattern.slice(0, -1);
    if (name.startsWith(prefix)) return true;
  }

  return false;
}

/**
 * Whether `items` fit `pattern`, in which `star` stands for any number of them.
 * It goes back to the last star only, which is enough, and so a pattern full of
 * stars cannot make it slow the way a regular expression can be.
 */
function fits<T>(pattern: ArrayLike<T>, items: ArrayLike<T>, star: T, same: (p: T, item: T) => boolean): boolean {
  let p = 0;
  let afterStar = -1;
  let given = 0; // items the last star has taken so far end here
  let i = 0;
  while (i < items.length) {
    if (p < pattern.length && pattern[p] === star) { afterStar = ++p; given = i; }
    else if (p < pattern.length && same(pattern[p], items[i])) { p++; i++; }
    else if (afterStar !== -1) { p = afterStar; i = ++given; }
    else return false;
  }
  while (p < pattern.length && pattern[p] === star) p++;
  return p === pattern.length;
}

const nameFits = (glob: string, name: string): boolean => fits<string>(glob, name, "*", (g, c) => g === "?" || g === c);
const pathFits = (globs: string[], path: string[]): boolean => fits(globs, path, "**", nameFits);

/** The path of the synced folder is taken off first: the rest says where in it. */
function fullPathFits(globs: string[], absPath: string, path: string[]): boolean {
  const abs = pieces(absPath, true);
  const above = abs.length - path.length;
  const inside = globs.slice(above);
  return inside.length > 0 && !leavesOutAnything(inside)
    && globs.slice(0, above).every((g, i) => g === abs[i]) && pathFits(inside, path);
}

/** A path piece by piece; the first one of a full path says where it starts ("" or "c:"). */
function pieces(path: string, full: boolean): string[] {
  return path.split("/").filter((p, i) => (p !== "" && p !== ".") || (full && i === 0));
}
