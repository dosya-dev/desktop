import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { READER_CSP, READER_CSP_HEADER, READER_TEMPLATE, readerTemplateProblems } from "../reader-template.mjs";
import { isReaderDocument, readerCsp } from "../../src/main/csp.ts";

/**
 * Reader isolation (bounty). The desktop reader is a copy of the web reader:
 * same foliate-js, same page glue, same chapter sanitiser, same page template
 * with its strict meta CSP. A fix that lands in one and not the other is a
 * hole in the other, so the shared files must stay byte-identical. The parity
 * half is skipped where apps/web is not checked out (the public desktop mirror
 * carries apps/desktop only); the policy half always runs.
 */
const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const DESKTOP = here("../../");
const WEB = here("../../../web/");
const skip = existsSync(WEB + "src/lib/reader/reader-page/sanitize.ts") ? false : "apps/web is not checked out here";

const SHARED: [desktop: string, web: string][] = [
  ["src/renderer/lib/reader/reader-page/sanitize.ts", "src/lib/reader/reader-page/sanitize.ts"],
  ["src/renderer/lib/reader/reader-page/main.js", "src/lib/reader/reader-page/main.js"],
  ["src/renderer/lib/reader/reader-page/txt.js", "src/lib/reader/reader-page/txt.js"],
  ["scripts/reader-template.mjs", "scripts/reader-template.mjs"],
  ["src/renderer/lib/reader/foliate-js/paginator.js", "src/lib/reader/foliate-js/paginator.js"],
  ["src/renderer/lib/reader/foliate-js/fixed-layout.js", "src/lib/reader/foliate-js/fixed-layout.js"],
];

for (const [d, w] of SHARED) {
  test(`${d} is the web copy verbatim`, { skip }, () => {
    assert.equal(readFileSync(DESKTOP + d, "utf8"), readFileSync(WEB + w, "utf8"),
      `apps/desktop/${d} drifted from apps/web/${w}: copy the web file again`);
  });
}

test("the built reader page is the template, and the template passes its guard", () => {
  assert.deepEqual(readerTemplateProblems(READER_TEMPLATE), []);
  const built = readFileSync(DESKTOP + "src/renderer/public/reader/index.html", "utf8");
  assert.equal(built, READER_TEMPLATE, "src/renderer/public/reader/index.html is stale: run npm run build:reader");
  assert.ok(built.includes(`<meta http-equiv="Content-Security-Policy" content="${READER_CSP}">`));
});

test("the built reader bundle sanitises chapters and decides the chapter sandbox at runtime", () => {
  const js = readFileSync(DESKTOP + "src/renderer/public/reader/reader.js", "utf8");
  assert.ok(js.includes("__dosyaChapterSandbox"), "reader.js was built without the chapter-sandbox plugin");
  assert.ok(!js.includes("setAttribute('sandbox', 'allow-same-origin allow-scripts')")
    && !js.includes('setAttribute("sandbox","allow-same-origin allow-scripts")'),
    "reader.js still hard-codes allow-scripts on chapter iframes");
});

test("the app:// handler's reader header is the page's meta policy plus frame-ancestors", () => {
  assert.equal(readerCsp(), READER_CSP_HEADER);
  assert.ok(readerCsp().includes("frame-ancestors 'self'"));
  assert.ok(!/https?:|wss?:|'unsafe-eval'/.test(readerCsp()));
});

test("the reader policy is chosen for the reader page however its path is spelled", () => {
  for (const p of ["/reader/index.html", "/READER/INDEX.HTML", "/Reader/index.htm"]) assert.equal(isReaderDocument(p), true, p);
  for (const p of ["/index.html", "/reader/reader.js", "/x/reader/index.html", "/reader/sub/index.html"]) assert.equal(isReaderDocument(p), false, p);
});
