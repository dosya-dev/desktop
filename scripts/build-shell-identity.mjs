#!/usr/bin/env node
// Build the Windows 11 menu handler (dosya-shell.dll) and the UNSIGNED sparse
// identity package (dosya-shell-identity.msix) from native/windows/DosyaShell.
//
// The DLL is rebuilt with every package (afterPack, like the drive addon).
// The .msix is only rebuilt when package/AppxManifest.xml changes: it must be
// signed by hand with the DOSYA PTY LTD certificate (the YubiKey), and the
// signed copy is committed as build/dosya-shell-identity.msix, which
// afterPack ships. Windows refuses an unsigned or self-signed one, so an
// unsigned build here is for CI's own test and for signing, never for users.
//
//   node scripts/build-shell-identity.mjs <outDir> [--dll-only]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findVcvars } from "./build-cloud-files-addon.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "native", "windows", "DosyaShell");

export const SHELL_DLL = "dosya-shell.dll";
export const IDENTITY_MSIX = "dosya-shell-identity.msix";

/** The .cmd run after vcvars64.bat. Exported for tests. */
export function shellBuildScript({ vcvars, outDir, dllOnly }) {
  const q = (p) => `"${p}"`;
  const obj = join(outDir, "shell-obj");
  const lines = [
    "@echo off",
    `call ${q(vcvars)} >nul || exit /b 1`,
    `if not exist ${q(obj)} mkdir ${q(obj)}`,
    `cd /d ${q(obj)} || exit /b 1`,
    `cl /nologo /c /O2 /MT /EHsc /std:c++20 /permissive- /W3 /utf-8 /DUNICODE /D_UNICODE ${q(join(root, "src", "shell.cpp"))} || exit /b 1`,
    `link /nologo /DLL /OPT:REF /OPT:ICF /DEF:${q(join(root, "src", "dosya-shell.def"))} /OUT:${q(join(outDir, SHELL_DLL))} shell.obj ole32.lib shell32.lib shlwapi.lib advapi32.lib user32.lib || exit /b 1`,
  ];
  if (!dllOnly) {
    // /nv: a sparse package names files that live outside it (the DLL, the exe).
    lines.push(`makeappx pack /o /nv /d ${q(join(root, "package"))} /p ${q(join(outDir, IDENTITY_MSIX))} || exit /b 1`);
  }
  return lines.join("\r\n");
}

/** Builds into outDir; returns { dll, msix } (msix null with dllOnly), or null when this machine cannot build. */
export function buildShellIdentity({ outDir, dllOnly = false }) {
  if (process.platform !== "win32") {
    console.log("[shell-identity] not Windows: skipped");
    return null;
  }
  const vcvars = findVcvars();
  if (!vcvars) {
    console.warn("[shell-identity] Visual Studio C++ tools not found: skipped");
    return null;
  }
  mkdirSync(outDir, { recursive: true });
  const script = join(outDir, "build-shell.cmd");
  writeFileSync(script, shellBuildScript({ vcvars, outDir, dllOnly }));
  execFileSync("cmd.exe", ["/d", "/s", "/c", script], { stdio: "inherit" });
  rmSync(join(outDir, "shell-obj"), { recursive: true, force: true });
  rmSync(script, { force: true });
  const dll = join(outDir, SHELL_DLL);
  const msix = dllOnly ? null : join(outDir, IDENTITY_MSIX);
  if (!existsSync(dll) || (msix && !existsSync(msix))) throw new Error("[shell-identity] build reported success but wrote nothing");
  console.log(`[shell-identity] built ${dll}${msix ? ` and ${msix}` : ""}`);
  return { dll, msix };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = resolve(process.argv[2] ?? join(here, "..", "out"));
  const built = buildShellIdentity({ outDir: out, dllOnly: process.argv.includes("--dll-only") });
  if (!built && process.platform === "win32") process.exit(1);
}
