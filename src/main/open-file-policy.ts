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
 *  - opensAsProgram: whether the extension is one the shell (Windows, macOS
 *    or a Linux desktop) runs, installs, mounts or follows rather than
 *    displays. Those are never opened without a native, main-process
 *    confirmation the renderer cannot script (confirm-action.ts).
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
const RESERVED_DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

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
  // Disk images mount, and what is inside loses the internet mark.
  "iso", "img", "vhd", "vhdx",
  // Cross-platform runtimes that execute when double-clicked.
  "jar", "py", "pyw", "pyc", "pyo", "pyz", "pyzw", "pl", "rb", "php",
  // macOS
  "app", "command", "tool", "terminal", "pkg", "mpkg", "dmg", "workflow", "action",
  "scpt", "scptd", "applescript", "osax", "prefpane", "kext", "webloc", "inetloc", "fileloc",
  // Linux desktops
  "desktop", "sh", "bash", "zsh", "csh", "ksh", "fish", "run", "bin", "appimage",
  "deb", "rpm", "flatpakref", "flatpak", "snap",
]);

/** The final extension, lower-cased, without the dot ("" when there is none). */
export function finalExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
}

/** True when opening `name` would run, install, mount or redirect rather than display it. */
export function opensAsProgram(name: string): boolean {
  return PROGRAM_EXTENSIONS.has(finalExtension(name));
}

/** What file:open tells the renderer: a program opened and a document opened are no longer the same answer. */
export type OpenFileResult =
  | { ok: true; kind: "document" | "program" }
  | { ok: false; reason: "cancelled" };
