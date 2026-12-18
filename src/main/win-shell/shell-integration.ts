import { app, shell } from "electron";
import { execFile } from "child_process";
import { writeFile, unlink } from "fs/promises";
import { existsSync } from "fs";
import { join } from "path";
import { tMainPlain as t } from "../i18n";
import type { Distribution } from "../distribution";
import { ARG_UPLOAD } from "./taskbar-model";
import { buildRegFile, CLASSES, VERB_UPLOAD, type ShellLabels } from "./reg-file";

/**
 * File Explorer entries:
 *
 * - Direct (NSIS) build, classic menu: "Upload to dosya" on files and folders
 *   and "Sync with dosya" on folders, plus "Share with dosya…" and "Copy dosya
 *   link" on items inside the dosya folders, as classic verbs under
 *   HKCU\Software\Classes (Windows 11 lists them under "Show more options").
 *   With the identity package (identity.ts) on Windows 11 the same commands
 *   come from dosya-shell.dll in the top-level menu, and the classic verbs are
 *   removed. "dosya" in the Send To menu either way.
 * - Store build: its package declares the menu; only the DLL's settings below.
 * - Both: HKCU\Software\dosya\Shell holds the titles in the app's language and
 *   Roots, the dosya drive plus every synced folder (setShellRoots), which
 *   decide where Share / Copy link show and Upload / Sync do not.
 *
 * Everything launches dosya.exe with a --dosya-* flag (taskbar-model.ts),
 * never a dosya:// link, so a web page can never reach them. Nothing uploads
 * or shares from here: the app shows what arrived and asks first.
 *
 * Re-checked at every start (the uninstaller removes the verbs, and it also
 * runs during every update), and rewritten when the app moved, the language
 * changed or the dosya folders changed.
 */

function run(file: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 15_000 }, (err, stdout) => resolve({ ok: !err, out: String(stdout ?? "") }));
  });
}

let lastWrittenKey = "";
const state: { distribution: Distribution | null; modernMenu: boolean; roots: string[] } = { distribution: null, modernMenu: false, roots: [] };
let rootsTimer: ReturnType<typeof setTimeout> | null = null;

function labels(): ShellLabels {
  return {
    upload: t("native.action.uploadToDosya"),
    sync: t("native.action.syncWithDosya"),
    share: t("native.action.shareWithDosya"),
    copyLink: t("native.action.copyDosyaLink"),
  };
}

/**
 * Make sure the verbs, the handler's settings and the Send To shortcut exist
 * and point at this exe. `force` rewrites them (the language changed). Never throws.
 */
export async function ensureShellIntegration(distribution: Distribution, force = false, modernMenu = false): Promise<void> {
  if (process.platform !== "win32" || !app.isPackaged) return;
  if (distribution !== "direct" && distribution !== "ms-store") return;
  state.distribution = distribution;
  state.modernMenu = modernMenu;
  const store = distribution === "ms-store";
  const exe = process.execPath;
  const l = labels();
  const key = JSON.stringify([l, state.roots, modernMenu, store]);
  try {
    let current = lastWrittenKey === key;
    if (!store) {
      const expected = `"${exe}" ${ARG_UPLOAD} "%1"`;
      const probe = await run("reg.exe", ["query", `${CLASSES}\\Directory\\shell\\${VERB_UPLOAD}\\command`, "/ve"]);
      // With the Windows 11 menu the classic verbs must be gone instead.
      current = current && (modernMenu ? !probe.ok : probe.ok && probe.out.includes(expected));
    }
    if (!current || force) {
      const file = join(app.getPath("temp"), `dosya-shell-${process.pid}.reg`);
      const text = buildRegFile(exe, l, { classicVerbs: !modernMenu, roots: state.roots, settingsOnly: store });
      // reg import reads UTF-16LE with a BOM, which keeps non-Latin labels intact.
      await writeFile(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]));
      const res = await run("reg.exe", ["import", file]);
      await unlink(file).catch(() => {});
      if (res.ok) lastWrittenKey = key;
      else console.warn("[shell] reg import failed");
    }
  } catch (err) {
    console.warn("[shell] verbs failed:", err);
  }
  if (!store) ensureSendTo(exe);
}

/**
 * The dosya folders on this PC: the drive (when on) and every synced folder.
 * Called on every sync status tick; writes only when the set changed.
 */
export function setShellRoots(roots: readonly string[]): void {
  const next = [...new Set(roots.filter((r) => typeof r === "string" && r.length > 0))].sort();
  if (JSON.stringify(next) === JSON.stringify(state.roots)) return;
  state.roots = next;
  if (rootsTimer) clearTimeout(rootsTimer);
  rootsTimer = setTimeout(() => {
    rootsTimer = null;
    if (state.distribution) void ensureShellIntegration(state.distribution, true, state.modernMenu);
  }, 2_000);
}

function ensureSendTo(exe: string): void {
  try {
    const dir = join(app.getPath("appData"), "Microsoft", "Windows", "SendTo");
    if (!existsSync(dir)) return;
    const link = join(dir, "dosya.lnk");
    const want = { target: exe, args: ARG_UPLOAD, icon: exe, iconIndex: 0, description: t("native.action.uploadToDosya") };
    if (existsSync(link)) {
      try {
        const have = shell.readShortcutLink(link);
        if (have.target === want.target && have.args === want.args && have.description === want.description) return;
      } catch {
        // Unreadable: replace it.
      }
    }
    shell.writeShortcutLink(link, existsSync(link) ? "replace" : "create", want);
  } catch (err) {
    console.warn("[shell] Send To failed:", err);
  }
}
