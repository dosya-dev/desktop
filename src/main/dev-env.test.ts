import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";

import { devEnv, keepCertificateChecks, serverBases } from "./dev-env.ts";

/** Run with `npm run test:unit` - Node's own test runner, no Electron. */

const PRODUCTION = { apiBase: "https://api.dosya.dev", webAppBase: "https://app.dosya.dev" };
const LOCAL = { apiBase: "http://localhost:4322", webAppBase: "http://localhost:5173" };

test("an installed copy signs in to and syncs with production, whatever the environment says", () => {
  assert.deepEqual(serverBases(true, {}), PRODUCTION);
  for (const other of ["https://api.other.example", "http://127.0.0.1:4599", "http://localhost:4322", "not a url", " ", ""]) {
    assert.deepEqual(serverBases(true, { API_BASE: other, WEB_APP_BASE: other }), PRODUCTION, JSON.stringify(other));
  }
});

test("a development run uses the servers the environment names, local ones when it names none", () => {
  assert.deepEqual(serverBases(false, { API_BASE: "http://127.0.0.1:4599", WEB_APP_BASE: "http://127.0.0.1:4600" }), {
    apiBase: "http://127.0.0.1:4599",
    webAppBase: "http://127.0.0.1:4600",
  });
  assert.deepEqual(serverBases(false, {}), LOCAL);
  assert.deepEqual(serverBases(false, { API_BASE: "", WEB_APP_BASE: "" }), LOCAL);
});

test("development switches do not exist in an installed copy", () => {
  const env = { NODE_ENV: "test", ONLYOFFICE_SERVER_URL: "https://docs.other.example" };
  assert.deepEqual(devEnv(true, env), {});
  assert.deepEqual(devEnv(false, env), env);
});

/** Stands in for Node's lists of certificate authorities, and notes what was read and set. */
function certificateLists(installed: () => string[]) {
  const seen: { read: (string | undefined)[]; set: unknown[] } = { read: [], set: [] };
  return {
    seen,
    lists: {
      getCACertificates: (type?: string) => {
        seen.read.push(type);
        return type === "system" ? installed() : ["public one", "public two"];
      },
      setDefaultCACertificates: (certs: readonly unknown[]) => void seen.set.push(certs),
    },
  };
}

test("an installed copy checks certificates even where the machine tells Node not to", () => {
  const installed: Record<string, string | undefined> = { NODE_TLS_REJECT_UNAUTHORIZED: "0", PATH: "/usr/bin" };
  const { seen, lists } = certificateLists(() => ["the company's own"]);
  keepCertificateChecks(true, installed, lists);
  // The computer's own certificates count as well, here and in every process this one starts.
  assert.deepEqual(installed, { PATH: "/usr/bin", NODE_USE_SYSTEM_CA: "1" });
  assert.deepEqual(seen.set, [["public one", "public two", "the company's own"]]);

  // A local API may run on a certificate nobody signed.
  const development: Record<string, string | undefined> = { NODE_TLS_REJECT_UNAUTHORIZED: "0" };
  const dev = certificateLists(() => ["the company's own"]);
  keepCertificateChecks(false, development, dev.lists);
  assert.deepEqual(development, { NODE_TLS_REJECT_UNAUTHORIZED: "0" });
  assert.deepEqual(dev.seen, { read: [], set: [] });

  // The app has to call it, and at the top of main: before anything can connect.
  const main = readFileSync(join(import.meta.dirname, "index.ts"), "utf8");
  assert.match(main, /^keepCertificateChecks\(app\.isPackaged, process\.env\);$/m);
});

test("nothing is read or changed for a machine that never switched the checks off", () => {
  // Node itself only ever listened to "0".
  for (const value of [undefined, "", "1", "false", "0 ", "00"]) {
    const env: Record<string, string | undefined> = { PATH: "/usr/bin", ...(value === undefined ? {} : { NODE_TLS_REJECT_UNAUTHORIZED: value }) };
    const { seen, lists } = certificateLists(() => ["the company's own"]);
    keepCertificateChecks(true, env, lists);
    assert.deepEqual(env, { PATH: "/usr/bin" }, JSON.stringify(value));
    assert.deepEqual(seen, { read: [], set: [] }, JSON.stringify(value));
  }
});

test("the app starts, checks on, where the computer's certificates cannot be read", (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const broken = {
    "an older Node": {},
    "a store that cannot be opened": certificateLists(() => { throw new Error("no access"); }).lists,
    "a certificate Node cannot read": {
      getCACertificates: () => ["not a certificate"],
      setDefaultCACertificates: () => { throw new Error("bad certificate"); },
    },
  };
  for (const [name, lists] of Object.entries(broken)) {
    const env: Record<string, string | undefined> = { NODE_TLS_REJECT_UNAUTHORIZED: "0" };
    assert.doesNotThrow(() => keepCertificateChecks(true, env, lists), name);
    assert.equal("NODE_TLS_REJECT_UNAUTHORIZED" in env, false, name);
  }
  assert.equal(warnings.mock.callCount(), 3, "the log does not say that they are missing");
});

/**
 * What our own code reads from the environment without devEnv(), and why that
 * is harmless in an installed copy. A read that names a server, skips a check
 * or a question, or picks code to load does not belong here.
 */
const HARMLESS: Record<string, string> = {
  "main/index.ts ELECTRON_RENDERER_URL": "only read when the copy is not packaged",
  "main/index.ts NODE_ENV": "usage reports start switched off, and a reset quits without reopening the app",
  "main/index.ts DOSYA_WINDOW_RECLAIM_MS": "how long a hidden window stays in memory",
  "main/index.ts env": "where the AppImage and its desktop entry are, and which process sync runs in",
  "main/ipc.ts ELECTRON_RENDERER_URL": "rendererOrigin() drops it in a packaged copy",
  "main/ipc.ts NODE_ENV": "turns the two display switches below on",
  "main/ipc.ts DOSYA_E2E_PLATFORM": "which system's window buttons the interface leaves room for",
  "main/ipc.ts DOSYA_E2E_OS_DIR": "which side those buttons are on",
  "main/ipc.ts env": "which store the copy came from, as text",
  "main/resource-monitor.ts env": "memory and concurrency limits",
  "main/session.ts ELECTRON_RENDERER_URL": "only read when the copy is not packaged",
  "main/sync/ipc-handlers.ts ELECTRON_RENDERER_URL": "rendererOrigin() drops it in a packaged copy",
  "main/sync/ipc-handlers.ts NODE_ENV": "adds a function only main process code can call",
  "main/telemetry.ts env": "which store the copy came from, as a tag",
  "main/win-shell/taskbar.ts SystemRoot": "set by Windows, where Explorer is",
};

test("the main process reads nothing else straight from the environment", () => {
  const SRC = join(import.meta.dirname, "..");
  const files = ["main", "engine", "preload"].flatMap((dir) =>
    readdirSync(join(SRC, dir), { recursive: true, encoding: "utf8" })
      .map((p) => `${dir}/${p.split(sep).join("/")}`)
      .filter((p) => p.endsWith(".ts") && !p.endsWith(".test.ts")));
  assert.ok(files.includes("main/index.ts") && files.length > 60, `the walk is broken: ${files.length} files`);

  const reads = files.flatMap((file) => {
    const code = readFileSync(join(SRC, file), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      // Handed over together with isPackaged: that function decides, and has its own tests.
      .replace(/app\.isPackaged,\s*process\.env\s*\)|process\.env,\s*app\.isPackaged/g, "");
    return [...code.matchAll(/\bprocess\s*\??\.\s*env\b(?:\s*\??\.\s*(\w+)|\s*(?:\?\.)?\[\s*["'`](\w+)["'`]\s*\])?/g)]
      .map((m) => `${file} ${m[1] ?? m[2] ?? "env"}`);
  });
  assert.ok(reads.includes("main/index.ts ELECTRON_RENDERER_URL"), "the scan finds no reads at all");

  const unreviewed = [...new Set(reads)].filter((read) => !(read in HARMLESS));
  assert.deepEqual(
    unreviewed,
    [],
    `an installed copy would obey whoever set these variables. Read them through devEnv() (dev-env.ts), ` +
      `or list them above with the reason they are harmless:\n  ${unreviewed.join("\n  ")}\n`,
  );
});
