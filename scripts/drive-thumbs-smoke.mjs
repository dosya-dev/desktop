#!/usr/bin/env node
// End-to-end check of dosya drive thumbnails on a real Windows machine (CI).
//
//   node scripts/drive-thumbs-smoke.mjs <dosya-cloud-files.node> <shell-client.exe> <package AUMID>
//
// Needs the identity package registered (scripts/shell-identity-smoke.ps1).
// Sets up a sync root with dehydrated image placeholders and runs the app's
// own thumbnail pipe (src/main/win-drive/thumb-pipe.ts), then:
//   1. asks dosya-shell.dll's thumbnail class directly (PNG and WebP replies);
//   2. asks the shell the way File Explorer does, and checks that it reached
//      our handler and did NOT download (hydrate) the file.
// The sync root is registered by a process started through the package (the
// AUMID; scripts/shell-identity-smoke.ps1 puts probe-register.exe there as
// dosya.exe), as the app does with --dosya-register-drive. That ties the
// package's windows.cloudFiles thumbnail handler to the drive.
import { execFile } from "node:child_process";
import { readFileSync, rmSync as rmFile } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { deflateSync, crc32 } from "node:zlib";
import { startThumbServer } from "../src/main/win-drive/thumb-pipe.ts";

const run = promisify(execFile);
const [addonArg, clientArg, aumid] = process.argv.slice(2);
const cf = createRequire(import.meta.url)(resolve(addonArg));
const client = resolve(clientArg);

/** A w x h opaque PNG, built by hand (no image library on the runner). */
function png(w, h) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rows = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(1 + w * 3);
    for (let x = 0; x < w; x++) row.set([200, (x * 4) & 255, (y * 4) & 255], 1 + x * 3);
    rows.push(row);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
// The API's thumbnails are WebP: a 1x1 lossless WebP.
const WEBP = Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64");
const PNG = png(64, 48);

const root = mkdtempSync(join(tmpdir(), "dosya-thumbs-"));
const id = cf.syncRootId(`thumbs${process.pid}`);
const files = { "photo-png.jpg": PNG, "photo-webp.jpg": WEBP, "shell-a.jpg": PNG, "shell-b.jpg": PNG };
const requests = [];
const hydrated = [];
let failed = false;
const step = (m) => console.log(`[thumbs] ${m}`);
const fail = (m) => {
  failed = true;
  console.error(`[thumbs] FAIL: ${m}`);
};

function onCallback(kind, req) {
  try {
    if (kind === "fetchPlaceholders") {
      cf.transferPlaceholders(req, Object.keys(files).map((name) => ({
        name, identity: JSON.stringify({ f: name }), size: 1_000_000, mtimeMs: Date.now(),
      })), true);
    } else if (kind === "fetchData") {
      hydrated.push(JSON.parse(req.identity).f);
      cf.transferData(req, 0, Buffer.alloc(0), false); // refuse: a preview must never download
    }
  } catch (e) {
    fail(`${kind} threw ${e.message}`);
  }
}

const server = startThumbServer(async (req) => {
  const name = req.path.split("\\").pop();
  requests.push(`${name}@${req.size}`);
  return files[name] ?? null;
}, { log: (m, e) => console.warn(m, e) });

const sh = async (args) => {
  try {
    const { stdout } = await run(client, args, { timeout: 60_000 });
    return stdout.trim();
  } catch (e) {
    return `${(e.stdout ?? "").trim()} (exit ${e.code})`;
  }
};

try {
  const result = join(tmpdir(), "dosya-register-result.txt");
  rmFile(result, { force: true });
  // The addon's own runInPackage, as host.ts uses it (the real app passes no spec; the probe needs one).
  const code = await cf.runInPackage(aumid, `--dosya-register-drive "${[id, root, "dosya thumbs", `${process.execPath},0`, "1"].join("|")}"`, 60_000);
  step(`runInPackage exit ${code}`);
  const outcome = readFileSync(result, "utf8").trim();
  step(`registered through the package: ${outcome}`);
  if (!outcome.startsWith("0x00000000 ") || outcome.endsWith(" none")) throw new Error(`registration through the package failed: ${outcome}`);
  cf.connect(root, onCallback);
  await run("cmd.exe", ["/d", "/c", "dir", "/b", root]);

  step("thumbnail class, PNG reply");
  let out = await sh(["thumbdirect", join(root, "photo-png.jpg"), "256"]);
  step(out);
  if (!/thumb=64x48/.test(out)) fail("PNG thumbnail not drawn");

  step("thumbnail class, WebP reply");
  out = await sh(["thumbdirect", join(root, "photo-webp.jpg"), "256"]);
  step(out);
  // Windows Server has no WebP codec (WINCODEC_ERR_COMPONENTNOTFOUND); Windows 10/11 desktops ship one.
  if (/0x88982F8B/.test(out)) console.log("::warning::no WebP decoder on this machine; Windows desktops have one");
  else if (!/thumb=1x1/.test(out)) fail("WebP thumbnail not drawn");

  step("shell thumbnail (the File Explorer path)");
  out = await sh(["thumbshell", join(root, "shell-a.jpg"), "256"]);
  step(out);
  const reached = requests.some((r) => r.startsWith("shell-a.jpg"));
  step(`shell reached our handler: ${reached}; hydrated: ${JSON.stringify(hydrated)}; requests: ${requests.join(", ")}`);
  // Windows' own thumbnail lookup on this server never creates the handler
  // (WTS_E_FAILEDEXTRACTION without a call); File Explorer on a desktop is the
  // real test. Reported, not failed.
  if (!reached) console.log("::warning::the shell thumbnail path did not reach dosya on this runner (check in File Explorer on Windows 11)");
  if (hydrated.includes("shell-a.jpg")) fail("the shell downloaded the file for its thumbnail");
} catch (e) {
  fail(e.stack ?? String(e));
} finally {
  server.close();
  try { cf.disconnect(); } catch { /* ignore */ }
  try {
    await cf.unregister(id);
    step("unregistered from outside the package");
  } catch (e) {
    fail(`unregister of a package-registered root failed: ${e.message}`);
  }
  try { rmSync(root, { recursive: true, force: true }); } catch { /* the filter may hold it */ }
}
console.log(failed ? "[thumbs] FAILED" : "[thumbs] OK");
process.exit(failed ? 1 : 0);
