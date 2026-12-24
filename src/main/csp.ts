/**
 * The renderer's Content Security Policy, as a pure function so it can be
 * tested. session.ts attaches the result to every renderer document.
 *
 * Two allowances exist for the Vault (E2EE Spaces):
 * - `'wasm-unsafe-eval'` in script-src: libsodium instantiates WebAssembly
 *   from bytes inside the vendored e2ee bundle. Chromium refuses that under a
 *   bare 'self'. This permits WebAssembly compilation only, not JS eval.
 * - the R2 S3 endpoints in connect-src: encrypted chunks move renderer <-> R2
 *   directly over presigned URLs, never through the API. The two hostnames are
 *   the same ones apps/web/public/_headers names (main account + EU jurisdiction).
 */
export const E2EE_CHUNK_ORIGINS: readonly string[] = [
  "https://0b25394b353c95a526538e19706809e8.r2.cloudflarestorage.com",
  "https://0b25394b353c95a526538e19706809e8.eu.r2.cloudflarestorage.com",
];

/**
 * Chunk origins for the policy: E2EE_CHUNK_ORIGINS unless `override` (the
 * E2EE_CHUNK_ORIGINS env var, read in a development run only) names a comma- or
 * whitespace-separated list - a bucket move must be testable before a release.
 */
export function chunkOrigins(override: string | undefined): string[] {
  const list = (override ?? "").split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  const valid: string[] = [];
  for (const entry of list) {
    const origin = cspSource(entry, { keepPath: false });
    if (origin) valid.push(origin);
    else console.warn(`[csp] ignoring E2EE_CHUNK_ORIGINS entry that is not an https origin: ${JSON.stringify(entry)}`);
  }
  return valid.length > 0 ? valid : [...E2EE_CHUNK_ORIGINS];
}

/**
 * Characters that mean something to the CSP grammar (directive and source
 * separators, keyword quotes) or have no business in an origin. Rejected
 * outright, never stripped: a value carrying any of them is a
 * misconfiguration, and "fixing" it would only hide that.
 */
// eslint-disable-next-line no-control-regex
const POLICY_SYNTAX = /[\s;,'"\x00-\x1f\x7f]/;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * `value` as a CSP source expression, or null when it is not one we will put
 * in the policy (Strix #56, CWE-1284).
 *
 * The policy is a string joined with "; ", and the env overrides
 * (E2EE_CHUNK_ORIGINS, ONLYOFFICE_SERVER_URL, API_BASE) used to be
 * interpolated verbatim: `https://bucket.example; script-src-elem * 'unsafe-inline'`
 * closed the directive and opened one that outranks script-src for every
 * <script> element, in the document that holds window.electronAPI. Every
 * value is parsed as an absolute URL and re-serialised; only https (or http
 * to a loopback host, for `electron-vite dev` and a local document server)
 * is accepted, with no credentials, query or fragment. `keepPath` keeps the
 * path (without its trailing slash) for the document server, which may be
 * self-hosted under a prefix; everything else is reduced to its origin.
 */
export function cspSource(value: string, opts: { keepPath: boolean }): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return null;
  if (POLICY_SYNTAX.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const secure = url.protocol === "https:";
  const loopback = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  if (!secure && !loopback) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  const path = opts.keepPath ? url.pathname.replace(/\/+$/, "") : "";
  const out = `${url.origin}${path}`;
  // The serialised form is percent-encoded by URL, but check again: whatever
  // reaches the policy must be a single source token.
  return POLICY_SYNTAX.test(out) ? null : out;
}

/**
 * `docsBase` (the ONLYOFFICE_SERVER_URL override, or the default) validated
 * the same way, falling back to the default document server when invalid.
 */
export const DEFAULT_DOCS_BASE = "https://docs.dosya.dev";
export function docsBaseFrom(override: string | undefined): string {
  if (!override) return DEFAULT_DOCS_BASE;
  const ok = cspSource(override, { keepPath: true });
  if (ok) return ok;
  console.warn(`[csp] ignoring ONLYOFFICE_SERVER_URL that is not an https URL: ${JSON.stringify(override)}`);
  return DEFAULT_DOCS_BASE;
}

/** Inputs as they may enter a policy: each value validated, invalid ones dropped. */
function sanitizeInputs({ apiBase, docsBase, chunkOrigins }: CspInputs): CspInputs {
  return {
    // An invalid API base is dropped rather than replaced: the app then fails
    // closed (cannot reach any API) instead of silently trusting a guess.
    apiBase: cspSource(apiBase, { keepPath: false }) ?? "",
    docsBase: cspSource(docsBase, { keepPath: true }) ?? DEFAULT_DOCS_BASE,
    chunkOrigins: chunkOrigins
      .map((o) => cspSource(o, { keepPath: false }))
      .filter((o): o is string => o !== null),
  };
}

/** Collapse the double spaces an empty (dropped) source leaves behind. */
const tidy = (directive: string): string => directive.replace(/ {2,}/g, " ").trimEnd();

export type CspInputs = {
  apiBase: string;
  docsBase: string;
  chunkOrigins: readonly string[];
};

/**
 * The ONE document-server file the renderer may run as script: ONLYOFFICE's
 * api.js. The renderer holds window.electronAPI, so granting the whole docs
 * host script-src meant any file a write bug there could place ran beside the
 * IPC bridge (bounty). The editor also pins this file with SRI from the API
 * (EditorPage.tsx); api.js itself only creates iframes, which frame-src covers.
 */
export function docsApiScript(docsBase: string): string {
  return `${docsBase.replace(/\/+$/, "")}/web-apps/apps/api/documents/api.js`;
}

/** The socket form of the API origin (live chat), e.g. wss://api.dosya.dev. */
const socketOrigin = (apiBase: string): string => apiBase.replace(/^http/, "ws");

// Both builders validate their own inputs (sanitizeInputs) instead of trusting
// the caller: the env overrides of a development run are typed by hand, and
// one stray ";" must not be able to rewrite the policy.

/** Strict policy for packaged builds served from app://bundle. */
export function packagedCsp(raw: CspInputs): string {
  const { apiBase, docsBase, chunkOrigins } = sanitizeInputs(raw);
  return [
    "default-src 'self'",
    `script-src 'self' 'wasm-unsafe-eval' ${docsApiScript(docsBase)}`,
    // MapLibre builds its render worker from a blob: URL. worker-src has no
    // policy of its own here, so it falls back to script-src, which does not
    // allow blob: - the worker was refused, MapLibre threw inside a React
    // effect, and the whole renderer unmounted to a white window. Kept
    // separate from script-src on purpose: this permits a worker built from
    // a blob, not inline script anywhere.
    "worker-src 'self' blob:",
    // blob: throughout for the ebook reader: foliate-js renders the book
    // inside a blob iframe and hands it the book's OWN stylesheets, fonts and
    // media as blob/data URLs. Without these the reader loads and then
    // quietly drops the book's typography and images.
    "style-src 'self' 'unsafe-inline' blob:",
    `img-src 'self' data: blob: ${apiBase} ${docsBase}`,
    // sentry-ipc: is the crash reporter's renderer-to-main fallback (a fetch
    // to a privileged in-process scheme, never the network) used only if the
    // preload's IPC bridge is unavailable.
    // The socket origin is for the live chat room (support-chat); http(s) sources do not cover ws(s) everywhere.
    `connect-src 'self' sentry-ipc: ${apiBase} ${socketOrigin(apiBase)} ${docsBase} ${chunkOrigins.join(" ")}`,
    // In-app file viewer: <video>/<audio> stream from the API, and the PDF
    // preview loads /raw in an <iframe>. Without these, media falls back to
    // default-src 'self' and gets blocked. dosya-media: is a Music song kept
    // on this Mac, served from disk by main (media-protocol.ts) - media only,
    // never connect-src, so no script can fetch the files.
    `media-src 'self' blob: data: dosya-media: ${apiBase}`,
    `frame-src 'self' blob: ${apiBase} ${docsBase}`,
    "font-src 'self' data: blob:",
    "object-src 'none'",
    "base-uri 'self'",
  ].map(tidy).join("; ");
}

/** Looser policy for `electron-vite dev` on localhost: inline/eval + ws for HMR. */
export function devCsp(raw: CspInputs): string {
  const { apiBase, docsBase, chunkOrigins } = sanitizeInputs(raw);
  return [
    "default-src 'self' http://localhost:* ws://localhost:*",
    `script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' ${docsApiScript(docsBase)}`,
    // Same as the packaged policy: the map's worker comes from a blob.
    "worker-src 'self' blob: http://localhost:*",
    "style-src 'self' 'unsafe-inline' blob:",
    `img-src 'self' data: blob: http://localhost:* ${apiBase} ${docsBase}`,
    `connect-src 'self' sentry-ipc: http://localhost:* ws://localhost:* ${apiBase} ${socketOrigin(apiBase)} ${docsBase} ${chunkOrigins.join(" ")}`,
    `media-src 'self' blob: data: dosya-media: http://localhost:* ${apiBase}`,
    `frame-src 'self' blob: http://localhost:* ${apiBase} ${docsBase}`,
    "font-src 'self' data: blob:",
    "object-src 'none'",
    "base-uri 'self'",
  ].map(tidy).join("; ");
}

/**
 * The ebook reader's own policy, for app://bundle/reader/*.html.
 *
 * The reader (BookViewer.tsx frames /reader/index.html) renders UNTRUSTED
 * books: foliate-js turns each chapter into a blob: document in a same-origin
 * iframe, and a blob: document inherits the policy of the page that made it.
 * Under packagedCsp() a book's chapter would sit beside the api, the document
 * server and the R2 hosts in connect-src, in the origin that holds
 * window.electronAPI. This is the reader page's meta policy
 * (scripts/reader-template.mjs READER_CSP_HEADER) as a header, so it holds
 * even if a build drops the meta again; scripts/lib/reader-parity.test.ts
 * keeps the two equal.
 *
 * connect-src blob: only: the book bytes come from the parent through the
 * __dosya* bridge, and sanitize.ts reads each chapter blob back to clean it.
 * frame-ancestors 'self': only the app's own window may frame it.
 */
export function readerCsp(): string {
  return [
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
    "frame-ancestors 'self'",
  ].join("; ");
}

/** True for a path the app:// handler serves the reader policy on. */
export function isReaderDocument(rel: string): boolean {
  return /^\/reader\/[^/]*\.html?$/i.test(rel);
}
