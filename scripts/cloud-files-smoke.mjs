#!/usr/bin/env node
// End-to-end check of the dosya drive addon on a real Windows machine (CI's
// windows runner or a developer PC). Plain Node, no Electron, no network:
//
//   1. register a sync root in a temp folder and connect to it;
//   2. another process lists the folder   -> fetchPlaceholders  -> 2 placeholders
//   3. another process reads the file     -> fetchData          -> hydrated bytes
//   4. explicit dehydrate + hydrate through the addon
//   5. another process deletes the file   -> notifyDelete       -> allowed
//   6. disconnect and unregister.
//
// Reads and deletes go through child processes: the connection blocks this
// process's own implicit hydration (CF_CONNECT_FLAG_BLOCK_SELF_IMPLICIT_HYDRATION)
// and acknowledges its own deletes without asking JS, exactly as in the app.
//
//   node scripts/cloud-files-smoke.mjs <path-to-dosya-cloud-files.node>
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { promisify } from "node:util";

const run = promisify(execFile);
const addonPath = resolve(process.argv[2] ?? "out/dosya-cloud-files.node");
const cf = createRequire(import.meta.url)(addonPath);

const CONTENT = Buffer.from("hello from the dosya drive smoke test\n".repeat(300)); // > 4 KiB: two transfer chunks
const root = mkdtempSync(join(tmpdir(), "dosya-drive-smoke-"));
const id = cf.syncRootId(`smoke${process.pid}`);
const seen = [];
let failed = false;

const step = (name) => console.log(`[smoke] ${name}`);
const fail = (msg) => {
  failed = true;
  console.error(`[smoke] FAIL: ${msg}`);
};

const timer = setTimeout(() => {
  fail("timed out after 90 s");
  cleanup().finally(() => process.exit(1));
}, 90_000);

async function cleanup() {
  try { cf.disconnect(); } catch (e) { console.warn("disconnect:", e.message); }
  try { await cf.unregister(id); } catch (e) { console.warn("unregister:", e.message); }
  try { rmSync(root, { recursive: true, force: true }); } catch { /* the filter may still hold it */ }
}

function onCallback(kind, req) {
  seen.push(kind);
  try {
    if (kind === "fetchPlaceholders") {
      const hr = cf.transferPlaceholders(req, [
        { name: "hello.txt", identity: JSON.stringify({ f: "file_1" }), size: CONTENT.length, mtimeMs: Date.now() },
        { name: "Sub folder", identity: JSON.stringify({ d: "folder_1" }), isDirectory: true, mtimeMs: Date.now() },
      ], true);
      if (hr !== 0) fail(`transferPlaceholders hr=${hr}`);
    } else if (kind === "fetchData") {
      if (JSON.parse(req.identity).f !== "file_1") fail(`unexpected identity ${req.identity}`);
      // Whole file in 4 KiB-aligned chunks; the last may be short (end of file).
      for (let off = 0; off < CONTENT.length; off += 4096) {
        const hr = cf.transferData(req, off, CONTENT.subarray(off, Math.min(off + 4096, CONTENT.length)), true);
        if (hr !== 0) fail(`transferData hr=${hr} at ${off}`);
      }
    } else if (kind === "notifyDelete") {
      cf.ackDelete(req, true);
    } else if (kind === "notifyRename") {
      cf.ackRename(req, true);
    }
  } catch (e) {
    fail(`${kind} threw ${e.message}`);
  }
}

try {
  step(`register ${id} at ${root}`);
  await cf.register({ id, path: root, displayName: "dosya smoke", iconResource: `${process.execPath},0`, version: "1" });
  step("connect");
  const key = cf.connect(root, onCallback);
  if (typeof key !== "string" || !key) fail("connect returned no key");

  step("list from another process");
  const { stdout: listing } = await run("cmd.exe", ["/d", "/c", "dir", "/b", root]);
  const names = listing.split(/\r?\n/).filter(Boolean).sort();
  if (names.join("|") !== "Sub folder|hello.txt") fail(`listing was ${JSON.stringify(names)}`);

  const file = join(root, "hello.txt");
  let info = cf.placeholderInfo(file);
  step(`placeholder before read: ${JSON.stringify(info)}`);
  if (!info?.isPlaceholder || !info.partial) fail("hello.txt should be a dehydrated placeholder");
  if (info && JSON.parse(info.identity ?? "{}").f !== "file_1") fail("identity did not round-trip");

  step("read from another process (hydrates)");
  // Byte-exact: the SHA-256 another process computes over the hydrated file.
  const ps = `$b=[IO.File]::ReadAllBytes('${file}'); [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($b)).Replace('-','')`;
  const { stdout: hash } = await run("powershell.exe", ["-NoProfile", "-Command", ps], { maxBuffer: 1 << 20 });
  const want = createHash("sha256").update(CONTENT).digest("hex").toUpperCase();
  if (hash.trim() !== want) fail(`content mismatch: ${hash.trim()} != ${want}`);
  info = cf.placeholderInfo(file);
  step(`after read: ${JSON.stringify(info)}`);
  if (info?.partial) fail("still dehydrated after a read");

  step("dehydrate, then hydrate through the addon");
  let hr = await cf.dehydrate(file);
  if (hr !== 0) fail(`dehydrate hr=${hr}`);
  if (!cf.placeholderInfo(file)?.partial) fail("dehydrate left the bytes on disk");
  hr = await cf.hydrate(file);
  if (hr !== 0) fail(`hydrate hr=${hr}`);
  if (cf.placeholderInfo(file)?.partial) fail("hydrate left it dehydrated");

  step("pin and in-sync state");
  if (cf.setPinState(file, "pinned") !== 0) fail("setPinState");
  if (!cf.placeholderInfo(file)?.pinned) fail("pinned attribute not set");
  cf.setPinState(file, "unspecified");
  if (cf.setInSync(file, true) !== 0) fail("setInSync");

  step("delete from another process");
  await run("cmd.exe", ["/d", "/c", "del", "/q", file]);
  if (!seen.includes("notifyDelete")) fail("no notifyDelete callback");
  if (cf.placeholderInfo(file)) fail("file still there after an allowed delete");

  step(`callbacks seen: ${[...new Set(seen)].join(", ")}`);
} catch (e) {
  fail(`${e.stack ?? String(e)}${e.stderr ? `\nstderr: ${e.stderr}` : ""}`);
} finally {
  clearTimeout(timer);
  await cleanup();
}
console.log(failed ? "[smoke] FAILED" : "[smoke] OK");
process.exit(failed ? 1 : 0);
