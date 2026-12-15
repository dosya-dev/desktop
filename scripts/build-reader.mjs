import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { READER_TEMPLATE, readerTemplateProblems } from "./reader-template.mjs";

/**
 * Inlines the ebook reader into one self-contained HTML string, mirroring
 * apps/mobile/scripts/build-reader.mjs. The reader page itself is shared with
 * mobile: same foliate-js engine, same message protocol, so the desktop app
 * inherits pagination, themes, the TOC and search rather than reimplementing
 * them.
 *
 * The page runs in an iframe here rather than a react-native-webview; the host
 * bridge is shimmed in index.html.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Chapter iframe sandbox, decided at runtime instead of hard-coded.
 *
 * foliate-js sandboxes every chapter iframe with "allow-same-origin
 * allow-scripts". It needs same-origin (the paginator styles, measures and
 * listens to the chapter document from the parent), but allow-scripts is only
 * there for WebKit bug 218086: in WebKit, listeners the PARENT adds to a
 * sandboxed document without allow-scripts never fire, so clicks, links and
 * keys would die. Chromium and Firefox fire them. main.js probes for the bug
 * and sets globalThis.__dosyaChapterSandbox; where the probe passes, chapters
 * get no script permission at all.
 *
 * Patched at bundle time, not in the vendored files (VENDORED.md: never
 * hand-patch). Each file must match exactly once, so an upstream re-vendor that
 * moves the line fails the build rather than quietly restoring allow-scripts.
 */
const SANDBOX_LITERAL = "setAttribute('sandbox', 'allow-same-origin allow-scripts')";
const SANDBOX_RUNTIME = "setAttribute('sandbox', globalThis.__dosyaChapterSandbox ?? 'allow-same-origin allow-scripts')";
const chapterSandboxPlugin = {
  name: "dosya-chapter-sandbox",
  setup(b) {
    b.onLoad({ filter: /foliate-js[\\/](paginator|fixed-layout)\.js$/ }, (args) => {
      const src = readFileSync(args.path, "utf8");
      const count = src.split(SANDBOX_LITERAL).length - 1;
      if (count !== 1) {
        throw new Error(`build-reader: expected one chapter sandbox literal in ${args.path}, found ${count}. Update chapterSandboxPlugin.`);
      }
      return { contents: src.replace(SANDBOX_LITERAL, SANDBOX_RUNTIME), loader: "js" };
    });
  },
};

const result = await build({
  entryPoints: [join(root, "src/renderer/lib/reader/reader-page/main.js")],
  bundle: true,
  format: "iife",
  target: "es2020",
  minify: true,
  write: false,
  // vendor/foliate-js/pdf.js imports ./vendor/pdfjs/pdf.mjs, which is not
  // vendored: it needs ~13MB of fonts and cmaps and a Worker loaded from a real
  // URL, none of which survives being inlined into one string. view.js only
  // reaches it for PDFs, and this app renders those natively in its own viewer.
  external: ["./pdf.js"],
  plugins: [chapterSandboxPlugin],
});

const js = result.outputFiles[0]?.text ?? "";
if (!js || js.trim().length === 0) {
  console.error("build-reader: esbuild produced an empty bundle - refusing to write a stub READER_HTML.");
  process.exit(1);
}

// The page, its CSP meta and the checks it has to pass live in
// reader-template.mjs (shared verbatim with apps/web), where a unit test can
// reach them without a build.
const TEMPLATE = READER_TEMPLATE;

const outDir = join(root, "src/renderer/public/reader");
mkdirSync(outDir, { recursive: true });

// TWO FILES, NOT ONE INLINED STRING.
//
// The reader runs in an iframe, and an iframe inherits the EMBEDDING page's
// Content-Security-Policy - a srcdoc document does not get to relax it with its
// own meta tag. This app's policy is `script-src 'self'`, so an inline <script>
// in the reader page is blocked outright and the reader silently never boots.
// Shipping the bundle as a real same-origin asset satisfies 'self' with no
// policy change and no per-build hash to maintain, and it keeps the reader out
// of the app's own JS bundle.
//
// apps/mobile still inlines its copy: a react-native-webview has no origin to
// serve an asset from, and no parent document whose CSP it inherits.
const SHIM = `// Host bridge shim, PREPENDED into the bundle rather than written as an inline
// <script> in the page. The embedding app's CSP is \`script-src 'self'\` and an
// iframe inherits it, so any inline script here is blocked - which is exactly
// how this shipped broken twice. Being first in the bundle, it still runs
// before main.js touches it.
//
// The page is shared with apps/mobile, where the host is react-native-webview;
// here the host is the parent window. Same message shapes either way, so
// main.js needs no branching.
window.ReactNativeWebView = { postMessage: function (m) { parent.postMessage(m, location.origin); } };
`;
writeFileSync(join(outDir, "reader.js"), SHIM + js);
// GUARD: no inline <script> (silently fatal under `script-src 'self'`), and
// the reader's own strict CSP <meta> must be there. Without it the page falls
// back to the app's global policy, which is what shipped once. Fail the build.
const problems = readerTemplateProblems(TEMPLATE);
if (problems.length) {
  for (const p of problems) console.error(`build-reader: ${p}`);
  process.exit(1);
}
writeFileSync(join(outDir, "index.html"), TEMPLATE);
console.log(`desktop reader assets written (src/renderer/public/reader, ${(js.length / 1024).toFixed(0)} KB)`);
