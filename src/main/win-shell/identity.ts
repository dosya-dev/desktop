/**
 * dosya's sparse identity package (direct Windows build): what puts
 * "Upload to dosya" / "Sync with dosya" in the top-level Windows 11 File
 * Explorer menu and dosya in the Windows Share panel.
 *
 * The package (native/windows/DosyaShell/package) holds only a manifest and
 * logos; it points at this install folder, where resources\dosya-shell.dll
 * (the menu handler) and dosya.exe (the share target) live. It is signed by
 * hand with the DOSYA PTY LTD certificate and shipped as
 * resources\dosya-shell-identity.msix; a build without that signed file
 * (CI, dev) has no identity and keeps the classic menu entries.
 *
 * Registered with PowerShell's Add-AppxPackage -ExternalLocation, per user,
 * no admin. Removed by the uninstaller (--dosya-uninstall-cleanup).
 */
import { app } from "electron";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { release } from "node:os";
import { dirname, join } from "node:path";
import type { Distribution } from "../distribution";
import { identityScript, removeIdentityScript, supportsIdentity, windowsBuild } from "./identity-model";

export const IDENTITY_MSIX = "dosya-shell-identity.msix";

function powershell(script: string): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      { windowsHide: true, timeout: 90_000 },
      (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout ?? "").trim(), err: String(stderr ?? "").trim() }),
    );
  });
}

const recordPath = (): string => join(app.getPath("userData"), "shell-identity.json");

/**
 * Register the identity package if this build carries a signed one and the
 * OS supports it. Resolves true when the package is in place (registered now
 * or already). Never throws.
 */
export async function ensureIdentity(distribution: Distribution): Promise<boolean> {
  if (process.platform !== "win32" || !app.isPackaged || distribution !== "direct") return false;
  if (!supportsIdentity(windowsBuild(release()))) return false;
  const msix = join(process.resourcesPath, IDENTITY_MSIX);
  if (!existsSync(msix)) return false;
  const installDir = dirname(process.execPath);
  let lastDir: string | null = null;
  try {
    lastDir = (JSON.parse(await readFile(recordPath(), "utf8")) as { installDir?: string }).installDir ?? null;
  } catch {
    // First run with identity.
  }
  const relocate = lastDir !== null && lastDir.toLowerCase() !== installDir.toLowerCase();
  const res = await powershell(identityScript({ msix, installDir, relocate }));
  const word = res.out.split(/\r?\n/).pop() ?? "";
  if (word === "registered" || word === "present") {
    if (lastDir !== installDir) await writeFile(recordPath(), JSON.stringify({ installDir })).catch(() => {});
    if (word === "registered") console.log("[identity] registered the Windows shell package");
    return true;
  }
  if (word === "unsigned") console.log("[identity] the identity package is not signed by dosya: classic menu only");
  else console.warn("[identity] registration failed:", res.err || res.out);
  return false;
}

/** The uninstaller's cleanup. Never throws. */
export async function removeIdentity(): Promise<void> {
  if (process.platform !== "win32") return;
  await powershell(removeIdentityScript());
}
