/**
 * What "Open in system app" (the file:open IPC channel) writes to disk and
 * whether it may hand that file to the OS without asking.
 *
 * Strix #5 (CWE-78): the channel wrote the download under the caller's name,
 * extension included, and passed it straight to shell.openPath. A teammate
 * could upload a program named `report‮fdp.exe` - the right-to-left
 * override makes it READ as "reportexe.pdf" in the file list - and on Windows
 * one "Open in system app" click ran it with the victim's rights: no dialog,
 * and the renderer got the same `{ ok: true }` as for a PDF.
 *
 * Two decisions live here, both pure so node --test can pin them:
 *  - safeOpenName: the on-disk name, normalised so the name the OS acts on is
 *    the name the user can read. Bidi controls and other invisible format
 *    characters are stripped (as archive-tree.ts already does for zip
 *    entries), Windows-special characters (incl. the ":" of an alternate data
 *    stream) are replaced, trailing dots/spaces - which Windows drops, changing
 *    the effective extension - are trimmed, and reserved device names are
 *    defused.
 *  - openDecision: whether the OS may be handed the file without asking.
 *    Only a name whose extension is on a short list of formats known to be
 *    DISPLAYED (KNOWN_DOCUMENT_EXTENSIONS) opens without a question. Every
 *    other extension - one the shell (Windows, macOS or a Linux desktop)
 *    runs, installs, mounts or follows, and equally one this file has never
 *    heard of - is opened only after a native, main-process confirmation the
 *    renderer cannot script (confirm-action.ts).
 *
 * Bounty 2026-12-12: the decision used to be the denylist alone, so every
 * type it had not thought of opened silently: 27 were reported in one go
 * (.mobileconfig, .sparseimage, .msu, .xlsm ...), with more certain to exist.
 * A denylist of "what an OS can run" is never complete; a list of "what we
 * know is only shown" can be. The denylist stays as a second check, so an
 * extension can never become ungated by being added to the wrong list, and
 * it still decides which of the two warnings the user reads.
 */

/**
 * Invisible characters that change how a name READS without changing what it
 * is: C0/C1 controls, DEL, the bidi embeddings/overrides/isolates and marks
 * (incl. the Arabic letter mark), zero-width characters, word joiners and
 * the invisible operators, the BOM, and the interlinear annotation marks.
 */
// eslint-disable-next-line no-control-regex
const INVISIBLE = /[\x00-\x1f\x7f-\x9f؜᠎​-‏‪-‮⁠-⁯﻿￹-￻]/g;

/** Characters Windows refuses in a name, plus ":" (alternate data stream). */
const WINDOWS_SPECIAL = /[<>:"|?*]/g;

/** CON, PRN, AUX, NUL, COM0-9, LPT0-9 (also with superscript digits), with or without an extension. */
const RESERVED_DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/**
 * The name file:open writes, or null when nothing usable remains. Always a
 * single path segment: separators of both kinds are cut at, so the result is
 * the last segment of whatever was supplied.
 */
export function safeOpenName(fileName: string): string | null {
  if (typeof fileName !== "string") return null;
  const lastSegment = fileName.split(/[/\\]/).pop() ?? "";
  let name = lastSegment
    .normalize("NFC")
    .replace(INVISIBLE, "")
    .replace(WINDOWS_SPECIAL, "_")
    .trim()
    // Windows silently drops trailing dots and spaces: "x.exe. " IS x.exe.
    .replace(/[. ]+$/, "");
  if (!name || name === "." || name === "..") return null;
  if (RESERVED_DEVICE.test(name)) name = `_${name}`;
  return name;
}

/**
 * Extensions the OS runs, installs, mounts, or follows to somewhere else when
 * "opened", rather than showing a document. Deliberately broad: a false
 * positive costs one confirmation click; a false negative is code execution.
 */
const PROGRAM_EXTENSIONS: ReadonlySet<string> = new Set([
  // Windows: PATHEXT and everything else ShellExecute runs or installs.
  "exe", "com", "bat", "cmd", "scr", "pif", "cpl", "msi", "msp", "mst", "msc", "msix", "msixbundle",
  "appx", "appxbundle", "appinstaller", "application", "appref-ms", "gadget", "xbap",
  "vb", "vbs", "vbe", "js", "jse", "ws", "wsf", "wsc", "wsh", "hta", "sct",
  "ps1", "ps1xml", "ps2", "ps2xml", "psc1", "psc2", "psd1", "psm1", "pssc", "cdxml",
  "reg", "inf", "scf", "lnk", "url", "website", "chm", "hlp", "diagcab", "settingcontent-ms",
  "library-ms", "search-ms", "searchconnector-ms", "xll", "jnlp", "msh", "msh1", "msh2",
  "mshxml", "msh1xml", "msh2xml", "dll", "ocx", "sys", "drv", "cab", "theme", "themepack", "rdp",
  "msu", "iqy",
  // Office files that carry macros or code (the "m" formats, binary workbooks,
  // add-ins), Access databases and OneNote sections (embedded attachments).
  "docm", "dotm", "xlsm", "xlsb", "xltm", "xlam", "pptm", "potm", "ppsm", "ppam", "sldm",
  "accdb", "accde", "one",
  // Disk images mount, and what is inside loses the internet mark.
  "iso", "img", "vhd", "vhdx", "sparseimage", "sparsebundle", "cdr", "udif",
  // Cross-platform runtimes that execute when double-clicked.
  "jar", "py", "pyw", "pyc", "pyo", "pyz", "pyzw", "pl", "rb", "php",
  // macOS
  "app", "command", "tool", "terminal", "pkg", "mpkg", "dmg", "workflow", "action",
  "scpt", "scptd", "applescript", "osax", "prefpane", "kext", "webloc", "inetloc", "fileloc",
  "mobileconfig", "saver", "xip", "bundle", "framework", "plugin", "qlgenerator", "mdimporter", "appex",
  // Linux desktops
  "desktop", "sh", "bash", "zsh", "csh", "ksh", "fish", "run", "bin", "appimage",
  "deb", "rpm", "flatpakref", "flatpak", "snap",
]);

/** The final extension, lower-cased, without the dot ("" when there is none). */
export function finalExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
}

/**
 * True when the extension is one the OS is KNOWN to run, install, mount or
 * redirect on rather than display. This is the denylist half only: it picks
 * the stronger warning. Whether to ask at all is openDecision's call.
 */
export function opensAsProgram(name: string): boolean {
  return PROGRAM_EXTENSIONS.has(finalExtension(name)) || PROGRAM_EXTENSIONS.has(bareDotExtension(name));
}

/**
 * The extension Windows sees in a name that is ONLY a dot and an extension
 * (".exe", ".bat", ".lnk"), lower-cased; "" for any other name. finalExtension
 * follows the Unix dotfile rule and calls ".exe" extensionless, but the shell
 * looks for the last dot with no stem required, so ".exe" dispatches through
 * HKCR\.exe exactly like "x.exe" (bounty report 2026-12-19, ct_8jvB).
 */
export function bareDotExtension(name: string): string {
  return name.length > 1 && name.lastIndexOf(".") === 0 ? name.slice(1).toLowerCase() : "";
}

/**
 * Bare dotfiles that are ordinary text, opened silently as before. Any other
 * ".<something>" name is judged by <something> as an extension: a program
 * type asks with the program warning, an unrecognised one asks as unknown.
 */
const PLAIN_DOTFILES: ReadonlySet<string> = new Set([
  "bashrc", "bash_profile", "bash_logout", "bash_aliases", "profile", "zshrc", "zshenv", "zprofile",
  "env", "envrc", "gitignore", "gitattributes", "gitmodules", "gitconfig", "gitkeep", "editorconfig",
  "npmrc", "nvmrc", "yarnrc", "prettierrc", "prettierignore", "eslintrc", "eslintignore", "babelrc",
  "dockerignore", "npmignore", "vimrc", "inputrc", "tmux.conf", "htaccess", "ds_store", "keep",
  "python-version", "node-version", "ruby-version", "tool-versions", "browserslistrc", "stylelintrc",
]);

/**
 * Extensions whose handler shows or plays the file and does nothing else.
 * The ONLY ones that open without a question. Adding one is a security
 * decision: it must not be a container the OS mounts, a document format with
 * macros switched on by its extension, an installer, a profile, a certificate
 * or key store, a shortcut, or a script any desktop runs on open. When in
 * doubt leave it out - the cost is one click on a type few people open.
 *
 * Deliberately IN: legacy doc/xls/ppt and OpenDocument (they can hold macros,
 * but they are everyday files, they opened silently before, and the download
 * carries the internet mark that makes Office open them in Protected View),
 * html/svg (a browser tab, sandboxed), and archives (unpacking is not running;
 * this is the behaviour the denylist already had).
 */
const KNOWN_DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  // Documents
  "pdf", "txt", "text", "md", "markdown", "rtf", "log", "csv", "tsv",
  "doc", "docx", "dotx", "xls", "xlsx", "xltx", "ppt", "pptx", "potx", "ppsx",
  "odt", "ods", "odp", "odg", "odf", "pages", "numbers", "key", "epub", "mobi",
  // Plain-text data and source that opens in an editor (scripts a desktop
  // runs on open - js, py, sh, php ... - are on the program list instead).
  "json", "jsonl", "ndjson", "xml", "yaml", "yml", "toml", "ini", "conf", "cfg", "env", "sql",
  "html", "htm", "css", "scss", "less", "ts", "tsx", "jsx", "vue", "svelte",
  "c", "h", "cc", "cpp", "hpp", "m", "mm", "cs", "java", "kt", "swift", "go", "rs",
  "tex", "bib", "srt", "vtt", "diff", "patch",
  // Images
  "jpg", "jpeg", "jpe", "png", "gif", "webp", "bmp", "tif", "tiff", "heic", "heif", "avif", "ico",
  "svg", "psd", "ai", "dng", "cr2", "cr3", "nef", "arw", "raf", "orf", "rw2", "raw",
  // Audio
  "mp3", "m4a", "aac", "wav", "flac", "ogg", "oga", "opus", "aiff", "aif", "wma", "mid", "midi",
  // Video
  "mp4", "m4v", "mov", "mkv", "webm", "avi", "wmv", "mpg", "mpeg", "3gp", "ogv",
  // Fonts (the OS shows a preview with an explicit Install button)
  "ttf", "otf", "woff", "woff2",
  // Mail, calendar and contact items (shown, with the app's own import step)
  "eml", "ics", "vcf",
  // Archives
  "zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "tbz2", "xz", "txz", "zst",
]);

/**
 * How file:open treats a (cleaned) name:
 *  - "document": handed to the OS without a question;
 *  - "program":  a type known to run/install/mount - confirmed first, with
 *                the "can run as a program" warning;
 *  - "unknown":  a type on neither list - confirmed first, with a warning
 *                that says only what is true: we do not know this type.
 *
 * Fails closed: the denylist is consulted first and wins, then anything not
 * on the document list asks.
 *
 * A name with NO extension ("README", "Makefile") stays a document, as it
 * was. A bare dotfile is judged by what follows the dot (see
 * bareDotExtension): ".exe" is a program, ".bashrc" a plain dotfile. The shells dispatch on the extension: without one
 * Windows shows its own "How do you want to open this file?" chooser, and on
 * macOS and Linux a program would need the execute bit, which file:open never
 * sets (the download is written 0600). Asking about every README would teach
 * people to click through the one warning that matters.
 */
export type OpenDecision = "document" | "program" | "unknown";

export function openDecision(name: string): OpenDecision {
  const bare = bareDotExtension(name);
  if (bare) {
    if (PROGRAM_EXTENSIONS.has(bare)) return "program";
    if (KNOWN_DOCUMENT_EXTENSIONS.has(bare) || PLAIN_DOTFILES.has(bare)) return "document";
    return "unknown";
  }
  const ext = finalExtension(name);
  if (PROGRAM_EXTENSIONS.has(ext)) return "program";
  if (ext === "" || KNOWN_DOCUMENT_EXTENSIONS.has(ext)) return "document";
  return "unknown";
}

/** True when file:open must ask in a native dialog before handing `name` to the OS. */
export function needsOpenConfirmation(name: string): boolean {
  return openDecision(name) !== "document";
}

/** Exposed for the test that keeps the two lists apart. */
export const OPEN_POLICY_LISTS = { program: PROGRAM_EXTENSIONS, document: KNOWN_DOCUMENT_EXTENSIONS } as const;

/**
 * What file:open tells the renderer: a file opened after a confirmation
 * ("program": a known program type or an unrecognised one) and a document
 * opened without one are not the same answer.
 */
export type OpenFileResult =
  | { ok: true; kind: "document" | "program" }
  | { ok: false; reason: "cancelled" };
