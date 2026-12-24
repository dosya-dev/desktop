import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";

/**
 * Run with `npm run test:unit`; reads the sources as text. Node's fetch does
 * not use the system's proxy, so on a network where only the proxy leads
 * outside such a request fails while the rest of the app works. api-fetch.ts
 * is the way to send one. Sync has its own client and is left out.
 */
const sources = readdirSync(import.meta.dirname, { recursive: true, encoding: "utf8" })
  .map((p) => p.split(sep).join("/"))
  .filter((p) => p.endsWith(".ts") && !p.endsWith(".test.ts") && !p.startsWith("sync/"));

const code = (file: string) =>
  readFileSync(join(import.meta.dirname, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

test("no part of the main process sends a request with Node's fetch", () => {
  assert.ok(sources.includes("ipc.ts") && sources.includes("win-drive/host.ts"));
  const found = sources.filter((file) => /(?<![.\w])(?:globalThis\.)?fetch\((?!\w+: )|\?\?\s*fetch\b|(?<!typeof )globalThis\.fetch|\bfetch: fetch\b/.test(code(file)));
  assert.deepEqual(found, []);
});

test("no request takes a Cookie header along, which would follow a redirect", () => {
  assert.deepEqual(sources.filter((file) => /\bCookie["']?\s*:/.test(code(file))), []);
});
