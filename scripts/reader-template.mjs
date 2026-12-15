/**
 * The reader page (apps/web public/reader/index.html, apps/desktop
 * src/renderer/public/reader/index.html), and the checks it must pass before
 * build-reader.mjs is allowed to write it.
 *
 * Kept apart from build-reader.mjs so a unit test can import it without
 * running esbuild. Shared verbatim by apps/web and apps/desktop (desktop's
 * scripts/lib/reader-parity.test.ts keeps the copies identical).
 *
 * WHY THE META POLICY. The page renders untrusted books: foliate-js turns each
 * chapter into a blob: document in a same-origin iframe, and a blob: document
 * inherits the policy of the page that created it. Without a policy of its
 * own the reader fell back to the app's global CSP, which allows the Google
 * tag, the Cloudflare beacon and the ONLYOFFICE loader in script-src and the
 * api origin in connect-src - none of which a book has any business reaching.
 * This build once regenerated the page without the meta tag the source page
 * (src/lib/reader/reader-page/index.html) carries; assertReaderTemplate makes
 * that a build failure instead of a silent downgrade.
 *
 * The same policy is also sent as a header, plus frame-ancestors, which a meta
 * policy cannot carry (READER_CSP_HEADER): on the web for /reader/* in
 * public/_headers (checked by src/lib/csp-headers.unit.test.ts), on desktop by
 * the app:// handler in src/main/index.ts via src/main/csp.ts readerCsp()
 * (checked by scripts/lib/reader-parity.test.ts).
 *
 * - script-src 'self': reader.js only. No 'unsafe-inline', no blob:, no host.
 * - connect-src blob:: sanitize.ts reads each chapter's blob back to clean it.
 *   The book bytes themselves arrive from the parent through the __dosya*
 *   bridge, never over the network.
 * - frame-src blob:: chapters are blob: documents.
 * - style/img/font/media: the book's own resources, which foliate turns into
 *   blob: (and books inline as data:). 'unsafe-inline' for styles because the
 *   page and the paginator style themselves inline.
 */
export const READER_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' blob:",
  "img-src blob: data:",
  "media-src blob: data:",
  "font-src blob: data:",
  "frame-src blob:",
  "connect-src blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

/** Header form: a meta policy cannot set frame-ancestors, the header must. */
export const READER_CSP_HEADER = `${READER_CSP}; frame-ancestors 'self'`;

export const READER_TEMPLATE = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<meta http-equiv="Content-Security-Policy" content="${READER_CSP}">
<style>
  html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; }
  foliate-view { display: block; height: 100%; }
  /* The gutter between the two pages of a spread. Drawn over the paginator
     because its layout lives in a closed shadow root we cannot style into.
     currentColor at low alpha so it reads on any reading theme without being
     told which one is active. */
  #dosya-gutter {
    position: fixed;
    top: 6%;
    bottom: 6%;
    left: 50%;
    width: 1px;
    background: currentColor;
    opacity: 0.14;
    pointer-events: none;
    display: none;
  }
</style>
</head>
<body>
<script src="./reader.js"></script>
</body>
</html>
`;

/**
 * Returns the reasons a reader page must not ship; empty when it is fine.
 */
export function readerTemplateProblems(html) {
  const problems = [];
  // An inline <script> is silently fatal under script-src 'self': the reader
  // loads, executes nothing, and the viewer falls back to a Download button.
  if (/<script(?![^>]*\ssrc=)/i.test(html)) {
    problems.push("the reader page contains an inline <script>, which its CSP blocks. Move it into the bundle.");
  }
  const meta = /<meta\s+http-equiv=["']Content-Security-Policy["']\s+content=(["'])(.*?)\1/i.exec(html);
  if (!meta) {
    problems.push("the reader page has no <meta http-equiv=\"Content-Security-Policy\">; it would inherit the app's global CSP.");
  } else if (meta[2] !== READER_CSP) {
    problems.push("the reader page's meta CSP is not READER_CSP.");
  }
  // The meta must come before anything that loads: a policy only governs what
  // is fetched after the parser reaches it.
  const metaAt = html.search(/<meta\s+http-equiv=["']Content-Security-Policy["']/i);
  const firstLoad = html.search(/<(script|link|style)\b/i);
  if (metaAt >= 0 && firstLoad >= 0 && firstLoad < metaAt) {
    problems.push("the reader page's meta CSP must come before any <script>, <link> or <style>.");
  }
  return problems;
}
