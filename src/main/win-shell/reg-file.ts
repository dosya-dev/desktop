import { ARG_COPY_LINK, ARG_SHARE, ARG_SYNC, ARG_UPLOAD } from "./taskbar-model.ts";

/**
 * The .reg text for dosya's File Explorer verbs (shell-integration.ts imports
 * it with `reg import`). Pure, so it is tested without Windows.
 */

export const VERB_UPLOAD = "dosya.upload";
export const VERB_SYNC = "dosya.sync";
export const VERB_SHARE = "dosya.share";
export const VERB_COPY_LINK = "dosya.copylink";
export const CLASSES = "HKEY_CURRENT_USER\\Software\\Classes";

/** Where dosya-shell.dll reads its titles and the dosya folders (Roots). */
export const SHELL_TITLES_KEY = "HKEY_CURRENT_USER\\Software\\dosya\\Shell";

export interface ShellLabels {
  upload: string;
  sync: string;
  share: string;
  copyLink: string;
}

/** A REG_MULTI_SZ value in .reg syntax: hex(7), UTF-16LE, each string and the list NUL-terminated. */
export function multiSz(values: readonly string[]): string {
  const text = values.map((v) => `${v}\0`).join("") + "\0";
  const bytes = Buffer.from(text, "utf16le");
  return `hex(7):${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join(",")}`;
}

/**
 * Explorer's AppliesTo condition (Advanced Query Syntax) for "inside one of
 * these folders, or the folder itself". Windows paths cannot hold a quote.
 */
export function appliesToRoots(roots: readonly string[]): string {
  return roots
    .map((r) => r.replace(/[\\/]+$/, ""))
    .filter((r) => r.length > 0 && !r.includes('"'))
    .map((r) => `System.ItemPathDisplay:="${r}" OR System.ItemPathDisplay:~<"${r}\\"`)
    .join(" OR ");
}

/**
 * The .reg file text for our verbs. Exported for tests.
 *
 * `classicVerbs: false` (the Windows 11 menu is registered through the
 * identity package) removes the classic verbs instead of writing them, or
 * "Show more options" would list every command twice. The titles and Roots
 * for dosya-shell.dll are written either way.
 *
 * "Share with dosya…" / "Copy dosya link" only apply inside `roots` (the dosya
 * drive and the synced folders) and are removed while there are none.
 */
export function buildRegFile(
  exe: string,
  labels: ShellLabels,
  opts: { classicVerbs?: boolean; roots?: readonly string[]; settingsOnly?: boolean } = {},
): string {
  const classic = opts.classicVerbs !== false;
  const roots = opts.roots ?? [];
  const applies = appliesToRoots(roots);
  const q = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const cmd = (flag: string) => q(`"${exe}" ${flag} "%1"`);
  const verb = (base: string, name: string, label: string, flag: string, extra: { single?: boolean; appliesTo?: string } = {}) => [
    `[${CLASSES}\\${base}\\shell\\${name}]`,
    `@="${q(label)}"`,
    `"MUIVerb"="${q(label)}"`,
    `"Icon"="${q(`"${exe}",0`)}"`,
    // One launch per item, without Explorer's 15-item cap; main batches them.
    // Share and Copy link take exactly one item.
    `"MultiSelectModel"="${extra.single ? "Single" : "Player"}"`,
    ...(extra.appliesTo ? [`"AppliesTo"="${q(extra.appliesTo)}"`] : []),
    "",
    `[${CLASSES}\\${base}\\shell\\${name}\\command]`,
    `@="${cmd(flag)}"`,
    "",
  ];
  const remove = (base: string, name: string) => [`[-${CLASSES}\\${base}\\shell\\${name}]`, ""];
  const inside = classic && applies.length > 0;
  const settings = [
    "Windows Registry Editor Version 5.00",
    "",
    `[${SHELL_TITLES_KEY}]`,
    `"UploadTitle"="${q(labels.upload)}"`,
    `"SyncTitle"="${q(labels.sync)}"`,
    `"ShareTitle"="${q(labels.share)}"`,
    `"CopyLinkTitle"="${q(labels.copyLink)}"`,
    `"Roots"=${multiSz(roots)}`,
    "",
  ];
  // The Store build: its package declares the menu; only the DLL's settings are ours to write.
  if (opts.settingsOnly) return settings.join("\r\n");
  return [
    ...settings,
    ...(classic
      ? [
          ...verb("*", VERB_UPLOAD, labels.upload, ARG_UPLOAD),
          ...verb("Directory", VERB_UPLOAD, labels.upload, ARG_UPLOAD),
          ...verb("Directory", VERB_SYNC, labels.sync, ARG_SYNC),
        ]
      : [...remove("*", VERB_UPLOAD), ...remove("Directory", VERB_UPLOAD), ...remove("Directory", VERB_SYNC)]),
    ...(inside
      ? [
          ...verb("*", VERB_SHARE, labels.share, ARG_SHARE, { single: true, appliesTo: applies }),
          ...verb("Directory", VERB_SHARE, labels.share, ARG_SHARE, { single: true, appliesTo: applies }),
          ...verb("*", VERB_COPY_LINK, labels.copyLink, ARG_COPY_LINK, { single: true, appliesTo: applies }),
          ...verb("Directory", VERB_COPY_LINK, labels.copyLink, ARG_COPY_LINK, { single: true, appliesTo: applies }),
        ]
      : [
          ...remove("*", VERB_SHARE),
          ...remove("Directory", VERB_SHARE),
          ...remove("*", VERB_COPY_LINK),
          ...remove("Directory", VERB_COPY_LINK),
        ]),
  ].join("\r\n");
}
