import { constants, createReadStream, readFileSync } from "fs";
import { createHash, randomUUID } from "crypto";
import { lstat, open, stat, readFile, rename as fsRename, unlink as fsUnlink, link as fsLink } from "fs/promises";
import { LocalChangedDuringDownloadError } from "./download-guard";

/** How a finished download takes its place: over the file the plan expected ("replace") or at a path that must still be empty ("create"). */
export type DownloadLanding = "replace" | "create";
import { basename, extname } from "path";
import { Transform, type Readable } from "stream";
import { longPath } from "./paths";
import { downloadTempPath } from "./long-names";
import { SourceMovedError, sourceReadStream, sourceStat } from "./source-pin";
import { md5FromEtag } from "./etag";
import { UnsafeSyncPathError } from "./filesystem-safety";
import type { EnvProvider } from "./env-provider";
import { sessionCookieHeader } from "../session-cookie";
import { markFromInternet } from "../mark-of-the-web";
import { syncDir } from "./config";
import { DEVICE_ID_HEADER, currentDeviceId, ensureDeviceId } from "./device-id";
import {
  buildChunksCommitBody,
  buildCommitEntry,
  buildOneShotPath,
  buildUploadInitBody,
  collectEntryVersionConflicts,
  sourceMtimeHeaders,
  sourceMtimeSeconds,
  versionConflictFrom,
  versionTargetGoneFrom,
  type UploadInitInput,
} from "./upload-metadata";
import { IDEMPOTENCY_HEADER, ONE_SHOT_MARKER_HEADER, ONE_SHOT_MAX_BYTES, sendOneShot, type OneShotAnswer } from "./one-shot-upload";
import { hashFileDigests } from "./hash";
import { Semaphore, runPool } from "./pool";
import { PARTS_PER_FILE, STEADY_AFTER_PARTS } from "./transfer-concurrency";
import type { RemoteFileInfo, RemoteFolderInfo } from "./types";
import { createProxyCache, type ProxyCache } from "./proxy-cache";
import { parseFolderFingerprint, type FolderFingerprint } from "./folder-fingerprint";
import { noteWithheldFolders, withheldFolders } from "./deletion-guard";
import { isOfflineError } from "./network-errors";
import http from "http";
import https from "https";
import { HttpProxyAgent } from "http-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";
import { URL } from "url";

// ── Bandwidth throttling ────────────────────────────────────────────
// A token bucket shared by all transfers in one direction, so the cap is a
// real aggregate limit rather than per-connection. Rate 0 = unlimited.
class TokenBucket {
  private tokens: number;
  private lastRefill = 0; // set on first use to avoid Date.now() at module load
  constructor(private ratePerSec: number) {
    this.tokens = ratePerSec;
  }
  setRate(ratePerSec: number): void {
    this.ratePerSec = Math.max(0, ratePerSec);
    const burst = this.burst();
    if (this.tokens > burst) this.tokens = burst;
  }
  get unlimited(): boolean {
    return this.ratePerSec <= 0;
  }
  private burst(): number {
    // Allow a small burst so throughput isn't choppy (min 64KB).
    return Math.max(this.ratePerSec, 64 * 1024);
  }
  private refill(): void {
    const now = Date.now();
    if (this.lastRefill === 0) { this.lastRefill = now; return; }
    const elapsed = (now - this.lastRefill) / 1000;
    this.tokens = Math.min(this.burst(), this.tokens + elapsed * this.ratePerSec);
    this.lastRefill = now;
  }
  async take(n: number): Promise<void> {
    if (this.unlimited) return;
    // Loop until enough tokens have refilled for `n` bytes.
    // eslint-disable-next-line no-constant-condition
    while (true) {
      this.refill();
      if (this.tokens >= n) { this.tokens -= n; return; }
      const deficit = n - this.tokens;
      const waitMs = Math.min(200, Math.max(5, (deficit / this.ratePerSec) * 1000));
      await sleep(waitMs);
    }
  }
}

/**
 * Transform that paces a stream to a TokenBucket. On the download side its
 * backpressure slows the socket read (real bandwidth limit); on the upload
 * side it paces bytes to the request. Bypass entirely when the bucket is
 * unlimited so there's zero overhead in the common case.
 */
class ThrottleStream extends Transform {
  constructor(private bucket: TokenBucket) {
    super();
  }
  async _transform(chunk: Buffer, _enc: string, cb: (err?: Error | null) => void): Promise<void> {
    try {
      const CH = 16 * 1024;
      for (let offset = 0; offset < chunk.length; offset += CH) {
        const slice = chunk.subarray(offset, offset + CH);
        await this.bucket.take(slice.length);
        this.push(slice);
      }
      cb();
    } catch (err) {
      cb(err as Error);
    }
  }
}

// Persistent HTTP agents with keep-alive and a bounded socket pool.
// Without these, each request opens a new TCP+TLS handshake (~100ms).
// With keep-alive, connections are reused - critical when uploading
// 38K files (saves ~38K x 100ms = ~63 min of handshake overhead).
// maxSockets is the real concurrency ceiling per host and the main RAM lever
// (each socket ~= one in-flight stream). Kept modest on purpose; the engine's
// worker counts are derived to stay at/under this so workers don't just spin.
// Sized to admit TINY_TRANSFER_CONCURRENCY_CAP (transfer-concurrency.ts): only
// the tiny-file upload pipeline ever runs that deep, and 64 in-flight ~64KB
// streams is ~4MB - the pool is a ceiling, not a driver, so mixed/large
// phases with their smaller worker counts never open sockets they don't use.
const MAX_SOCKETS_PER_HOST = 64;
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: MAX_SOCKETS_PER_HOST });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: MAX_SOCKETS_PER_HOST });

function agentFor(url: string | URL): http.Agent | https.Agent {
  const protocol = typeof url === "string" ? new URL(url).protocol : url.protocol;
  return protocol === "https:" ? httpsAgent : httpAgent;
}


// Cache proxy agents per (target-scheme, proxy-url) so keep-alive still works
// through a corporate proxy instead of a fresh TCP+TLS handshake per request.
const proxyAgentCache = new Map<string, http.Agent>();

/**
 * Build (or reuse) a proxy-aware agent for a target URL through `proxyUrl`.
 * https-proxy-agent tunnels https targets via HTTP CONNECT; http-proxy-agent
 * sends the absolute-URI form for http targets.
 */
function getProxyAgent(targetUrl: string | URL, proxyUrl: string): http.Agent {
  const isHttps = (typeof targetUrl === "string" ? new URL(targetUrl).protocol : targetUrl.protocol) === "https:";
  const key = `${isHttps ? "https" : "http"}|${proxyUrl}`;
  let agent = proxyAgentCache.get(key);
  if (!agent) {
    agent = isHttps
      ? new HttpsProxyAgent(proxyUrl, { keepAlive: true })
      : new HttpProxyAgent(proxyUrl, { keepAlive: true });
    proxyAgentCache.set(key, agent);
  }
  return agent;
}

/**
 * Resolve the agent to use for a request. Returns the shared DIRECT keep-alive
 * agent when the host says DIRECT (unchanged fast path); otherwise a proxy
 * agent routed through the resolved system/corporate proxy. The host provider
 * already applies PAC files and NO_PROXY/bypass rules, so a null proxy here
 * means "go direct".
 *
 * The proxy decision is memoized in `cache` (DSK-012): this used to call
 * `env.resolveProxy()` - a PAC-file evaluation / OS lookup, not a free call -
 * on every single HTTP request the client made, including the thousands fired
 * during a large sync. See proxy-cache.ts.
 *
 * The key is origin + PATHNAME, not origin alone. `resolveProxy` is handed
 * the whole URL because a PAC's `FindProxyForURL(url, host)` may branch on
 * the path - an `shExpMatch` against a path glob is an ordinary thing to find
 * in a corporate PAC - and keying by origin would let the first request to a host
 * decide the proxy for every path on it. That is a misroute, not a slower
 * route: traffic a PAC meant to send through a proxy could go direct, or the
 * reverse.
 *
 * Keyed this way the cache still collapses the repeated control-plane calls
 * (status, listings) that fire constantly, and mostly misses on per-file
 * paths, which is the correct trade: the measured cost of a lookup is small
 * (0.0392 ms mean in the main process - the engine's cross-process call is
 * dearer but was never measured) and a wrong proxy is not.
 *
 * Residual limitation, stated rather than hidden: a PAC that branches on the
 * QUERY STRING is still flattened, because including the query would mean a
 * key per request and no cache at all.
 */
async function resolveAgent(url: string | URL, env: EnvProvider, cache: ProxyCache): Promise<http.Agent | https.Agent> {
  const u = typeof url === "string" ? new URL(url) : url;
  const proxyUrl = await cache.get(`${u.origin}${u.pathname}`, () => env.resolveProxy(u.toString()));
  if (!proxyUrl) return agentFor(u);
  debugLog("[sync] Routing via proxy:", proxyUrl, "for", u.toString());
  return getProxyAgent(u, proxyUrl);
}

let isDev = false;
/** Set from the EnvProvider when a client is constructed. */
function debugLog(...args: unknown[]): void {
  if (isDev) console.log(...args);
}

const RETRY_DELAYS = [1000, 3000, 8000]; // exponential-ish backoff
// Backstop for snapshot pagination. At a typical ~1000 files/page this covers
// tens of millions of files - far beyond any real workspace - while still
// stopping a misbehaving cursor from looping forever.
const MAX_SNAPSHOT_PAGES = 50_000;
const NON_RETRYABLE = new Set(["SESSION_EXPIRED", "RATE_LIMITED"]);
// R2 (like S3) allows at most 10,000 parts in one multipart upload. That, times
// whatever part size the server picks at init time, IS the real size ceiling -
// so it is derived per-upload rather than hardcoded. The old fixed 2 GB cap was
// an artificial floor far below what the resumable path already handled.
const MAX_MULTIPART_PARTS = 10_000;

const MIME_MAP: Record<string, string> = {
  pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png",
  gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
  mp4: "video/mp4", mov: "video/quicktime", avi: "video/x-msvideo", webm: "video/webm",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg",
  zip: "application/zip", gz: "application/gzip", tar: "application/x-tar", "7z": "application/x-7z-compressed", rar: "application/vnd.rar",
  doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  txt: "text/plain", csv: "text/csv", json: "application/json", js: "text/javascript", ts: "text/typescript",
  html: "text/html", css: "text/css", xml: "application/xml", md: "text/markdown",
  py: "text/x-python", rb: "text/x-ruby", go: "text/x-go", rs: "text/x-rust",
  java: "text/x-java-source", c: "text/x-c", cpp: "text/x-c++", h: "text/x-c",
  sh: "application/x-sh", yaml: "application/x-yaml", yml: "application/x-yaml",
  ico: "image/x-icon", ttf: "font/ttf", woff: "font/woff", woff2: "font/woff2",
};

/** Custom error class that carries rate-limit metadata. */
export class RateLimitError extends Error {
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number) {
    super("RATE_LIMITED");
    this.name = "RateLimitError";
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Thrown when a platform switch has paused this surface: the API answers
 * every gated request with HTTP 503 and `{ code: "surface_disabled" }`
 * instead of the usual generic 5xx. Retrying on the normal backoff ladder
 * cannot fix this, so it is rethrown immediately (see fetch()'s catch) rather
 * than burning the 1s/3s/8s retry attempts on a condition that only clears
 * when the switch is flipped back on.
 */
export class MaintenanceError extends Error {
  readonly surface: string;

  constructor(surface: string, message: string | null) {
    super(message ?? "Paused for maintenance");
    this.name = "MaintenanceError";
    this.surface = surface;
  }
}

/** A MaintenanceError for the body of a 503 that says "surface_disabled", else null. */
function maintenanceFrom(body: any): MaintenanceError | null {
  if (body?.code !== "surface_disabled") return null;
  return new MaintenanceError(String(body.surface ?? "desktop"), typeof body.message === "string" ? body.message : null);
}

/**
 * A 4xx the server answered ON PURPOSE to a delete, move or rename. It carries
 * the status because the engine has to tell a 403 apart from everything else:
 * a refused permission is permanent (retrying it every cycle would just be
 * refused again), whereas the same `Error("Delete failed")` text used to be
 * indistinguishable from a transient failure. Every call that raised a plain
 * Error before raises this instead, so `err.message` readers are unaffected.
 */
/**
 * A multipart upload a try of a file opened and did not finish (audit S5). The
 * engine keeps it beside the file, and the next try of the SAME bytes (size
 * and mtime equal) asks the server which parts it holds and sends the rest.
 */
export interface MultipartSessionNote { sessionId: string; size: number; mtimeMs: number }

export class RemoteRefusedError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "RemoteRefusedError";
    this.status = status;
  }
}

/**
 * An upload the server ALREADY COMMITTED, but whose bytes cannot be trusted
 * as the file: the file changed while it streamed (the body may mix two
 * versions), or the server measured a different digest than the one taken
 * off the stream. The commit is not undoable from here, so the error carries
 * what the server now holds; the caller re-uploads at once against THAT
 * version, instead of leaving a torn copy in the cloud with a base record
 * whose version guard no longer matches (which would turn the retry into a
 * false conflict).
 */
export class UploadNotCleanError extends Error {
  readonly committed: { fileId: string; version?: number; updatedAt?: number };

  constructor(message: string, committed: { fileId: string; version?: number; updatedAt?: number }) {
    super(message);
    this.name = "UploadNotCleanError";
    this.committed = committed;
  }
}

/**
 * The version and timestamp an upload response reports. Both upload doors
 * answer `version` and `created_at` (the write's own clock); older servers
 * sent `current_version` / `updated_at`. Reading only the old names left
 * both undefined, so the engine guessed them, and a guessed updated_at reads
 * as a server-side change on the next two-way cycle.
 */
/** The server's clock from a response's Date header, whole seconds; undefined when absent or unreadable. */
export function serverTimeOf(headers: Record<string, string | string[] | undefined>): number | undefined {
  const raw = headers.date ?? headers.Date;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : undefined;
}

function serverFileVersion(file: any): { version?: number; updatedAt?: number } {
  const version = Number(file?.version ?? file?.current_version);
  const updatedAt = Number(file?.updated_at ?? file?.created_at);
  return {
    ...(Number.isFinite(version) && version > 0 ? { version } : {}),
    ...(Number.isFinite(updatedAt) && updatedAt > 0 ? { updatedAt } : {}),
  };
}

interface Digests { md5: string; sha256: string }

/** What the PUT of a whole file came back with (streamUpload). */
interface UploadAnswer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: any;
  digests: Digests | null;
}

/** Rate limit budget tracked from server response headers. */
export interface RateBudget {
  remaining: number;
  resetAt: number; // epoch seconds
  limit: number;
}

/** The snapshot endpoint's aggregate over a pair's visible files (summary=1). */
export interface SnapshotSummary {
  fileCount: number;
  sumUpdatedAt: number;
  sumVersion: number;
}

/**
 * HTTP client for dosya.dev API, using Electron session cookies.
 * Includes retry with jittered backoff for transient failures.
 * Uses streaming for file uploads/downloads to prevent OOM on large files.
 * Tracks rate limit budget from response headers.
 */
export class RemoteClient {
  /** Current rate limit budget, updated from every API response. */
  rateBudget: RateBudget = { remaining: Infinity, resetAt: 0, limit: 300 };

  /** Cached session cookie to avoid IPC round-trip to Chromium on every request. */
  private cachedCookie: string | null = null;
  private cookieCachedAt = 0;
  private static readonly COOKIE_CACHE_TTL = 60_000; // 60s

  /**
   * Resolved system/corporate proxy per origin (DSK-012). An instance field,
   * not a module-level singleton, so it dies with this client; cleared via
   * clearProxyCache() on reconnect-after-outage and wake-from-sleep (see its
   * doc comment - that is narrower than "every network change"). TTL
   * matches COOKIE_CACHE_TTL.
   */
  private proxyCache: ProxyCache = createProxyCache(RemoteClient.COOKIE_CACHE_TTL);

  /** Latest D1 bookmark. In-memory only - request state, not a credential. */
  private d1Bookmark: string | null = null;

  /** Aggregate up/down bandwidth caps (bytes/sec). 0 = unlimited. */
  private uploadBucket = new TokenBucket(0);
  private downloadBucket = new TokenBucket(0);

  /** One permit per part of a large file on the line, over all files. */
  private partSlots = new Semaphore(PARTS_PER_FILE);
  /** How many permits there are, read before every part. The engine sets it
   *  from the user's setting and the resource budget. */
  partLimit: () => number = () => PARTS_PER_FILE;

  private apiBase: string;
  /** Host services (auth cookie, proxy, dev flag) - see env-provider.ts. */
  private env: EnvProvider;

  /**
   * Marks a finished download as from the internet (Windows Zone.Identifier,
   * macOS quarantine) while it is still the temp file, as manual downloads
   * already are (ipc.ts). Synced files had no mark, so an .exe or macro
   * document a teammate uploaded opened from the sync folder with no
   * SmartScreen / Protected View / Gatekeeper check (bounty ct_6QeM). Never
   * throws: a volume without streams or xattrs keeps the file unmarked.
   * Replaceable in tests.
   */
  markDownloaded: (tmpPath: string) => Promise<unknown> = (tmpPath) => markFromInternet(tmpPath, this.apiBase);

  constructor(apiBase: string, env: EnvProvider) {
    this.apiBase = apiBase;
    this.env = env;
    isDev = env.isDev;
  }

  /** Set aggregate bandwidth caps in bytes/sec (0 = unlimited). */
  setBandwidthLimits(uploadBytesPerSec: number, downloadBytesPerSec: number): void {
    this.uploadBucket.setRate(uploadBytesPerSec || 0);
    this.downloadBucket.setRate(downloadBytesPerSec || 0);
  }

  /** Wrap a readable through the given bucket, or return it unchanged when unlimited. */
  private throttle(src: Readable, bucket: TokenBucket): Readable {
    if (bucket.unlimited) return src;
    const t = new ThrottleStream(bucket);
    src.on("error", (err) => t.destroy(err));
    // If the source is destroyed prematurely (aborted upload, socket reset)
    // without a normal "end", pipe() won't tear down the throttle - do it here
    // so it doesn't linger. On a clean end (readableEnded) leave it alone so
    // buffered bytes still flush to the destination.
    src.on("close", () => { if (!src.readableEnded && !t.destroyed) t.destroy(); });
    return src.pipe(t);
  }

  /** Invalidate the cached cookie (call on login/logout). */
  clearCookieCache(): void {
    this.cachedCookie = null;
    this.cookieCachedAt = 0;
  }

  /**
   * Invalidate every cached proxy decision (DSK-012). Called from
   * SyncEngine.notifyNetworkOnline, whose only two triggers are
   * powerMonitor's "resume" and the renderer's "online" event - reconnect
   * after an outage and wake-from-sleep. A network change that never drops
   * connectivity (e.g. moving between an on-prem network and a VPN) does
   * not reach this and rides out the cache's own TTL instead; that is
   * accepted, not a bug - see notifyNetworkOnline's comment.
   */
  clearProxyCache(): void {
    this.proxyCache.clear();
  }

  /**
   * Update rate budget from response headers.
   * Called after every successful or failed response.
   */
  private updateBudget(headers: Record<string, string | string[] | undefined>): void {
    const remaining = headers["x-ratelimit-remaining"];
    const reset = headers["x-ratelimit-reset"];
    const limit = headers["x-ratelimit-limit"];
    if (remaining != null) this.rateBudget.remaining = parseInt(String(remaining), 10);
    if (reset != null) this.rateBudget.resetAt = parseInt(String(reset), 10);
    if (limit != null) this.rateBudget.limit = parseInt(String(limit), 10);
  }

  /**
   * If budget is nearly exhausted, wait until the reset window.
   * This proactively prevents 429 responses.
   */
  private async waitForBudget(): Promise<void> {
    if (this.rateBudget.remaining <= 5 && this.rateBudget.remaining < Infinity) {
      const waitMs = Math.max(0, this.rateBudget.resetAt * 1000 - Date.now());
      if (waitMs > 0 && waitMs < 120_000) {
        debugLog(`[sync] Rate budget low (${this.rateBudget.remaining}), waiting ${Math.round(waitMs / 1000)}s`);
        await sleep(waitMs + 500); // +500ms buffer
      }
    }
  }

  /**
   * Parse the Retry-After header value into milliseconds.
   */
  private parseRetryAfter(headers: Record<string, string | string[] | undefined>): number {
    const value = headers["retry-after"];
    if (value == null) return 60_000;
    const raw = String(value).trim();
    // Delta-seconds form (a plain integer), e.g. "Retry-After: 120".
    if (/^\d+$/.test(raw)) {
      const seconds = parseInt(raw, 10);
      if (seconds > 0) return seconds * 1000;
      return 60_000;
    }
    // HTTP-date form (RFC 7231), e.g. "Retry-After: Wed, 21 Oct 2025 07:28:00 GMT".
    const whenMs = Date.parse(raw);
    if (!isNaN(whenMs)) {
      const delta = whenMs - Date.now();
      if (delta > 0) return delta;
      return 0; // date already passed - retry immediately
    }
    return 60_000;
  }

  /**
   * Create a RateLimitError from response headers.
   */
  private createRateLimitError(headers: Record<string, string | string[] | undefined>): RateLimitError {
    const retryAfterMs = this.parseRetryAfter(headers);
    this.rateBudget.remaining = 0;
    debugLog(`[sync] Rate limited. Retry-After: ${retryAfterMs}ms`);
    return new RateLimitError(retryAfterMs);
  }

  /**
   * Check if a dosya_session cookie exists (without making an API call).
   * Used by the sync engine to decide whether to start.
   */
  async hasSession(): Promise<boolean> {
    const cookie = await this.getSessionCookie();
    return cookie !== null;
  }

  private async getSessionCookie(): Promise<string | null> {
    // Returns a ready `name=value` Cookie pair - the API validates the exact
    // name it issued (`__Host-dosya_session` in prod, `dosya_session` in dev),
    // so the name must travel with the value. Cached to avoid an IPC round-trip
    // per request; for a 10K-file sync this saves ~30K–40K async IPC calls.
    if (this.cachedCookie && Date.now() - this.cookieCachedAt < RemoteClient.COOKIE_CACHE_TTL) {
      return this.cachedCookie;
    }

    // Only the API host's own cookie (isApiSessionCookie): the store also
    // returns parent-domain cookies, and any sibling host can set one of
    // those, so falling back to it let a planted session ride the sync
    // client (Strix F17, session fixation). Prefers the untossable __Host-
    // cookie when the store holds both.
    const header = sessionCookieHeader(await this.env.getSessionCookies(), this.apiBase);

    if (header) {
      this.cachedCookie = header;
      this.cookieCachedAt = Date.now();
    } else {
      this.cachedCookie = null;
      this.cookieCachedAt = 0;
    }

    return header;
  }

  // ── Core fetch for JSON API calls ─────────────────────────────────

  private async fetchOnce(
    path: string,
    opts: { method?: string; body?: Buffer | string; headers?: Record<string, string>; timeout?: number } = {},
  ): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; json: () => Promise<any>; buffer: () => Promise<Buffer> }> {
    const sessionCookie = await this.getSessionCookie();
    if (!sessionCookie) {
      this.clearCookieCache();
      throw new Error("SESSION_EXPIRED");
    }

    const fullUrl = `${this.apiBase}${path}`;
    const parsed = new URL(fullUrl);
    const isHttps = parsed.protocol === "https:";
    const lib = isHttps ? https : http;

    // Resolve system proxy (supports corporate proxies, PAC files, etc.) and
    // build the actual agent for the request - on proxy-mandatory networks a
    // direct agent silently fails, so the resolved proxy MUST be applied.
    const agent = await resolveAgent(fullUrl, this.env, this.proxyCache);

    let bodyBuf: Buffer | undefined;
    if (opts.body != null) {
      bodyBuf = Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, "utf-8");
    }

    // This installation's identity, minted on first use and persisted beside
    // the sync config. It is what lets the server notice that this machine has
    // STOPPED syncing - a stopped app emits nothing, so the only trace is a
    // last-seen timestamp going stale. ensureDeviceId never throws and never
    // returns empty, so a device store that cannot be read or written costs the
    // watchdog, not the sync.
    const deviceId = await ensureDeviceId(syncDir());

    const headers: Record<string, string> = {
      Cookie: sessionCookie,
      "X-Dosya-Sync": "1",
      "X-Dosya-Client": "desktop",
      [DEVICE_ID_HEADER]: deviceId,
      ...opts.headers,
    };
    if (this.d1Bookmark) headers["X-D1-Bookmark"] = this.d1Bookmark;
    if (bodyBuf) {
      headers["Content-Length"] = String(bodyBuf.length);
    }

    debugLog("[sync] HTTP request:", opts.method ?? "GET", fullUrl, "body-len:", bodyBuf?.length ?? 0);

    return new Promise((resolve, reject) => {
      const timeout = opts.timeout ?? 30_000;
      const req = lib.request(
        fullUrl,
        { method: opts.method ?? "GET", headers, timeout, agent },
        (res) => {
          debugLog("[sync] HTTP response:", res.statusCode, fullUrl);

          // Follow redirects (301, 302, 303, 307, 308)
          const redirectCodes = [301, 302, 303, 307, 308];
          if (redirectCodes.includes(res.statusCode ?? 0) && res.headers.location) {
            res.resume(); // drain original response
            const redirectUrl = res.headers.location;
            const rParsed = new URL(redirectUrl);
            const rLib = rParsed.protocol === "https:" ? https : http;
            // Preserve method for 307/308; use GET for 301/302/303
            const redirectMethod = [307, 308].includes(res.statusCode!) ? (opts.method ?? "GET") : "GET";
            // FIX: Include cookie for same-host redirects (previously dropped)
            const isSameHost = rParsed.hostname === parsed.hostname;
            const rHeaders: Record<string, string> = {};
            if (isSameHost) rHeaders.Cookie = sessionCookie;

            // Redirect target may be a different host (e.g. R2) - resolve its
            // proxy independently rather than reusing the origin's agent.
            resolveAgent(redirectUrl, this.env, this.proxyCache).then((rAgent) => {
              const rReq = rLib.request(redirectUrl, { method: redirectMethod, headers: rHeaders, timeout, agent: rAgent }, (rRes) => {
                const chunks: Buffer[] = [];
                rRes.on("data", (chunk: Buffer) => chunks.push(chunk));
                rRes.on("end", () => {
                  const body = Buffer.concat(chunks);
                  const resHeaders = rRes.headers as Record<string, string | string[] | undefined>;
                  resolve({
                    status: rRes.statusCode ?? 200,
                    headers: resHeaders,
                    json: () => {
                      try { return Promise.resolve(JSON.parse(body.toString("utf-8"))); }
                      catch { return Promise.resolve({ error: "Invalid JSON response" }); }
                    },
                    buffer: () => Promise.resolve(body),
                  });
                });
                rRes.on("error", reject);
              });
              rReq.on("error", reject);
              rReq.on("timeout", () => { rReq.destroy(); reject(new Error("Redirect timed out")); });
              // Send body for 307/308 redirects (preserves method + body)
              if ([307, 308].includes(res.statusCode!) && bodyBuf) {
                rReq.write(bodyBuf);
              }
              rReq.end();
            }).catch(reject);
            return;
          }

          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const body = Buffer.concat(chunks);
            const resHeaders = res.headers as Record<string, string | string[] | undefined>;
            resolve({
              status: res.statusCode ?? 500,
              headers: resHeaders,
              json: () => {
                try { return Promise.resolve(JSON.parse(body.toString("utf-8"))); }
                catch { return Promise.resolve({ error: "Invalid JSON response" }); }
              },
              buffer: () => Promise.resolve(body),
            });
          });
          res.on("error", reject);
        },
      );

      req.on("timeout", () => {
        req.destroy();
        reject(new Error("Request timed out"));
      });
      req.on("error", reject);

      if (bodyBuf) {
        req.write(bodyBuf);
      }
      req.end();
    });
  }

  // ── Fetch with retry + jitter ─────────────────────────────────────

  private async fetch(
    path: string,
    opts: { method?: string; body?: Buffer | string; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; json: () => Promise<any>; buffer: () => Promise<Buffer> }> {
    // Proactively wait if budget is nearly exhausted
    await this.waitForBudget();

    let lastErr: Error | null = null;

    for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
      try {
        const res = await this.fetchOnce(path, opts);

        // Update rate budget from every response
        this.updateBudget(res.headers);

        // Capture the D1 bookmark so the next request reads at least as fresh
        // as this one - beside updateBudget so error paths capture it too.
        const bookmark = res.headers["x-d1-bookmark"];
        if (typeof bookmark === "string") this.d1Bookmark = bookmark;

        // Handle 429 - throw RateLimitError with Retry-After info
        if (res.status === 429) {
          throw this.createRateLimitError(res.headers);
        }

        // A platform switch, not a generic outage - never worth retrying.
        if (res.status === 503) {
          const paused = maintenanceFrom(await res.json().catch(() => null));
          if (paused) throw paused;
        }

        // Don't retry on client errors (4xx) - they won't change
        if (res.status >= 400 && res.status < 500) return res;

        // Retry on server errors (5xx)
        if (res.status >= 500 && attempt < RETRY_DELAYS.length) {
          const delay = RETRY_DELAYS[attempt] * (0.5 + Math.random());
          debugLog("[sync] Server error", res.status, "retrying in", Math.round(delay), "ms");
          await sleep(delay);
          continue;
        }

        return res;
      } catch (err: any) {
        lastErr = err;
        if (err instanceof UnsafeSyncPathError) throw err;
        // Don't retry auth/rate-limit/maintenance errors
        if (err instanceof RateLimitError || err instanceof MaintenanceError) throw err;
        if (NON_RETRYABLE.has(err.message)) throw err;

        if (attempt < RETRY_DELAYS.length) {
          const delay = RETRY_DELAYS[attempt] * (0.5 + Math.random());
          debugLog("[sync] Request failed, retrying in", Math.round(delay), "ms:", err.message);
          await sleep(delay);
        }
      }
    }

    throw lastErr ?? new Error("Request failed after retries");
  }

  // ── Streaming download ────────────────────────────────────────────
  //
  // Downloads to a temp file, verifies size, then atomically renames.
  // Streams to disk to prevent OOM on large files.

  async downloadFile(
    fileId: string,
    localPath: string,
    expectedSize: number = -1,
    onProgress?: (bytesTransferred: number) => void,
    assertPathSafe?: () => Promise<void>,
    /** Awaited right before the finished temp file replaces `localPath`.
     *  Throw to abort: the temp file is removed and nothing is replaced. */
    beforeReplace?: () => Promise<void>,
    landing: DownloadLanding = "replace",
  ): Promise<number> {
    localPath = longPath(localPath);
    const tmpPath = await downloadTempPath(localPath);
    const metaPath = `${tmpPath}.meta`;
    const apiHostname = new URL(this.apiBase).hostname;
    let lastErr: Error | null = null;

    for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
      try {
        const sessionCookie = await this.getSessionCookie();
        if (!sessionCookie) throw new Error("SESSION_EXPIRED");

        const total = await this.downloadToFile(
          `${this.apiBase}/api/files/${fileId}/download`,
          localPath, tmpPath, metaPath, expectedSize,
          { cookie: sessionCookie, cookieHost: apiHostname },
          onProgress,
          assertPathSafe,
          beforeReplace,
          landing,
        );
        return total;
      } catch (err: any) {
        lastErr = err;
        // DON'T delete tmp file on retryable errors - we'll resume from it
        if (err instanceof RateLimitError) throw err;
        if (err?.name === "LocalChangedDuringDownloadError") {
          await fsUnlink(tmpPath).catch(() => {});
          await fsUnlink(metaPath).catch(() => {});
          throw err;
        }
        if (NON_RETRYABLE.has(err.message)) {
          await assertPathSafe?.();
          await fsUnlink(tmpPath).catch(() => {});
          await assertPathSafe?.();
          await fsUnlink(metaPath).catch(() => {});
          throw err;
        }
        if (attempt < RETRY_DELAYS.length) {
          const delay = RETRY_DELAYS[attempt] * (0.5 + Math.random());
          debugLog("[sync] Download retry in", Math.round(delay), "ms:", err.message);
          await sleep(delay);
        } else {
          // Final attempt failed - keep tmp file for next sync cycle resume
        }
      }
    }

    throw lastErr ?? new Error("Download failed after retries");
  }

  /** Read the resume validator (ETag / Last-Modified) saved next to a partial download. */
  private async readDownloadValidator(metaPath: string): Promise<{ etag?: string; lastModified?: string } | null> {
    try {
      const raw = await readFile(metaPath, "utf-8");
      const j = JSON.parse(raw);
      if (j && (j.etag || j.lastModified)) return j;
    } catch {}
    return null;
  }

  private async assertDownloadSidecars(
    localPath: string,
    tmpPath: string,
    metaPath: string,
    assertPathSafe?: () => Promise<void>,
  ): Promise<void> {
    await assertPathSafe?.();
    for (const sidecar of [tmpPath, metaPath]) {
      try {
        const entry = await lstat(sidecar);
        if (!entry.isFile() || entry.isSymbolicLink()) {
          throw new UnsafeSyncPathError(localPath, "download sidecar is not a regular file");
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }

  private async openDownloadSidecar(localPath: string, sidecar: string, flags: number) {
    const noFollow = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;
    let handle;
    try {
      handle = await open(sidecar, flags | noFollow, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ELOOP") {
        throw new UnsafeSyncPathError(localPath, "download sidecar became a symbolic link");
      }
      throw error;
    }
    if (!(await handle.stat()).isFile()) {
      await handle.close();
      throw new UnsafeSyncPathError(localPath, "download sidecar is not a regular file");
    }
    return handle;
  }

  /**
   * Stream a URL to a temp file with SAFE HTTP Range resume, verify the size,
   * then atomically rename into place.
   *
   * Safe-resume contract: we only resume a partial download when we have a
   * stored validator (ETag or Last-Modified) from the first attempt, and we
   * send it as `If-Range`. Per RFC 7233 the server returns 206 (append) only
   * if the resource is byte-for-byte unchanged; if it changed it returns 200
   * and we overwrite from scratch. This eliminates the old bug where a resumed
   * download could splice a stale prefix onto new bytes and still pass the
   * size check. If no validator is available, we start fresh rather than risk it.
   *
   * Memory: bytes flow response → disk via pipe (~64KB buffer); the file is
   * never held in memory regardless of size.
   */
  /**
   * Puts a finished download at a path that must still be empty. link() is
   * the one call that fails (EEXIST) instead of replacing a file that appeared
   * in the meantime; a rename would silently win. Returns false on EEXIST. A
   * file system without hard links (FAT, exFAT, some network shares) answers
   * EPERM, ENOTSUP or EXDEV: those fall back to the rename and keep the
   * guard-to-rename window they always had.
   */
  private async linkNewFile(tmpPath: string, localPath: string): Promise<boolean> {
    try {
      await fsLink(tmpPath, localPath);
    } catch (err: any) {
      const code = err?.code;
      if (code === "EEXIST") return false;
      if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EOPNOTSUPP" && code !== "EXDEV" && code !== "EMLINK" && code !== "ENOSYS") throw err;
      await fsRename(tmpPath, localPath);
      return true;
    }
    await fsUnlink(tmpPath).catch(() => {});
    return true;
  }

  private downloadToFile(
    startUrl: string,
    localPath: string,
    tmpPath: string,
    metaPath: string,
    expectedSize: number,
    ctx: { cookie?: string; cookieHost?: string },
    onProgress?: (bytes: number) => void,
    assertPathSafe?: () => Promise<void>,
    beforeReplace?: () => Promise<void>,
    landing: DownloadLanding = "replace",
  ): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const begin = async () => {
        const assertSafe = () => this.assertDownloadSidecars(localPath, tmpPath, metaPath, assertPathSafe);
        const unlinkSidecar = async (sidecar: string) => {
          await assertPathSafe?.();
          await fsUnlink(sidecar).catch(() => {});
        };
        await assertSafe();
        // Decide whether we can safely resume.
        let resumeFrom = 0;
        let validator: { etag?: string; lastModified?: string } | null = null;
        try {
          const tmpStat = await stat(tmpPath);
          if (tmpStat.isFile() && tmpStat.size > 0 && expectedSize > 0 && tmpStat.size < expectedSize) {
            await assertSafe();
            validator = await this.readDownloadValidator(metaPath);
            if (validator) {
              resumeFrom = tmpStat.size;
            } else {
              // No validator - cannot prove the partial matches the current
              // remote content. Discard and start fresh.
              await unlinkSidecar(tmpPath);
            }
          } else if (tmpStat.size >= expectedSize && expectedSize > 0) {
            // A "complete" tmp we can't verify by content - re-download to be safe.
            await unlinkSidecar(tmpPath);
            await unlinkSidecar(metaPath);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }

        const makeRequest = (url: string, redirectCount: number): void => {
          if (redirectCount > 5) { reject(new Error("Too many redirects")); return; }

          const urlParsed = new URL(url);
          const reqLib = urlParsed.protocol === "https:" ? https : http;
          const headers: Record<string, string> = {};
          if (ctx.cookie && ctx.cookieHost && urlParsed.hostname === ctx.cookieHost) {
            headers.Cookie = ctx.cookie;
          }
          if (resumeFrom > 0 && validator) {
            headers.Range = `bytes=${resumeFrom}-`;
            headers["If-Range"] = validator.etag || validator.lastModified || "";
          }

          // Resolve a proxy agent per-URL (redirects can cross hosts); falls
          // back to the shared DIRECT agent when no proxy is configured.
          resolveAgent(url, this.env, this.proxyCache).then((agent) => {
          const req = reqLib.get(url, { headers, timeout: 300_000, agent }, (res) => {
            const status = res.statusCode ?? 500;
            if (status === 401) { res.resume(); reject(new Error("SESSION_EXPIRED")); return; }
            if (status === 429) {
              const retryAfterMs = this.parseRetryAfter(res.headers as Record<string, string | string[] | undefined>);
              this.rateBudget.remaining = 0;
              res.resume();
              reject(new RateLimitError(retryAfterMs));
              return;
            }
            this.updateBudget(res.headers as Record<string, string | string[] | undefined>);

            if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
              res.resume();
              makeRequest(new URL(res.headers.location, url).toString(), redirectCount + 1);
              return;
            }

            // 416 - the partial is unusable (past end / range rejected). Reset and restart.
            if (status === 416) {
              res.resume();
              unlinkSidecar(tmpPath).then(() => unlinkSidecar(metaPath)).then(() => {
                reject(new Error("Range not satisfiable - restarting download"));
              }).catch(reject);
              return;
            }
            if (status >= 400) { res.resume(); reject(new Error(`Download failed: HTTP ${status}`)); return; }

            // 206 = server claims it honored our range. Anything else (200) =
            // full body → overwrite from scratch (no stale prefix).
            let isResume = status === 206;
            let base = 0;
            if (isResume) {
              // Trust-but-verify: a 206 that doesn't actually start at resumeFrom
              // (or reports a different total) would splice mismatched bytes onto
              // our partial. Parse Content-Range and, on any disagreement, discard
              // the partial and restart from 0 rather than appending blindly.
              const contentRange = typeof res.headers["content-range"] === "string" ? res.headers["content-range"] : "";
              const m = contentRange.match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/i);
              const rangeStart = m ? parseInt(m[1], 10) : NaN;
              const rangeTotal = m && m[3] !== "*" ? parseInt(m[3], 10) : NaN;
              const startOk = rangeStart === resumeFrom;
              const totalOk = expectedSize < 0 || Number.isNaN(rangeTotal) || rangeTotal === expectedSize;
              if (!m || !startOk || !totalOk) {
                res.resume();
                unlinkSidecar(tmpPath).then(() => unlinkSidecar(metaPath)).then(() => {
                  reject(new Error(`Resume range mismatch (Content-Range: "${contentRange}", expected start ${resumeFrom}) - restarting download`));
                }).catch(reject);
                return;
              }
              base = resumeFrom;
            }

            // Content-Length of THIS response body (range length for 206, full
            // body for 200) - used to detect a truncated transfer even when the
            // caller didn't know expectedSize.
            const clHeader = res.headers["content-length"];
            const contentLength = typeof clHeader === "string" ? parseInt(clHeader, 10) : NaN;

            void (async () => {
              // The line can drop while the files below are opened. Without a
              // listener Node says nothing about it, and the download would
              // wait for ever for the rest; `res.errored` is looked at below.
              res.on("error", () => {});
              await assertSafe();
              // Persist the resume validator before streaming any bytes.
              const etag = typeof res.headers.etag === "string" ? res.headers.etag : undefined;
              const lm = typeof res.headers["last-modified"] === "string" ? res.headers["last-modified"] : undefined;
              if (etag || lm) {
                const metaHandle = await this.openDownloadSidecar(
                  localPath, metaPath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC,
                );
                try {
                  await metaHandle.writeFile(JSON.stringify({ etag, lastModified: lm }));
                } finally {
                  await metaHandle.close();
                }
              }

              await assertSafe();
              // End-to-end content check (etag.ts). The hash covers the whole
              // object, so a resumed download first replays the prefix it
              // already has on disk through the hasher.
              const expectMd5 = md5FromEtag(res.headers.etag);
              const hasher = expectMd5 ? createHash("md5") : null;
              if (hasher && isResume) {
                const prefix = createReadStream(tmpPath, { end: base - 1 });
                for await (const chunk of prefix) hasher.update(chunk as Buffer);
              }
              const flags = isResume
                ? constants.O_WRONLY | constants.O_APPEND
                : constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC;
              const tmpHandle = await this.openDownloadSidecar(localPath, tmpPath, flags);
              const ws = tmpHandle.createWriteStream({ autoClose: false });
              let bytes = 0;
              res.on("data", (chunk: Buffer) => { bytes += chunk.length; hasher?.update(chunk); onProgress?.(base + bytes); });
              // Throttle applies backpressure that slows the socket read → real
              // download rate limit (no-op when the bucket is unlimited).
              this.throttle(res, this.downloadBucket).pipe(ws);
              let streamFinished = false;
              let failed = false;
              ws.on("finish", () => {
                // Durability: the rename below makes the file visible as
                // complete. Flush its bytes first, or a power cut can leave a
                // zero-length file whose index row says it is synced.
                void (async () => {
                  try {
                    await tmpHandle.sync();
                  } catch {
                    // Some network volumes refuse fsync; the file is still
                    // there, and this stays a best effort rather than a failure.
                  }
                  streamFinished = true;
                  // A FileHandle cannot close while its stream still holds a
                  // reference, and autoClose is off so the sync can run first.
                  // destroy() releases the stream, closes the handle and emits
                  // "close" once; the handler below awaits nothing more of it.
                  // A failing close emits "error" first, which sets `failed`.
                  ws.destroy();
                })();
              });
              ws.on("close", async () => {
                if (failed || !streamFinished) return;
                try {
                  const total = base + bytes;
                  if (!Number.isNaN(contentLength) && bytes !== contentLength) {
                    await unlinkSidecar(tmpPath);
                    await unlinkSidecar(metaPath);
                    reject(new Error(`Download truncated: Content-Length ${contentLength}, received ${bytes}`));
                    return;
                  }
                  if (expectedSize >= 0 && total !== expectedSize) {
                    await unlinkSidecar(tmpPath);
                    await unlinkSidecar(metaPath);
                    reject(new Error(`Download size mismatch: expected ${expectedSize}, got ${total}`));
                    return;
                  }
                  if (hasher && expectMd5) {
                    const got = hasher.digest("hex");
                    if (got !== expectMd5) {
                      await unlinkSidecar(tmpPath);
                      await unlinkSidecar(metaPath);
                      reject(new Error(`Download content mismatch: server ETag ${expectMd5}, received ${got}`));
                      return;
                    }
                  }
                  await assertSafe();
                  // Marked on the temp file, before the rename makes it
                  // visible: the watcher ignores *.dosya-sync-tmp, and the
                  // engine stats the file only after the rename (and after
                  // applyDownloadedMtime), so whatever the stream/xattr write
                  // does to the timestamps is part of the recorded baseline
                  // and not read as a local edit. Size and content are
                  // untouched (the mark lives outside the main data stream).
                  await this.markDownloaded(tmpPath);
                  // The plan was made from a scan; the file may have been
                  // saved since. The engine's hook refuses the replacement
                  // then, and the download is discarded rather than renamed
                  // over an edit nobody has a copy of.
                  if (beforeReplace) {
                    try {
                      await beforeReplace();
                    } catch (guardErr) {
                      await unlinkSidecar(tmpPath);
                      await unlinkSidecar(metaPath);
                      reject(guardErr as Error);
                      return;
                    }
                  }
                  // Again, with nothing awaited between this check and the
                  // rename (bounty report 2026-12-20): marking the file and
                  // the beforeReplace hook both yield, and a folder on the
                  // way swapped for a symbolic link in that gap sent the
                  // rename (and the downloaded bytes) outside the sync root.
                  // A refusal leaves the temp file where it is: unlinking it
                  // by path would go through the same link.
                  await assertSafe();
                  if (landing === "create") {
                    // A path that must still be empty: link() refuses atomically
                    // when a file appeared there since the guard looked (fuzz
                    // seed 1, 2026-12-28: a file the user created in that gap
                    // was renamed over and its bytes were nowhere). The guard
                    // above still catches the common case with the better
                    // message; this closes the gap between the two calls.
                    if (!(await this.linkNewFile(tmpPath, localPath))) {
                      await unlinkSidecar(tmpPath);
                      await unlinkSidecar(metaPath);
                      reject(new LocalChangedDuringDownloadError(basename(localPath)));
                      return;
                    }
                  } else {
                    await fsRename(tmpPath, localPath);
                  }
                  // The parent directory is fsynced by the sync engine once
                  // per directory per batch (dir-sync.ts), not here per file.
                  await unlinkSidecar(metaPath);
                  resolve(total);
                } catch (err) { reject(err as Error); }
              });
              ws.on("error", (err) => { failed = true; res.destroy(); tmpHandle.close().catch(() => {}); reject(err); });
              res.on("error", (err) => { ws.destroy(err); });
              if (res.errored) ws.destroy(res.errored);
            })().catch((err) => { res.destroy(); reject(err); });
          });

          req.on("timeout", () => { req.destroy(); reject(new Error("Download timed out")); });
          req.on("error", reject);
          }).catch(reject);
        };

        makeRequest(startUrl, 0);
      };

      begin().catch(reject);
    });
  }

  // ── Streaming upload ──────────────────────────────────────────────
  //
  // Up to 8 MB: one request that carries the file (one-shot-upload.ts). Above:
  // init as a JSON call, then one PUT up to 50 MB and parts beyond. Every door
  // streams from disk to prevent OOM.

  /** Threshold above which we use resumable multipart instead of single PUT. */
  private static readonly MULTIPART_THRESHOLD = 50 * 1024 * 1024; // 50 MB

  async uploadFile(
    localPath: string,
    workspaceId: string,
    folderId: string | null,
    region: string,
    fileId?: string | null,
    onProgress?: (bytesTransferred: number) => void,
    opts: {
      /** Contract 1: the base record's remote version this update replaces.
       *  A 409 version_conflict surfaces as VersionConflictError. */
      expectedVersion?: number | null;
      /** The multipart session an earlier try of this upload opened. */
      resume?: MultipartSessionNote | null;
      /** Told once when a multipart session is opened, before a part goes. */
      onMultipartSession?: (note: MultipartSessionNote) => void;
    } = {},
  ): Promise<{
    fileId: string; name: string; version?: number; updatedAt?: number;
    /** MD5 of the bytes streamed, when the single-PUT door was used, the
     *  server's digest agreed and the file did not change meanwhile. */
    md5?: string;
    /** The stat the upload read the file under. */
    sourceStat?: { size: number; mtimeMs: number };
  }> {
    const fileName = basename(localPath);
    localPath = longPath(localPath);
    const fileStat = await sourceStat(localPath);
    const ext = extname(fileName).slice(1).toLowerCase();
    const mimeType = MIME_MAP[ext] || "application/octet-stream";
    // Contract 2: the file's own mtime rides on the byte-carrying request.
    const mtimeHeaders = sourceMtimeHeaders(fileStat.mtimeMs);
    const target: UploadInitInput = {
      workspaceId, fileName, fileSize: fileStat.size, mimeType, folderId, region,
      fileId, expectedVersion: opts.expectedVersion,
    };
    // A repeat counts its bytes from the start again: what is shown waits for
    // it. It is still told every time: moving bytes keep the stall watchdog quiet.
    let shown = 0;
    const report = (bytes: number): void => {
      shown = Math.max(shown, bytes);
      onProgress?.(shown);
    };

    if (fileStat.size <= ONE_SHOT_MAX_BYTES) {
      const sent = await this.sendInOneRequest(localPath, fileStat.size, target, mtimeHeaders, report);
      if (sent) return { name: fileName, ...(await this.checkCommitted(localPath, fileStat, sent.file.id, sent.file, sent.digests)) };
    }

    // A part that landed in an earlier try of this upload is not sent again
    // (audit S5): the engine keeps the session that try opened, the server's
    // status route says which parts it holds, and only the others go. Only
    // for the same bytes, and only while the server still has the session.
    // Anything doubtful opens a fresh one: a resume may cost time, never data.
    const resumed = await this.partsAlreadyStored(opts.resume, fileStat);
    let sessionId: string;
    let resumable: { part_size: number; total_parts: number; parallel_parts?: boolean } | undefined;
    if (resumed) {
      sessionId = resumed.sessionId;
      resumable = resumed.resumable;
    } else {
      const initBody = buildUploadInitBody(target);

      const initRes = await this.fetch("/api/upload/init", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(initBody),
      });

      if (initRes.status === 401) throw new Error("SESSION_EXPIRED");
      const initData = await initRes.json();
      // Someone else wrote a newer version since we last synced this file. Not
      // an error to retry - the planner has to decide (conflict / keep-both).
      const conflict = versionConflictFrom(initRes.status, initData);
      if (conflict) throw conflict;
      // The file this update names is gone: the engine sends it as a new one.
      const gone = versionTargetGoneFrom(initRes.status, initData, target.fileId);
      if (gone) throw gone;
      if (!initData.ok) throw new Error(initData.error || "Upload init failed");

      sessionId = initData.session_id;
      resumable = initData.resumable;
      // Written before the first part goes, so a try that dies mid-way (the
      // app killed, the laptop closed) leaves the note behind.
      if (fileStat.size > RemoteClient.MULTIPART_THRESHOLD && resumable) {
        opts.onMultipartSession?.({ sessionId, size: fileStat.size, mtimeMs: fileStat.mtimeMs });
      }
    }
    const stored = resumed?.stored ?? new Set<number>();

    if (fileStat.size > RemoteClient.MULTIPART_THRESHOLD && resumable) {
      // ── Resumable multipart: per-part retry, survives network drops ──
      const partSize = resumable.part_size as number;
      const totalParts = resumable.total_parts as number;

      // Fail here with a real number rather than somewhere around part 10,001
      // with an opaque R2 error.
      if (totalParts > MAX_MULTIPART_PARTS) {
        const ceilingGb = Math.floor((MAX_MULTIPART_PARTS * partSize) / 1024 / 1024 / 1024);
        throw new Error(
          `File too large (${Math.round(fileStat.size / 1024 / 1024 / 1024)} GB). ` +
          `The maximum supported size is ${ceilingGb} GB.`,
        );
      }

      // The most each part has sent. A part that is sent again counts once,
      // and the sum never runs backwards.
      const sentOf = new Map<number, number>();
      let transferred = 0;
      const partProgress = (partNum: number, bytes: number): void => {
        const before = sentOf.get(partNum) ?? 0;
        if (bytes > before) {
          sentOf.set(partNum, bytes);
          transferred += bytes - before;
        }
        report(transferred);
      };

      // Upload each part by streaming from disk - no buffering the entire
      // part in memory. For a 1.5GB file with 10MB parts, the old approach
      // buffered each part as a Buffer (~10MB), passed it through fetch()
      // which copied it again (~20MB), and GC didn't always free the previous
      // part before the next one allocated. Result: 1.9GB RAM for a 1.5GB file.
      //
      // Each part has its own retries. Once one has failed for good, no other
      // is started or sent again: `lost` is what the upload then ends with.
      let lost: Error | null = null;
      // After a failed try, what starts next goes one part at a time, until the
      // line has proved steady (STEADY_AFTER_PARTS). The parts that are running
      // keep their old lanes, so nothing waits for them.
      let lanes = new Semaphore(PARTS_PER_FILE);
      let inARow = STEADY_AFTER_PARTS; // parts that arrived since a try failed
      const sendPart = async (partNum: number): Promise<void> => {
        const start = (partNum - 1) * partSize;
        const length = Math.min(partSize, fileStat.size - start);
        for (let attempt = 0; ; attempt++) {
          const lane = lanes;
          await lane.acquire();
          try {
            if (lost) throw lost;
            // The pause is taken on the lane, also by the part that comes next.
            // So while the line is down, the parts use up their tries one after
            // the other and not all at once.
            if (attempt > 0 || inARow === 0) await sleep(RETRY_DELAYS[Math.max(attempt - 1, 0)] * (0.5 + Math.random()));
            await this.inPartSlot(async () => {
              if (lost) throw lost; // while this one waited for its turn
              const cookie = await this.getSessionCookie();
              if (!cookie) throw new Error("SESSION_EXPIRED");
              const partResult = await this.streamPartUpload(
                `/api/upload/${sessionId}/part/${partNum}`,
                localPath,
                start,
                length,
                cookie,
                (bytes) => partProgress(partNum, bytes),
              );
              if (!partResult.ok) throw new Error(partResult.error || `Part ${partNum} failed`);
            });
            partProgress(partNum, length);
            if (++inARow >= STEADY_AFTER_PARTS) lanes.updateMax(PARTS_PER_FILE);
            return;
          } catch (err: any) {
            if (err instanceof RateLimitError || NON_RETRYABLE.has(err.message) || attempt >= RETRY_DELAYS.length) lost ??= err as Error;
            if (lost) throw lost;
            inARow = 0;
            if (lanes.limit > 1) lanes = new Semaphore(1);
          } finally {
            lane.release();
          }
        }
      };

      // The parts an earlier try stored count as sent, and are not sent again.
      for (const n of stored) partProgress(n, Math.min(partSize, fileStat.size - (n - 1) * partSize));
      const waiting = Array.from({ length: totalParts }, (_, i) => i + 1).filter((n) => !stored.has(n));
      // A server that does not say `parallel_parts` opens the stored upload
      // with the first part that reaches it. Two at once would each open one,
      // so part 1 goes alone and the rest follow together.
      if (resumable.parallel_parts !== true && waiting[0] === 1) await sendPart(waiting.shift()!);
      // Under a bandwidth limit more streams only share the same bytes, and a
      // line that drops costs every part it carried: one part at a time then.
      await runPool(waiting, () => (this.uploadBucket.unlimited ? PARTS_PER_FILE : 1), sendPart);

      // Integrity guard: parts were streamed from disk against a size/mtime
      // captured before the upload began. If the file changed underneath us the
      // parts no longer form a coherent object - fail BEFORE committing so the
      // reconciler restarts cleanly with a fresh init rather than completing a
      // torn upload.
      await this.assertUnchanged(localPath, fileStat.size, fileStat.mtimeMs);

      // Complete the multipart upload (with retry - all parts are uploaded,
      // but the complete call itself can fail due to network issues)
      let completeErr: Error | null = null;
      for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
        try {
          const completeRes = await this.fetch(
            `/api/upload/${sessionId}/complete`,
            { method: "POST", headers: { "Content-Type": "application/json", ...mtimeHeaders }, body: "{}" },
          );
          if (completeRes.status === 401) throw new Error("SESSION_EXPIRED");
          const completeData = await completeRes.json();
          if (!completeData.ok) throw new Error(completeData.error || "Upload complete failed");
          return {
            fileId: completeData.file?.id ?? sessionId,
            name: fileName,
            ...serverFileVersion(completeData.file),
            sourceStat: { size: fileStat.size, mtimeMs: fileStat.mtimeMs },
          };
        } catch (err: any) {
          completeErr = err;
          if (err instanceof RateLimitError) throw err;
          if (NON_RETRYABLE.has(err.message)) throw err;
          if (attempt < RETRY_DELAYS.length) {
            await sleep(RETRY_DELAYS[attempt] * (0.5 + Math.random()));
          }
        }
      }
      throw completeErr ?? new Error("Upload complete failed after retries");
    }

    // ── Up to 50 MB: single PUT stream (no multipart overhead) ──
    // Per-attempt retry (matching the multipart part loop) with a FRESH read
    // stream each attempt (streamUpload opens its own), so a transient network
    // failure on the single PUT is retried instead of surfacing immediately.
    let putData: any = null;
    let putDigests: Digests | null = null;
    let putErr: Error | null = null;
    for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
      try {
        const sessionCookie = await this.getSessionCookie();
        if (!sessionCookie) throw new Error("SESSION_EXPIRED");

        const result = await this.streamUpload(
          `/api/upload/${sessionId}`,
          localPath,
          fileStat.size,
          sessionCookie,
          report,
          undefined,
          mtimeHeaders,
        );

        if (!result.body?.ok) throw new Error(result.body?.error || "Upload failed");
        putData = result.body;
        putDigests = result.digests;
        putErr = null;
        break;
      } catch (err: any) {
        putErr = err;
        if (err instanceof RateLimitError) throw err;
        if (NON_RETRYABLE.has(err.message)) throw err;
        if (attempt < RETRY_DELAYS.length) {
          await sleep(RETRY_DELAYS[attempt] * (0.5 + Math.random()));
        }
      }
    }
    if (putErr || !putData) throw putErr ?? new Error("Upload failed after retries");

    return {
      name: fileName,
      ...(await this.checkCommitted(localPath, fileStat, putData.file?.id ?? sessionId, putData.file, putDigests)),
    };
  }

  /**
   * The parts the server already holds for the session an earlier try of this
   * file opened, or null when the upload starts afresh: no note, the file is
   * not the same bytes, the server no longer has the session (it sweeps one
   * idle for a day), or it holds no part yet. The note is the engine's
   * (index-db.ts upload_sessions); the answer is the status route's
   * (apps/api/src/pages/api/upload/[sessionId]/status.ts).
   */
  private async partsAlreadyStored(
    note: MultipartSessionNote | null | undefined,
    fileStat: { size: number; mtimeMs: number },
  ): Promise<{ sessionId: string; resumable: { part_size: number; total_parts: number; parallel_parts: boolean }; stored: Set<number> } | null> {
    if (!note || note.size !== fileStat.size || note.mtimeMs !== fileStat.mtimeMs) return null;
    if (fileStat.size <= RemoteClient.MULTIPART_THRESHOLD) return null;
    const res = await this.fetch(`/api/upload/${encodeURIComponent(note.sessionId)}/status`);
    if (res.status === 401) throw new Error("SESSION_EXPIRED");
    if (res.status < 200 || res.status >= 300) return null;
    const data = await res.json().catch(() => null);
    if (!data?.ok || (data.status !== "pending" && data.status !== "uploading")) return null;
    const partSize = Number(data.part_size);
    const totalParts = Number(data.total_parts);
    if (data.size_bytes !== fileStat.size || !(partSize > 0) || !(totalParts > 0)) return null;
    if (Math.ceil(fileStat.size / partSize) !== totalParts) return null;
    const stored = new Set<number>();
    if (Array.isArray(data.uploaded_parts)) {
      for (const n of data.uploaded_parts) if (Number.isInteger(n) && n >= 1 && n <= totalParts) stored.add(n);
    }
    if (stored.size === 0) return null;
    // A part has landed, so the stored upload exists: the rest may go together.
    return { sessionId: note.sessionId, resumable: { part_size: partSize, total_parts: totalParts, parallel_parts: true }, stored };
  }

  /**
   * The checks after a PUT that WAS the commit. Nothing can be checked before
   * the bytes land, so this runs first thing after, and a failure is an
   * UploadNotCleanError carrying what the server now holds, so the caller
   * re-uploads against that version at once.
   */
  private async checkCommitted(
    localPath: string,
    sent: { size: number; mtimeMs: number },
    fileId: string,
    file: any,
    digests: Digests | null,
  ): Promise<{ fileId: string; version?: number; updatedAt?: number; md5?: string; sourceStat: { size: number; mtimeMs: number } }> {
    const committed = { fileId, ...serverFileVersion(file) };
    // Integrity: the server hashes what it stored (SHA-256, and R2's ETag is
    // the MD5 of a single-part object). Both are compared with the digests
    // taken off the stream as it was sent, when the server reports them. A
    // repeat is answered with what its first try stored, so this is also what
    // finds a file that changed between the two.
    const serverSha = typeof file?.content_hash === "string" ? file.content_hash.toLowerCase() : null;
    const serverMd5 = md5FromEtag(file?.etag);
    if (digests && ((serverSha && serverSha !== digests.sha256) || (serverMd5 && serverMd5 !== digests.md5))) {
      throw new UploadNotCleanError("The server stored different bytes than were sent - sending again", committed);
    }
    // Torn read: if the file changed while it streamed, the body under the
    // initial Content-Length may mix two versions.
    try {
      await this.assertUnchanged(localPath, sent.size, sent.mtimeMs);
      if (!digests) throw new Error("File changed during upload - restarting");
    } catch (err: any) {
      throw new UploadNotCleanError(err?.message ?? "File changed during upload", committed);
    }
    return { ...committed, md5: digests?.md5, sourceStat: { size: sent.size, mtimeMs: sent.mtimeMs } };
  }

  /**
   * A small file in one request (the rules are in one-shot-upload.ts). Null:
   * this server wants init first, and the caller goes that way. Every other
   * answer means here what it means from init.
   */
  private async sendInOneRequest(
    localPath: string,
    size: number,
    target: UploadInitInput,
    mtimeHeaders: Record<string, string>,
    onProgress: (bytes: number) => void,
  ): Promise<{ file: any; digests: Digests | null } | null> {
    // fetch() does both before every JSON call, but none comes before this one.
    await this.waitForBudget();
    await ensureDeviceId(syncDir());

    const path = buildOneShotPath(target);
    const sent = await sendOneShot<OneShotAnswer & { digests: Digests | null }>({
      send: async (key) => {
        const cookie = await this.getSessionCookie();
        if (!cookie) throw new Error("SESSION_EXPIRED");
        const { status, headers, body, digests } = await this.streamUpload(path, localPath, size, cookie, onProgress, undefined, {
          ...mtimeHeaders,
          [IDEMPOTENCY_HEADER]: key,
          ...(this.d1Bookmark ? { "X-D1-Bookmark": this.d1Bookmark } : {}),
        });
        const bookmark = headers["x-d1-bookmark"];
        if (typeof bookmark === "string") this.d1Bookmark = bookmark;
        if (status === 401) throw new Error("SESSION_EXPIRED");
        const paused = status === 503 ? maintenanceFrom(body) : null;
        if (paused) throw paused;
        const marker = headers[ONE_SHOT_MARKER_HEADER.toLowerCase()] as string | undefined;
        return { status, data: body, marker, retryAfter: headers["retry-after"], digests };
      },
      newKey: randomUUID,
      wait: (failures) => (failures <= RETRY_DELAYS.length ? RETRY_DELAYS[failures - 1] * (0.5 + Math.random()) : null),
      sleep,
      isFinal: (err) => err instanceof RateLimitError || err instanceof MaintenanceError || NON_RETRYABLE.has((err as Error).message),
    });
    if (!sent) return null;

    const { status, data, digests } = sent.answer;
    if (sent.stored) return { file: data.file, digests };
    const conflict = versionConflictFrom(status, data);
    if (!conflict) throw versionTargetGoneFrom(status, data, target.fileId) ?? new Error(data?.error || "Upload failed");
    // After a try that got no answer, the newer version can be our own. When
    // it holds exactly these bytes the file is up: raising the conflict would
    // only leave a second copy of it in the folder.
    const own = sent.unsure && target.fileId ? await this.serverCopyOf(target.fileId, localPath, size) : null;
    if (!own) throw conflict;
    return own;
  }

  /** The server's record of a file when it holds exactly the bytes at `localPath`, else null. */
  private async serverCopyOf(fileId: string, localPath: string, size: number): Promise<{ file: any; digests: Digests } | null> {
    const held = await this.getFileIntegrity(fileId);
    if (!held?.contentHash || held.sizeBytes !== size) return null;
    const digests = await hashFileDigests(localPath);
    if (digests.sha256 !== held.contentHash) return null;
    return { file: { id: fileId, version: held.version, updated_at: held.updatedAt }, digests };
  }

  /**
   * Re-stat the file and confirm size + mtime are unchanged since the upload
   * captured them. A mismatch (or the file vanishing) throws, which unwinds the
   * whole uploadFile so the reconciler retries from a fresh init.
   */
  private async assertUnchanged(localPath: string, startSize: number, startMtimeMs: number): Promise<void> {
    const s = await sourceStat(localPath).catch((err) => { if (err instanceof SourceMovedError) throw err; return null; });
    if (!s) throw new Error("File disappeared during upload - restarting");
    if (s.size !== startSize || s.mtimeMs !== startMtimeMs) {
      throw new Error(
        `File changed during upload (size ${startSize}->${s.size}, mtime ${startMtimeMs}->${s.mtimeMs}) - restarting`,
      );
    }
  }

  /** Run `fn`, which puts one part on the line, when partLimit has room for it. */
  private async inPartSlot(fn: () => Promise<void>): Promise<void> {
    this.partSlots.updateMax(this.partLimit());
    await this.partSlots.acquire();
    try {
      await fn();
    } finally {
      this.partSlots.release();
    }
  }

  /**
   * Stream a file part directly from disk to the server via HTTP PUT.
   * No buffering - bytes flow: disk → stream → TCP socket.
   * Memory usage is ~64KB (Node.js stream highWaterMark) regardless of part size.
   */
  private streamPartUpload(
    path: string,
    filePath: string,
    start: number,
    length: number,
    cookie: string,
    onProgress: (bytes: number) => void,
  ): Promise<{ ok: boolean; error?: string }> {
    return new Promise((resolve, reject) => {
      const fullUrl = `${this.apiBase}${path}`;
      const parsed = new URL(fullUrl);
      const lib = parsed.protocol === "https:" ? https : http;

      // Route through the resolved system/corporate proxy when present.
      resolveAgent(fullUrl, this.env, this.proxyCache).then((agent) => {
      const req = lib.request(fullUrl, {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(length),
          Cookie: cookie,
          "X-Dosya-Sync": "1",
          "X-Dosya-Client": "desktop",
          // Already resolved by the time any byte upload runs (every transfer
          // is preceded by a manifest call through fetchOnce, which awaits it),
          // and omitted rather than awaited here because these headers are
          // built inside a Promise executor. Costs nothing if it is ever
          // missing: only /api/sync/commit reads the device id.
          ...(currentDeviceId() ? { [DEVICE_ID_HEADER]: currentDeviceId()! } : {}),
        },
        timeout: 300_000,
        agent,
      }, (res) => {
        this.updateBudget(res.headers as Record<string, string | string[] | undefined>);
        // Refused before all of it was sent: the rest stays here. The next part
        // takes this one's place on the line as soon as the promise settles.
        const letGo = (): void => { if (read < length) { stream.destroy(); req.destroy(); } };

        if (res.statusCode === 401) { letGo(); res.resume(); reject(new Error("SESSION_EXPIRED")); return; }
        if (res.statusCode === 429) {
          letGo();
          res.resume();
          reject(new RateLimitError(this.parseRetryAfter(res.headers as Record<string, string | string[] | undefined>)));
          return;
        }

        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          letGo();
          const body = Buffer.concat(chunks).toString("utf-8");
          try { resolve(JSON.parse(body)); }
          catch { resolve({ ok: false, error: "Invalid JSON response" }); }
        });
        res.on("error", reject);
      });

      req.on("timeout", () => { req.destroy(); reject(new Error("Upload timed out")); });
      // The file is let go too, or it would stay open.
      req.on("error", (err) => { stream.destroy(); reject(err); });

      // Stream the byte range directly from disk - no intermediate Buffer
      const stream = sourceReadStream(filePath, { start, end: start + length - 1 });
      let read = 0;
      stream.on("data", (c: string | Buffer) => {
        read += typeof c === "string" ? Buffer.byteLength(c) : c.length;
        onProgress(read);
      });
      stream.on("error", (err) => { req.destroy(); reject(err); });
      // Short-read guard: if the file shrank mid-upload the range yields fewer
      // bytes than the advertised Content-Length, which would otherwise hang the
      // request until timeout. Fail fast so the part is retried / upload restarts.
      stream.on("end", () => {
        if (read !== length) { req.destroy(); reject(new Error(`Short read on part: expected ${length}, read ${read}`)); }
      });
      this.throttle(stream, this.uploadBucket).pipe(req);
      }).catch(reject);
    });
  }

  /**
   * Size threshold that splits the two upload strategies: at or below this a
   * file goes through the presigned-manifest path (uploadSmallFiles), above
   * it through the streaming path. Read by the engine.
   *
   * The multipart/form-data `uploadFilesBatch` that used to live here (and
   * owned BATCH_MAX_FILES / BATCH_TOTAL_MAX) was removed in fix round 1: it
   * had no callers left after the presigned manifest replaced it, so it was
   * ~90 lines of untested request-building - including the only remaining use
   * of /api/upload/batch from this client.
   */
  static readonly BATCH_FILE_MAX = 5 * 1024 * 1024; // 5 MB

  /**
   * PUT a whole file, streamed from disk. Resolves with the server's answer
   * whatever it is (a 429 alone is an error here: its wait belongs to the
   * engine) and rejects when none arrived.
   *
   * An answer can come before the last byte was sent. A refusal needs no body,
   * and neither does a repeat of an upload the server already has. No more is
   * sent then, but after a success the file is still read to its end: the
   * digests have to be of all of it, because a file that changed between two
   * tries shows in them alone. They are null when the file could not be read
   * to its end or did not have `fileSize` bytes any more.
   */
  private streamUpload(
    path: string,
    filePath: string,
    fileSize: number,
    cookie: string,
    onProgress?: (bytes: number) => void,
    signal?: AbortSignal,
    extraHeaders: Record<string, string> = {},
  ): Promise<UploadAnswer> {
    // Digests of exactly the bytes put on the wire, so the server's own
    // measurement can be checked without reading the file a second time.
    const md5 = createHash("md5");
    const sha256 = createHash("sha256");
    return new Promise((resolve, reject) => {
      const fullUrl = `${this.apiBase}${path}`;
      const urlParsed = new URL(fullUrl);
      const lib = urlParsed.protocol === "https:" ? https : http;

      // Route through the resolved system/corporate proxy when present.
      resolveAgent(fullUrl, this.env, this.proxyCache).then((agent) => {
      if (signal?.aborted) { reject(new Error("Upload cancelled")); return; }
      let answer: Omit<UploadAnswer, "digests"> | null = null;
      let digests: Digests | null | undefined; // undefined while the file is still being read
      const settle = () => { if (answer && digests !== undefined) resolve({ ...answer, digests }); };
      // What happens to the line after a complete answer changes nothing.
      const lineLost = (err: Error) => { if (!answer) { stream.destroy(); reject(err); } };

      const req = lib.request(fullUrl, {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(fileSize),
          Cookie: cookie,
          "X-Dosya-Sync": "1",
          "X-Dosya-Client": "desktop",
          ...extraHeaders,
          // Already resolved by the time any byte upload runs (a JSON call
          // through fetchOnce or sendInOneRequest awaited it first), and
          // omitted rather than awaited here because these headers are
          // built inside a Promise executor. Costs nothing if it is ever
          // missing: only /api/sync/commit reads the device id.
          ...(currentDeviceId() ? { [DEVICE_ID_HEADER]: currentDeviceId()! } : {}),
        },
        timeout: 300_000,
        agent,
      }, (res) => {
        // Update budget from upload response
        this.updateBudget(res.headers as Record<string, string | string[] | undefined>);

        if (res.statusCode === 429) {
          const retryAfterMs = this.parseRetryAfter(
            res.headers as Record<string, string | string[] | undefined>,
          );
          if (digests === undefined) { stream.destroy(); req.destroy(); } // the rest stays here
          res.resume();
          reject(new RateLimitError(retryAfterMs));
          return;
        }

        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          let body: any;
          try { body = JSON.parse(Buffer.concat(chunks).toString("utf-8")); }
          catch { body = { error: "Invalid JSON response" }; }
          answer = { status, headers: res.headers, body };
          if (digests === undefined) {
            // Answered before the whole file was sent: the rest stays here.
            stream.unpipe();
            req.destroy();
            if (status >= 200 && status < 300) stream.resume(); // read on for the digests alone
            else { stream.destroy(); digests = null; }
          }
          settle();
        });
        res.on("error", lineLost);
      });

      req.on("timeout", () => { req.destroy(); lineLost(new Error("Upload timed out")); });
      req.on("error", lineLost);

      // Abort support: cancel in-flight upload when signal fires (e.g. user paused)
      if (signal) {
        signal.addEventListener("abort", () => {
          stream?.destroy();
          req.destroy();
          reject(new Error("Upload cancelled"));
        }, { once: true });
      }

      const stream = sourceReadStream(filePath);
      let transferred = 0;

      stream.on("data", (chunk: string | Buffer) => {
        transferred += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
        md5.update(chunk);
        sha256.update(chunk);
        onProgress?.(transferred);
      });

      stream.on("error", (err) => {
        digests = null;
        req.destroy();
        if (answer) settle();
        else reject(err);
      });

      // Short-read guard: if the file shrank between the init stat and now, the
      // body is shorter than the advertised Content-Length and the request would
      // hang to timeout. Fail fast so the caller's retry/integrity path kicks in.
      stream.on("end", () => {
        const whole = transferred === fileSize;
        digests = whole ? { md5: md5.digest("hex"), sha256: sha256.digest("hex") } : null;
        if (!whole && !answer) {
          req.destroy();
          reject(new Error(`Short read: expected ${fileSize} bytes, read ${transferred}`));
        }
        settle();
      });

      this.throttle(stream, this.uploadBucket).pipe(req);
      }).catch(reject);
    });
  }

  // ── Public API ────────────────────────────────────────────────────

  /**
   * Fetch workspace snapshot via paginated endpoint.
   * Handles pagination automatically - fetches all pages until hasMore=false.
   * Supports delta polling via `since` (unix timestamp) - only returns changed files.
   *
   * For 1M files: fetches in pages of 5000 (200 requests instead of 1M).
   * For delta polls: typically 1 request (only changed files since last poll).
   */
  /**
   * The snapshot endpoint's cheap aggregate (`summary=1`): file count and
   * the sums of updated_at and current_version over the visible tree. null
   * when the server does not send one (an older server answers with a
   * normal first page, which is ignored) or anything about it looks off.
   */
  async fetchSnapshotSummary(workspaceId: string, rootFolderId: string | null): Promise<SnapshotSummary | null> {
    const params = new URLSearchParams({ workspace_id: workspaceId, summary: "1" });
    if (rootFolderId) params.set("folder_id", rootFolderId);
    const res = await this.fetch(`/api/sync/snapshot?${params}`);
    if (res.status === 401) throw new Error("SESSION_EXPIRED");
    if (res.status !== 200) return null;
    const data = await res.json().catch(() => null);
    const sum = data?.ok ? data.summary : null;
    if (!sum || typeof sum !== "object") return null;
    const fileCount = Number(sum.file_count);
    const sumUpdatedAt = Number(sum.sum_updated_at);
    const sumVersion = Number(sum.sum_version);
    if (![fileCount, sumUpdatedAt, sumVersion].every(Number.isSafeInteger)) return null;
    return { fileCount, sumUpdatedAt, sumVersion };
  }

  async fetchSnapshotFast(
    workspaceId: string,
    rootFolderId: string | null,
    since?: number,
    onProgress?: (filesSoFar: number, page: number) => void,
    /**
     * Streaming consumer. When given, each page's files go here as they
     * arrive and are NOT accumulated: the returned `files` stays empty, so a
     * full listing of a large tree never sits in memory at once (the two-way
     * remote store writes each page to disk). `folders` is the first page's
     * folder list on page 0 and empty after, the same rule as below.
     */
    onPage?: (page: { files: RemoteFileInfo[]; folders: RemoteFolderInfo[] }) => void,
    /**
     * `folderDelta: false` asks a delta poll for the FULL folder list (no
     * `folders_delta=1`): what a caller does when a folder delta's
     * fingerprint does not match its merged folder set. `hashes: true` asks
     * for each file's SHA-256 (`content_hash`); an older server ignores it.
     */
    opts?: { folderDelta?: boolean; hashes?: boolean },
  ): Promise<{
    files: RemoteFileInfo[];
    folders: RemoteFolderInfo[];
    deleted: { files: string[]; folders: string[] };
    /**
     * True when the server withheld tombstones because a delta poll's
     * deletion query overflowed its page cap. Per the server contract
     * (pages/api/sync/snapshot.ts docblock), a truncated response's
     * `deleted.files`/`deleted.folders` are ALWAYS EMPTY - truncation is the
     * entire signal, not advisory alongside a partial list, because a capped
     * fetch can cut a locked/hidden ancestor's own row out while a
     * descendant's id survives the cut. A caller that sees `truncated` must
     * discard this delta and take a full snapshot instead.
     */
    truncated: boolean;
    /**
     * The server answered `folders_delta: true`: on this delta poll
     * `folders` holds only the folders changed since `since`, and removed
     * ones are in `deleted.folders` (from `deleted_folder_ids`). Absent (an
     * older server), `folders` is the visible list as before. Callers merge
     * delta folders additively either way, so both shapes land correctly.
     */
    foldersDelta?: boolean;
    /**
     * With `foldersDelta`: the server's fingerprint over its FULL visible
     * folder list, or null when it sent none or a malformed one. The caller
     * must recompute it over its merged folder set and, on any mismatch (or
     * null), fetch the full folder list: visibility changes (lock, hide,
     * role) stamp no timestamp, so the delta alone cannot be trusted.
     */
    foldersFingerprint?: FolderFingerprint | null;
    /**
     * True when `folders` is the server's full visible folder list (any
     * response whose first page carried a folder array and was not a folder
     * delta). Only then may a caller replace its folder set with it.
     */
    foldersComplete?: boolean;
    /** The topmost locked folders this very answer left out. */
    withheld?: ReadonlySet<string>;
    /**
     * The server's clock when it answered the first page (its Date header),
     * whole seconds; absent when the header was missing or unreadable. The
     * poller's delta cursor and last-write-wins read time from this, not
     * from this computer's clock (audit S2).
     */
    serverNow?: number;
  } | null> {
    let sinkError: unknown = null;
    try {
      const files: RemoteFileInfo[] = [];
      let serverNow: number | undefined;
      let folders: RemoteFolderInfo[] = [];
      const deletedFiles: string[] = [];
      const deletedFolders: string[] = [];
      let truncated = false;
      let foldersDelta = false;
      let foldersFingerprint: FolderFingerprint | null = null;
      let foldersComplete = false;
      let withheld: ReadonlySet<string> = new Set();
      const deletedFolderSet = new Set<string>();
      let cursor: string | null = null;
      let page = 0;
      let filesSeen = 0;

      while (true) {
        const params = new URLSearchParams({ workspace_id: workspaceId });
        if (rootFolderId) params.set("folder_id", rootFolderId);
        if (cursor) params.set("cursor", cursor);
        if (since) {
          params.set("since", String(since));
          // Ask for changed folders only; an older server ignores it.
          if (opts?.folderDelta !== false) params.set("folders_delta", "1");
        }
        if (opts?.hashes) params.set("hashes", "1");

        const res = await this.fetch(`/api/sync/snapshot?${params}`);
        if (res.status === 401) throw new Error("SESSION_EXPIRED");
        if (res.status !== 200) return null;

        const data = await res.json();
        if (!data.ok) return null;
        if (page === 0) serverNow = serverTimeOf(res.headers);

        // Locked folders the server left out of this listing (F07): their
        // files are not deleted, and the reconciler must not treat them as
        // such. First page only; absent means none (or an older server).
        if (page === 0) {
          noteWithheldFolders(workspaceId, rootFolderId, Array.isArray(data.withheld_folder_ids) ? data.withheld_folder_ids : null);
          withheld = withheldFolders(workspaceId, rootFolderId);
        }

        // Folders only come in the first page, except a folders delta, whose
        // changed folders may run across pages.
        if (page === 0 && since && data.folders_delta === true && opts?.folderDelta !== false) {
          foldersDelta = true;
          foldersFingerprint = parseFolderFingerprint(data.folders_fingerprint);
        }
        if (page === 0 && data.folders) {
          folders = data.folders;
          foldersComplete = !foldersDelta && Array.isArray(data.folders);
        } else if (foldersDelta && Array.isArray(data.folders)) {
          folders = folders.concat(data.folders);
        }
        // deleted_folder_ids repeats deleted.folders: keep each id once.
        if (foldersDelta && Array.isArray(data.deleted_folder_ids)) {
          for (const id of data.deleted_folder_ids) {
            if (typeof id === "string" && !deletedFolderSet.has(id)) {
              deletedFolderSet.add(id);
              deletedFolders.push(id);
            }
          }
        }

        if (onPage) {
          const pageFiles: RemoteFileInfo[] = data.files ?? [];
          filesSeen += pageFiles.length;
          try {
            onPage({ files: pageFiles, folders: page === 0 ? folders : foldersDelta && Array.isArray(data.folders) ? data.folders : [] });
          } catch (sinkErr) {
            // The consumer's own failure (a disk write), not the server's:
            // it must reach the caller, not read as "endpoint unavailable".
            sinkError = sinkErr;
            throw sinkErr;
          }
        } else {
          for (const f of data.files ?? []) {
            files.push(f);
          }
        }
        // Delta responses carry tombstones for items deleted since `since`.
        // The server sends `deleted` as { files, folders, truncated? } - an
        // OBJECT, not a flat array. A bare `for...of data.deleted` would
        // throw TypeError on that object (it isn't iterable), which the
        // caller's try/catch would swallow into a `null` return, aborting
        // the ENTIRE sync on every delta poll that carries a deletion. Read
        // the object shape, but still tolerate a legacy array (an older
        // server) and the older `deleted_ids` field name.
        const tomb = data.deleted;
        if (Array.isArray(tomb)) {
          for (const id of tomb) {
            if (typeof id === "string") deletedFiles.push(id);
          }
        } else if (tomb && typeof tomb === "object") {
          // Array.isArray, not `?? []`: absence is not the only way a field can
          // be non-iterable. `?? []` guards a missing key but hands a present
          // non-array straight to for...of, which throws the same TypeError
          // into the same swallowing catch, aborting the whole sync one field
          // deeper. The server is the sole producer and emits arrays today, so
          // this is insurance against a future shape change, not a live bug.
          for (const id of Array.isArray(tomb.files) ? tomb.files : []) {
            if (typeof id === "string") deletedFiles.push(id);
          }
          for (const id of Array.isArray(tomb.folders) ? tomb.folders : []) {
            if (typeof id === "string" && !deletedFolderSet.has(id)) {
              deletedFolderSet.add(id);
              deletedFolders.push(id);
            }
          }
          if (tomb.truncated === true) truncated = true;
        } else {
          for (const id of data.deleted_ids ?? []) {
            if (typeof id === "string") deletedFiles.push(id);
          }
        }

        onProgress?.(onPage ? filesSeen : files.length, page);

        if (!data.hasMore) break;
        // Guard against a runaway loop: if the server claims more pages but
        // gives no usable cursor - or repeats the one we just used - advancing
        // is impossible and the loop would refetch page 0 forever (real HTTP
        // calls that never error, so the socket timeout never rescues it). This
        // is the "stuck at Starting initial sync..." hang: sync never returns.
        const next: string | null = data.nextCursor ?? null;
        if (!next || next === cursor) {
          debugLog("[sync] snapshot pagination halted: missing or repeated cursor at page", page);
          truncated = true; // the server said there was more
          break;
        }
        cursor = next;
        page++;
        // Backstop cap: even with a well-behaved cursor, never spin indefinitely.
        if (page > MAX_SNAPSHOT_PAGES) {
          debugLog("[sync] snapshot pagination hit page cap", MAX_SNAPSHOT_PAGES);
          truncated = true;
          break;
        }
      }

      return { files, folders, deleted: { files: deletedFiles, folders: deletedFolders }, truncated, withheld,
        ...(foldersDelta ? { foldersDelta, foldersFingerprint } : {}),
        ...(foldersComplete ? { foldersComplete } : {}),
        ...(serverNow !== undefined ? { serverNow } : {}),
      };
    } catch (err: any) {
      if (err.message === "SESSION_EXPIRED") throw err;
      if (sinkError !== null && err === sinkError) throw err;
      // What the pair says and when it asks again depends on the reason: no
      // connection, maintenance and a rate limit are more than "no listing".
      if (err instanceof RateLimitError || err instanceof MaintenanceError || isOfflineError(err)) throw err;
      return null;
    }
  }

  /**
   * Get presigned download URLs for multiple files in a single request.
   * Returns a map of fileId → { url, name, size }.
   */
  async requestDownloadManifest(
    workspaceId: string,
    fileIds: string[],
  ): Promise<Map<string, { url: string; name: string; size: number }>> {
    const result = new Map<string, { url: string; name: string; size: number }>();
    const CHUNK = 500;

    for (let i = 0; i < fileIds.length; i += CHUNK) {
      const chunk = fileIds.slice(i, i + CHUNK);
      const res = await this.fetch("/api/sync/download-manifest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace_id: workspaceId, file_ids: chunk }),
      });
      if (res.status === 401) throw new Error("SESSION_EXPIRED");
      const data = await res.json();
      if (data.ok && data.downloads) {
        for (const d of data.downloads) {
          result.set(d.fileId, { url: d.url, name: d.name, size: d.size });
        }
      }
    }

    return result;
  }

  /**
   * Download a file directly from a presigned URL (bypasses Worker).
   * Supports resume via HTTP Range if a partial tmp file exists.
   */
  async downloadFromPresignedUrl(
    presignedUrl: string,
    localPath: string,
    expectedSize: number,
    onProgress?: (bytes: number) => void,
    assertPathSafe?: () => Promise<void>,
    beforeReplace?: () => Promise<void>,
    landing: DownloadLanding = "replace",
  ): Promise<number> {
    localPath = longPath(localPath);
    const tmpPath = await downloadTempPath(localPath);
    const metaPath = `${tmpPath}.meta`;
    // No cookie for presigned R2 URLs - they carry their own signed auth.
    return this.downloadToFile(presignedUrl, localPath, tmpPath, metaPath, expectedSize, {}, onProgress, assertPathSafe, beforeReplace, landing);
  }

  /** Fetch the current user's ID from /api/me. Returns null if not authenticated. */
  async getCurrentUserId(): Promise<string | null> {
    try {
      const res = await this.fetch("/api/me");
      if (res.status !== 200) return null;
      const data = await res.json();
      return data.user?.id ?? null;
    } catch {
      return null;
    }
  }

  // ── Presigned URL upload flow (fastest path) ──────────────────────

  /**
   * Request presigned PUT URLs for files that need uploading.
   * The server diffs against existing files and returns URLs only for missing ones.
   */
  async requestManifest(
    workspaceId: string,
    folderId: string | null,
    region: string,
    files: { relPath: string; name: string; size: number; folder_id: string | null }[],
  ): Promise<{
    uploads: { relPath: string; fileId: string; r2Key: string; name: string; url: string; size: number; folderId: string | null; contentType: string; ext: string | null }[];
    skipped: number;
    /** Files the server would not sign a URL for (size cap, policy, quota). */
    refused: { relPath: string; error: string }[];
  }> {
    const res = await this.fetch("/api/sync/manifest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspace_id: workspaceId, folder_id: folderId, region, files }),
    });
    if (res.status === 401) throw new Error("SESSION_EXPIRED");
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "Manifest request failed");
    return {
      uploads: data.uploads ?? [],
      skipped: data.skipped ?? 0,
      refused: Array.isArray(data.refused) ? data.refused : [],
    };
  }

  /**
   * Upload a file directly to R2 via presigned URL (bypasses the Worker).
   * Uses Node.js https.request for streaming from disk.
   */
  async uploadToPresignedUrl(
    presignedUrl: string,
    filePath: string,
    fileSize: number,
    contentType: string,
    opts: {
      /** The stat taken BEFORE the PUT. After a 2xx the file is stat'd again
       *  and the upload fails if size or mtime moved: the server then holds
       *  bytes that are neither the old nor the new file, and the caller
       *  must not record either as synced. */
      expect?: { size: number; mtimeMs: number };
    } = {},
  ): Promise<{ md5: string }> {
    return new Promise((resolve, reject) => {
      const parsed = new URL(presignedUrl);
      const lib = parsed.protocol === "https:" ? https : http;

      // Route through the resolved system/corporate proxy when present (R2 is a
      // different host, so its proxy is resolved independently).
      resolveAgent(presignedUrl, this.env, this.proxyCache).then((agent) => {
      const hasher = createHash("md5");
      const req = lib.request(presignedUrl, {
        method: "PUT",
        headers: {
          "Content-Type": contentType,
          "Content-Length": String(fileSize),
        },
        timeout: 300_000,
        agent,
      }, (res) => {
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
          res.resume();
          // The body is fully written by now (counter's flush ran before
          // req.end), so the digest is complete. Taken once, 2xx only.
          const md5 = hasher.digest("hex");
          const serverMd5 = md5FromEtag(res.headers.etag);
          if (serverMd5 && serverMd5 !== md5) {
            reject(new Error(`Upload content mismatch: sent ${md5}, server stored ${serverMd5}`));
            return;
          }
          const expect = opts.expect;
          if (!expect) { resolve({ md5 }); return; }
          this.assertUnchanged(filePath, expect.size, expect.mtimeMs).then(() => resolve({ md5 }), reject);
          return;
        }
        // Capture R2's error body (S3 XML: <Code>/<Message>) so failures are
        // diagnosable instead of a bare status. R2 uses e.g. "AccessDenied /
        // Request has expired", "SignatureDoesNotMatch", "Unauthorized".
        const chunks: Buffer[] = [];
        let len = 0;
        res.on("data", (c: Buffer) => { if (len < 4096) { chunks.push(c); len += c.length; } });
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf-8").replace(/\s+/g, " ").slice(0, 400).trim();
          let host = "?";
          try { host = new URL(presignedUrl).host; } catch {}
          reject(new Error(`Presigned upload failed: HTTP ${res.statusCode} host=${host} body=${body}`));
        });
        res.on("error", () => reject(new Error(`Presigned upload failed: HTTP ${res.statusCode}`)));
      });

      req.on("timeout", () => { req.destroy(); reject(new Error("Upload timed out")); });
      req.on("error", reject);

      // Content-Length was declared from an earlier stat(), but the stream
      // reads whatever is on disk NOW. A file truncated or appended to between
      // the two (an app rewriting its save file, a partial download) would send
      // a body that disagrees with the declared length - short bodies hang the
      // request until timeout, long ones get truncated, and either way R2 could
      // store a corrupt object. Count what actually goes out and refuse to
      // finish the request unless it matches.
      let sentBytes = 0;
      const counter = new Transform({
        transform(chunk, _enc, cb) {
          sentBytes += chunk.length;
          hasher.update(chunk);
          cb(null, chunk);
        },
        flush(cb) {
          if (sentBytes !== fileSize) {
            cb(new Error(
              `File changed while uploading (expected ${fileSize} bytes, read ${sentBytes})`,
            ));
            return;
          }
          cb();
        },
      });
      counter.on("error", (err) => { req.destroy(); reject(err); });

      const stream = sourceReadStream(filePath);
      stream.on("error", (err) => { req.destroy(); reject(err); });
      this.throttle(stream, this.uploadBucket).pipe(counter).pipe(req);
      }).catch(reject);
    });
  }

  /**
   * Commit uploaded files to the database.
   */
  async commitUploads(
    workspaceId: string,
    region: string,
    files: { file_id: string; r2_key: string; name: string; size: number; folder_id: string | null; content_type: string; ext: string | null; source_modified_at?: number | null; expected_version?: number | null }[],
  ): Promise<{
    committed: number;
    results: Map<string, { version: number; updatedAt: number }>;
    refused: Map<string, string>;
    /** file id → the server's current version, for entries it refused as
     *  version_conflict. The caller raises a conflict for each, exactly as
     *  the init path does for a whole-response 409. */
    conflicts: Map<string, number | null>;
  }> {
    const res = await this.fetch("/api/sync/commit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        workspace_id: workspaceId,
        region,
        files: files.map((f) => buildCommitEntry({
          fileId: f.file_id, r2Key: f.r2_key, name: f.name, size: f.size,
          folderId: f.folder_id, contentType: f.content_type, ext: f.ext,
          sourceModifiedAt: f.source_modified_at ?? null,
          expectedVersion: f.expected_version,
        })),
      }),
    });
    if (res.status === 401) throw new Error("SESSION_EXPIRED");
    const data = await res.json();
    // A bulk endpoint answers 200 with per-file results, so both shapes have
    // to be read: a whole-response 409 and per-entry version_conflict rows.
    const wholeConflict = versionConflictFrom(res.status, data);
    if (wholeConflict) throw wholeConflict;
    if (!data.ok) throw new Error(data.error || "Commit failed");

    // Capture server-authoritative version/updated_at when the endpoint
    // returns them, so the reconciler doesn't churn on client-guessed values.
    const results = new Map<string, { version: number; updatedAt: number }>();
    const rows = Array.isArray(data.files) ? data.files : Array.isArray(data.results) ? data.results : [];
    for (const r of rows) {
      const id = r?.id ?? r?.file_id;
      if (id) results.set(id, { version: r.current_version ?? r.version ?? 1, updatedAt: r.updated_at ?? r.updatedAt ?? Math.floor(Date.now() / 1000) });
    }
    // Per-file refusals (oversized, name collisions). The caller must NOT mark
    // these synced - dropping them here is how refused files used to be
    // recorded as synced phantoms and re-uploaded forever.
    const refused = new Map<string, string>();
    if (Array.isArray(data.refused)) {
      for (const r of data.refused) {
        if (r?.file_id) refused.set(r.file_id, String(r.error ?? "Refused by server"));
      }
    }
    // A version conflict is NOT a plain refusal: it is a decision for the
    // planner, so it leaves the refused map and travels on its own.
    const conflicts = new Map<string, number | null>([
      ...collectEntryVersionConflicts(data.refused),
      ...collectEntryVersionConflicts(rows),
    ]);
    for (const id of conflicts.keys()) refused.delete(id);
    return { committed: data.committed ?? 0, results, refused, conflicts };
  }

  // ── Block-level delta sync (feature #3) ───────────────────────────
  // Client half only: ask which chunks are missing, then presign + PUT them.
  // The commit/reassembly endpoint is built+tested separately against dev R2.

  /** Ask the server which of these chunk hashes it doesn't already have. */
  async chunksMissing(workspaceId: string, hashes: string[]): Promise<Set<string>> {
    const res = await this.fetch("/api/sync/chunks/missing", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspace_id: workspaceId, hashes }),
    });
    if (res.status === 401) throw new Error("SESSION_EXPIRED");
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "chunks/missing failed");
    return new Set<string>(data.missing ?? []);
  }

  /** Get presigned PUT URLs for the given chunks (keyed by hash). */
  async presignChunks(
    workspaceId: string,
    region: string,
    chunks: { hash: string; size: number }[],
  ): Promise<Map<string, { url: string; r2Key: string }>> {
    const res = await this.fetch("/api/sync/chunks/presign", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspace_id: workspaceId, region, chunks }),
    });
    if (res.status === 401) throw new Error("SESSION_EXPIRED");
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "chunks/presign failed");
    const map = new Map<string, { url: string; r2Key: string }>();
    for (const u of data.uploads ?? []) map.set(u.hash, { url: u.url, r2Key: u.r2Key });
    return map;
  }

  /**
   * PUT one chunk - a byte RANGE of a local file - to a presigned URL.
   *
   * Streams `[offset, offset+size)` straight off disk, so a delta upload never
   * holds a chunk in memory, and goes through the same throttle as every other
   * upload path so it still respects the user's bandwidth cap.
   */
  async uploadChunkToPresignedUrl(
    presignedUrl: string,
    filePath: string,
    offset: number,
    size: number,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const parsed = new URL(presignedUrl);
      const lib = parsed.protocol === "https:" ? https : http;
      resolveAgent(presignedUrl, this.env, this.proxyCache).then((agent) => {
        const req = lib.request(presignedUrl, {
          method: "PUT",
          headers: { "Content-Type": "application/octet-stream", "Content-Length": String(size) },
          timeout: 120_000,
          agent,
        }, (res) => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            res.resume();
            resolve();
            return;
          }
          res.resume();
          reject(new Error(`Chunk upload failed: HTTP ${res.statusCode}`));
        });
        req.on("timeout", () => { req.destroy(); reject(new Error("Chunk upload timed out")); });
        req.on("error", reject);

        // The declared length must match what actually goes out. A short or
        // long body would leave R2 holding a chunk whose hash no longer
        // describes its bytes - and that chunk gets REUSED for other files.
        let sent = 0;
        const counter = new Transform({
          transform(c, _e, cb) { sent += c.length; cb(null, c); },
          flush(cb) {
            cb(sent === size ? null : new Error(`Chunk changed while uploading (expected ${size} bytes, read ${sent})`));
          },
        });
        counter.on("error", (err) => { req.destroy(); reject(err); });

        const stream = sourceReadStream(filePath, { start: offset, end: offset + size - 1 });
        stream.on("error", (err) => { req.destroy(); reject(err); });
        this.throttle(stream, this.uploadBucket).pipe(counter).pipe(req);
      }).catch(reject);
    });
  }

  /**
   * Register uploaded chunks and ask the server to reassemble them into the
   * file. The server caps this at 64 MB / 8192 chunks; the client checks the
   * same limits before getting here (delta-eligibility.ts).
   */
  async commitChunks(opts: {
    workspaceId: string;
    region: string;
    fileId: string | null;
    folderId: string | null;
    name: string;
    size: number;
    contentType: string;
    ext: string | null;
    chunks: { hash: string; size: number }[];
    /** Contract 1: the base record's remote version this update replaces. */
    expectedVersion?: number | null;
    /** Contract 2: the local file's mtime in unix seconds. */
    sourceModifiedAt?: number | null;
  }): Promise<{ fileId: string; version: number; reusedChunks: number; uploadedChunks: number }> {
    const res = await this.fetch("/api/sync/chunks/commit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildChunksCommitBody(opts)),
    });
    if (res.status === 401) throw new Error("SESSION_EXPIRED");
    const data = await res.json();
    // The delta path reaches the server BEFORE /api/upload/init ever runs, so
    // without this the guard covered the door least travelled (fix round 1).
    const conflict = versionConflictFrom(res.status, data);
    if (conflict) throw conflict;
    if (!data.ok) throw new Error(data.error || "chunks/commit failed");
    return {
      fileId: data.file_id,
      version: data.version ?? 1,
      reusedChunks: data.reused_chunks ?? 0,
      uploadedChunks: data.uploaded_chunks ?? 0,
    };
  }

  // ── Public API ────────────────────────────────────────────────────

  async listFiles(
    workspaceId: string,
    folderId: string | null,
    page = 1,
    perPage = 500,
  ): Promise<{ files: RemoteFileInfo[]; folders: RemoteFolderInfo[]; totalPages: number }> {
    const params = new URLSearchParams({
      workspace_id: workspaceId,
      page: String(page),
      per_page: String(perPage),
    });
    if (folderId) params.set("folder_id", folderId);

    const res = await this.fetch(`/api/files?${params}`);
    if (res.status === 401) throw new Error("SESSION_EXPIRED");
    // 429 is now handled inside fetch() - no need to check here

    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "Failed to list files");

    return {
      files: data.files ?? [],
      folders: data.folders ?? [],
      totalPages: data.pagination?.total_pages ?? 1,
    };
  }

  /**
   * The live file named exactly `name` (and `sizeBytes` long) directly in
   * `folderId`, or null. The manifest skips a name+size it already holds
   * without saying which file that is; this finds it so the engine can
   * check its bytes before calling the local copy synced.
   */
  async findFileInFolder(
    workspaceId: string,
    folderId: string | null,
    name: string,
    sizeBytes: number,
  ): Promise<RemoteFileInfo | null> {
    const params = new URLSearchParams({ workspace_id: workspaceId, q: name, per_page: "200", page: "1" });
    if (folderId) params.set("folder_id", folderId);
    const res = await this.fetch(`/api/files?${params}`);
    if (res.status === 401) throw new Error("SESSION_EXPIRED");
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "Failed to list files");
    // The search stays inside the folder it was given, and no row says which one that is.
    const files: Omit<RemoteFileInfo, "folder_id">[] = data.files ?? [];
    const found = files.find((f) => f.name === name && f.size_bytes === sizeBytes);
    return found ? { ...found, folder_id: folderId } : null;
  }

  /**
   * What the server measured for a file: its SHA-256 (files.content_hash),
   * size and version. contentHash is null when the server never hashed it.
   */
  async getFileIntegrity(fileId: string): Promise<{
    id: string; sizeBytes: number; contentHash: string | null; version: number; updatedAt: number;
  } | null> {
    const res = await this.fetch(`/api/files/${encodeURIComponent(fileId)}`);
    if (res.status === 401) throw new Error("SESSION_EXPIRED");
    if (res.status === 404) return null;
    const data = await res.json().catch(() => ({}));
    const f = data?.file;
    if (!data?.ok || !f) return null;
    return {
      id: String(f.id),
      sizeBytes: Number(f.size_bytes),
      contentHash: typeof f.content_hash === "string" && f.content_hash ? f.content_hash.toLowerCase() : null,
      version: Number(f.current_version),
      updatedAt: Number(f.updated_at),
    };
  }

  /**
   * A JSON API call through this client's session, proxy, retries and rate
   * budget, for callers outside the engine that need a route the engine has
   * no method for (the Windows drive, main/win-drive/api.ts). Throws
   * SESSION_EXPIRED on 401; any other status comes back to the caller.
   */
  async requestJson(
    path: string,
    opts: { method?: string; body?: unknown } = {},
  ): Promise<{ status: number; data: any }> {
    const res = await this.fetch(path, {
      method: opts.method ?? "GET",
      ...(opts.body !== undefined
        ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(opts.body) }
        : {}),
    });
    if (res.status === 401) throw new Error("SESSION_EXPIRED");
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }

  /** A small binary GET (a thumbnail): null unless 200 and at most `maxBytes`. */
  async requestBytes(path: string, maxBytes: number): Promise<Buffer | null> {
    const res = await this.fetch(path);
    if (res.status === 401) throw new Error("SESSION_EXPIRED");
    if (res.status !== 200) return null;
    const buf = await res.buffer();
    return buf.length <= maxBytes ? buf : null;
  }

  async getWorkspaceRegion(workspaceId: string): Promise<string> {
    const res = await this.fetch(`/api/workspaces/${workspaceId}`);
    if (res.status === 401) throw new Error("SESSION_EXPIRED");
    const data = await res.json();
    return data.workspace?.default_region || "auto";
  }

  async getFolderTree(workspaceId: string): Promise<RemoteFolderInfo[]> {
    const res = await this.fetch(`/api/folders/tree?workspace_id=${workspaceId}`);
    if (res.status === 401) throw new Error("SESSION_EXPIRED");
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "Failed to get folder tree");
    return data.folders ?? [];
  }

  async moveFile(fileId: string, folderId: string | null): Promise<void> {
    const res = await this.fetch(`/api/files/${fileId}/move`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ folder_id: folderId }),
    });
    if (res.status === 401) throw new Error("SESSION_EXPIRED");
    if (res.status >= 400) {
      const data = await res.json().catch(() => ({}));
      throw new RemoteRefusedError(data.error || "Move failed", res.status);
    }
  }

  async renameFile(fileId: string, newName: string): Promise<void> {
    const res = await this.fetch(`/api/files/${fileId}/rename`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: newName }),
    });
    if (res.status === 401) throw new Error("SESSION_EXPIRED");
    if (res.status >= 400) {
      const data = await res.json().catch(() => ({}));
      throw new RemoteRefusedError(data.error || "Rename failed", res.status);
    }
  }

  async deleteFile(fileId: string): Promise<void> {
    // trash_only: fetch() repeats a request whose answer was lost, and to the
    // server a second plain DELETE means "remove it from the trash for good".
    const res = await this.fetch(`/api/files/${fileId}?trash_only=1`, { method: "DELETE" });
    if (res.status === 401) throw new Error("SESSION_EXPIRED");
    if (res.status !== 200 && res.status !== 404) {
      const data = await res.json().catch(() => ({}));
      throw new RemoteRefusedError(data.error || "Delete failed", res.status);
    }
  }

  /**
   * Batch delete multiple files in a single request.
   * Used when a user deletes a folder locally - 10K files in 20 requests instead of 10K.
   *
   * Returns what the server reports it moved to the trash, accumulated over
   * the chunks: the count and the ids. Only 401 used to be checked here, so a
   * 403 ("No delete permission") read as success to both callers and they
   * dropped every index row - the files then looked new on the next cycle and
   * were re-uploaded. Any non-2xx now throws with the server's message. A 2xx
   * can still be a shortfall: files already trashed, owned by someone else
   * under delete_own_files, or in another workspace are skipped, not refused,
   * and the route names the ids it did trash (`deleted_ids`) so callers drop
   * exactly those rows and keep the rest. A server predating `deleted_ids`
   * gets the whole chunk credited, which is what the callers assumed before.
   */
  /**
   * `alreadyGoneIds`: the ids the server says were in its trash before this
   * request (another device deleted them first). Gone is gone: the engine
   * drops their rows like the deleted ones instead of ledgering a refusal.
   */
  async deleteFilesBatch(workspaceId: string, fileIds: string[]): Promise<{ deleted: number; deletedIds: string[]; alreadyGoneIds?: string[] }> {
    const CHUNK = 500;
    let deleted = 0;
    const deletedIds: string[] = [];
    const alreadyGoneIds: string[] = [];
    for (let i = 0; i < fileIds.length; i += CHUNK) {
      const chunk = fileIds.slice(i, i + CHUNK);
      const res = await this.fetch("/api/files/batch-delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace_id: workspaceId, file_ids: chunk }),
      });
      if (res.status === 401) throw new Error("SESSION_EXPIRED");
      const data = await res.json().catch(() => ({}));
      if (res.status < 200 || res.status >= 300 || data.ok === false) {
        throw new RemoteRefusedError(data.error || `Batch delete failed (${res.status})`, res.status);
      }
      const ids: string[] = Array.isArray(data.deleted_ids)
        ? data.deleted_ids.filter((id: unknown): id is string => typeof id === "string")
        : chunk;
      deletedIds.push(...ids);
      deleted += typeof data.deleted === "number" ? data.deleted : ids.length;
      if (Array.isArray(data.already_trashed_ids)) {
        alreadyGoneIds.push(...data.already_trashed_ids.filter((id: unknown): id is string => typeof id === "string"));
      }
    }
    return { deleted, deletedIds, alreadyGoneIds };
  }

  async getFolderSyncFlag(folderId: string): Promise<boolean> {
    const res = await this.fetch(`/api/folders/${folderId}`);
    if (res.status === 404) return false;
    if (res.status === 401) throw new Error("SESSION_EXPIRED");
    const data = await res.json();
    return data.folder?.is_synced === 1 || data.folder?.is_synced === true;
  }

  async setFolderSyncFlag(folderId: string, enabled: boolean): Promise<void> {
    const res = await this.fetch(`/api/folders/${folderId}/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
    if (res.status === 401) throw new Error("SESSION_EXPIRED");
  }

  async setFileSyncFlag(fileId: string, enabled: boolean): Promise<void> {
    const res = await this.fetch(`/api/files/${fileId}/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
    if (res.status === 401) throw new Error("SESSION_EXPIRED");
  }

  /**
   * Set sync flag on multiple files in a single burst.
   * Fires requests concurrently (up to 10 at a time) to reduce wall-clock time
   * compared to sequential per-file calls. Errors are logged but not thrown
   * because the flag is non-critical metadata.
   */
  async batchSetFileSyncFlags(fileIds: string[], enabled: boolean): Promise<void> {
    const BATCH = 10;
    for (let i = 0; i < fileIds.length; i += BATCH) {
      const chunk = fileIds.slice(i, i + BATCH);
      await Promise.allSettled(
        chunk.map(id =>
          this.setFileSyncFlag(id, enabled).catch(err => {
            if (err.message === "SESSION_EXPIRED") throw err;
            // Non-critical - log and continue
          }),
        ),
      );
    }
  }

  /**
   * Create multiple folders in a single HTTP request.
   * Returns a map of "parentId:name" → folderId for all created/existing folders.
   * Folders must be sorted by depth (parents before children).
   */
  async createFoldersBatch(
    workspaceId: string,
    folders: { name: string; parent_id: string | null }[],
  ): Promise<Map<string, string>> {
    const res = await this.fetch("/api/folders/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspace_id: workspaceId, folders }),
    });

    if (res.status === 401) throw new Error("SESSION_EXPIRED");
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "Batch folder create failed");

    const map = new Map<string, string>();
    for (const f of data.folders ?? []) {
      const key = `${f.parent_id ?? "null"}:${f.name}`;
      map.set(key, f.id);
    }
    return map;
  }

  async createFolder(
    workspaceId: string,
    name: string,
    parentId: string | null,
  ): Promise<string> {
    const res = await this.fetch("/api/folders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspace_id: workspaceId, name, parent_id: parentId }),
    });

    if (res.status === 401) throw new Error("SESSION_EXPIRED");
    const data = await res.json();
    // With the status: a name this folder cannot have (4xx) is not a server in trouble.
    if (!data.ok) throw new RemoteRefusedError(data.error || "Create folder failed", res.status);
    return data.folder?.id ?? data.id;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
