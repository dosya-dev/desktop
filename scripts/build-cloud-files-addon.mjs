#!/usr/bin/env node
// Build the dosya drive addon (native/windows/DosyaCloudFiles) with MSVC.
//
// Windows only, x64. Plain Node-API against the node-api-headers package, like
// the macOS addon (build-file-provider-addon.mjs): no node-gyp, no Electron
// headers, so one binary loads in any Electron whose Node-API is >= 8.
//
// The Node-API symbols are resolved from an import library generated from
// node_api.def (which names node.exe) and redirected to the host executable
// at load time by src/delay_load_hook.cpp.
//
// Visual Studio is found with vswhere and its x64 environment loaded from
// vcvars64.bat, so this runs from any shell, including CI's.
//
//   node scripts/build-cloud-files-addon.mjs [outDir]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const sources = join(here, "..", "native", "windows", "DosyaCloudFiles", "src");

/** What main requires (win-drive/addon.ts) and afterPack embeds. Keep in step. */
export const CLOUD_FILES_ADDON = "dosya-cloud-files.node";

export function nodeApiDir() {
  // CI builds the addon without installing the whole app; it points here.
  if (process.env.NODE_API_HEADERS_DIR) return process.env.NODE_API_HEADERS_DIR;
  const require = createRequire(import.meta.url);
  return dirname(require.resolve("node-api-headers"));
}

export function findVcvars() {
  const pf86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
  const vswhere = join(pf86, "Microsoft Visual Studio", "Installer", "vswhere.exe");
  if (!existsSync(vswhere)) return null;
  const install = execFileSync(
    vswhere,
    ["-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath"],
    { encoding: "utf8" },
  ).trim();
  const vcvars = install && join(install, "VC", "Auxiliary", "Build", "vcvars64.bat");
  return vcvars && existsSync(vcvars) ? vcvars : null;
}

/** The commands, as one .cmd script run after vcvars64.bat. Exported for tests. */
export function buildScript({ vcvars, outDir, headers }) {
  const include = join(headers, "include");
  const def = join(headers, "def", "node_api.def");
  const obj = join(outDir, "obj");
  const q = (p) => `"${p}"`;
  return [
    "@echo off",
    `call ${q(vcvars)} >nul || exit /b 1`,
    `if not exist ${q(obj)} mkdir ${q(obj)}`,
    // Import library for the Node-API exports, named after node.exe.
    `lib /nologo /def:${q(def)} /name:node.exe /machine:x64 /out:${q(join(obj, "node.lib"))} || exit /b 1`,
    // Objects land in the current directory: a quoted /Fo"dir\" would end in
    // \" , which cl reads as an escaped quote and swallows the source names.
    `cd /d ${q(obj)} || exit /b 1`,
    [
      "cl /nologo /c /O2 /MT /EHsc /std:c++20 /permissive- /W3 /bigobj /utf-8",
      "/DUNICODE /D_UNICODE /DNAPI_VERSION=8 /DWINRT_LEAN_AND_MEAN",
      `/I${q(include)}`,
      q(join(sources, "addon.cpp")),
      q(join(sources, "delay_load_hook.cpp")),
      "|| exit /b 1",
    ].join(" "),
    [
      "link /nologo /DLL /OPT:REF /OPT:ICF",
      `/OUT:${q(join(outDir, CLOUD_FILES_ADDON))}`,
      q(join(obj, "addon.obj")),
      q(join(obj, "delay_load_hook.obj")),
      q(join(obj, "node.lib")),
      "delayimp.lib cldapi.lib windowsapp.lib advapi32.lib",
      "/DELAYLOAD:node.exe",
      "|| exit /b 1",
    ].join(" "),
  ].join("\r\n");
}

/**
 * Build into outDir and return the .node path, or null when this machine
 * cannot build it (not Windows, or no Visual Studio C++ tools).
 */
export function buildCloudFilesAddon({ outDir }) {
  if (process.platform !== "win32") {
    console.log("[cloud-files-addon] not Windows: skipped");
    return null;
  }
  const vcvars = findVcvars();
  if (!vcvars) {
    console.warn("[cloud-files-addon] Visual Studio C++ tools not found: skipped");
    return null;
  }
  mkdirSync(outDir, { recursive: true });
  const script = join(outDir, "build-cloud-files.cmd");
  writeFileSync(script, buildScript({ vcvars, outDir, headers: nodeApiDir() }));
  execFileSync("cmd.exe", ["/d", "/s", "/c", script], { stdio: "inherit" });
  rmSync(join(outDir, "obj"), { recursive: true, force: true });
  rmSync(script, { force: true });
  const built = join(outDir, CLOUD_FILES_ADDON);
  if (!existsSync(built)) throw new Error("[cloud-files-addon] link reported success but wrote nothing");
  console.log(`[cloud-files-addon] built ${built}`);
  return built;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = resolve(process.argv[2] ?? join(here, "..", "out"));
  const built = buildCloudFilesAddon({ outDir: out });
  if (!built && process.platform === "win32") process.exit(1);
}
