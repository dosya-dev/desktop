// apps/desktop/src/renderer/lib/upload-in-parts.ts
//
// One upload flow for the renderer's manual uploads (Upload page, file
// browser drag-drop, "upload new version"). A file up to 8 MB goes up in one
// request (../../main/sync/one-shot-upload.ts holds the rules, shared with
// the sync engine). A larger one asks init first and then goes up as a single
// PUT; anything the server marks `resumable` (over 50 MB) goes through the
// part API in 10 MB pieces, exactly like the sync engine and the web app.
//
// Why: the API sits behind Cloudflare, which refuses any request body over
// 100 MB at the edge - before the Worker runs - so a single PUT of a big file
// died with a bare "Network error" at roughly 10%. Parts never approach that
// ceiling.
//
// This module is deliberately framework-free so it runs under `node --test`
// (see upload-in-parts.test.ts); its imports are node-safe too and named by
// relative `.ts` path. The XHR-backed transport lives in
// upload-transport.ts. Its fallback error sentences are shown to the user,
// so they are translated when thrown; "Cancelled" is a stable value that
// isUploadCancelled() tests for, and is never shown.
import { IDEMPOTENCY_HEADER, ONE_SHOT_MAX_BYTES, oneShotPath, sendOneShot } from "../../main/sync/one-shot-upload.ts";
import { tl } from "./locale-state.ts";

export interface ResumableInfo {
  part_size: number;
  total_parts: number;
  part_upload_url: string;
  complete_url: string;
  status_url: string;
  /** The server has prepared the upload, so part 1 need not go first. */
  parallel_parts?: boolean;
}

export interface InitResponse {
  ok: boolean;
  session_id?: string;
  upload_url?: string;
  error?: string;
  /** With `error: "version_conflict"`: the version the server holds. */
  current_version?: number;
  resumable?: ResumableInfo | null;
  /** Of a refusal: its HTTP status and Retry-After, for pastRateLimit(). */
  status?: number;
  retryAfter?: string | null;
}

export interface PutOptions {
  /** API-relative path, e.g. `/api/upload/<id>/part/3`. */
  path: string;
  body: Blob;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Bytes of THIS request accepted so far. */
  onProgress?: (loaded: number) => void;
}

export interface HttpResult {
  status: number;
  // Whatever JSON the server answered; `{}` when the body was not JSON.
  data: any;
  /** Two headers the one-request upload decides by (one-shot-upload.ts). */
  marker?: string | null;
  retryAfter?: string | null;
}

export interface Transport {
  init(body: Record<string, unknown>): Promise<InitResponse>;
  /** Resolves for ANY HTTP status; rejects only when no response arrived
   *  (network drop) or the signal aborted (with an Error named "Cancelled"). */
  put(opts: PutOptions): Promise<HttpResult>;
  post(path: string, headers?: Record<string, string>, signal?: AbortSignal): Promise<HttpResult>;
  sleep?(ms: number): Promise<void>;
  /** Told once when an upload has finished: its size in bytes, and whether it
   *  went up in one request, so without an init call. */
  done?(bytes: number, inOneRequest: boolean): void;
  /** Parts in flight at once; read per upload so the resource budget can
   *  lower it under memory pressure. Defaults to PART_CONCURRENCY. */
  partConcurrency?(): number;
}

/**
 * What an upload reads from: a browser File/Blob, or a file handed over from
 * File Explorer whose bytes come from main a range at a time
 * (lib/shell-upload.ts), which is why slice() may be async.
 */
export interface UploadSource {
  readonly size: number;
  slice(start: number, end: number): Blob | Promise<Blob>;
}

export interface UploadRequest {
  file: UploadSource;
  fileName: string;
  mimeType: string;
  workspaceId: string;
  /** Destination folder (null = root). Leave undefined for a new version,
   *  which stays in the file's own folder. */
  folderId?: string | null;
  /** Set for "upload new version"; null/undefined creates a new file. */
  fileId?: string | null;
  /** The version this upload replaces; 0 = the name must be free. When the
   *  server holds another one, the upload ends with an
   *  UploadVersionConflictError and nothing is stored. Undefined = no check. */
  expectedVersion?: number;
  /** The source file's mtime, forwarded so the server keeps it. */
  lastModifiedMs?: number;
  signal?: AbortSignal;
  /** Cumulative bytes accepted across the whole file. */
  onProgress?: (bytes: number) => void;
}

export interface UploadOutcome {
  fileId: string | null;
  version?: number;
}

/** Parts in flight at once when the transport names no budget. Matches the web upload runner. */
export const PART_CONCURRENCY = 3;
/** Total tries per part (first attempt + retries). */
export const PART_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [1000, 3000];

const CANCELLED = "Cancelled";

/** The error an aborted upload rejects with; transports throw it too. */
export function cancelledError(): Error {
  const err = new Error(CANCELLED);
  err.name = CANCELLED;
  return err;
}

/** True for our own cancellation and for a fetch/XHR AbortError. */
export function isUploadCancelled(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === CANCELLED || err.message === CANCELLED || err.name === "AbortError";
}

const cancelled = cancelledError;
const isCancelled = isUploadCancelled;

/**
 * The file is not at `expectedVersion`: for 0 the name is taken, for a number
 * somebody saved in between. Nothing was stored. An error of its own so that a
 * caller can offer a choice; the message is a sentence for one that does not.
 */
export class UploadVersionConflictError extends Error {
  readonly code = "version_conflict";
  /** The version the server holds; null when it did not say. */
  readonly currentVersion: number | null;

  constructor(currentVersion: number | null, message: string) {
    super(message);
    this.name = "UploadVersionConflictError";
    this.currentVersion = currentVersion;
  }
}

/** The error for a refusal that says "version_conflict", else null. */
function versionConflict(data: any, req: UploadRequest): UploadVersionConflictError | null {
  if (data?.error !== "version_conflict") return null;
  return new UploadVersionConflictError(
    typeof data.current_version === "number" ? data.current_version : null,
    tl(req.expectedVersion === 0
      ? "files.error.aFileWithThisNameAlreadyExists"
      : "editor.description.thisFileChangedSinceYouOpenedIt"),
  );
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw cancelled();
}

function sourceMtimeHeaders(lastModifiedMs?: number): Record<string, string> {
  if (!lastModifiedMs) return {};
  const sec = Math.floor(lastModifiedMs / 1000);
  return sec > 0 ? { "X-Dosya-Source-Mtime": String(sec) } : {};
}

function failureMessage(res: HttpResult, fallback: string): string {
  const msg = res.data && typeof res.data.error === "string" ? res.data.error : null;
  return msg || tl("common.error.messageStatus", { message: fallback, status: String(res.status) });
}

function accepted(res: HttpResult): boolean {
  return res.status >= 200 && res.status < 300 && res.data?.ok !== false;
}

/** Run `fn` with the part-loop retry policy: network drops and non-2xx
 *  answers are retried up to PART_ATTEMPTS; an abort and a version conflict
 *  are never retried, and nothing is once `lost` says so. */
async function withRetry(
  attempt: () => Promise<HttpResult>,
  fallback: string,
  transport: Transport,
  req: UploadRequest,
  lost: () => boolean = () => false,
): Promise<HttpResult> {
  let lastErr: Error = new Error(fallback);
  for (let i = 0; i < PART_ATTEMPTS; i++) {
    throwIfAborted(req.signal);
    try {
      const res = await attempt();
      if (accepted(res)) return res;
      const conflict = versionConflict(res.data, req);
      if (conflict) throw conflict;
      lastErr = new Error(failureMessage(res, fallback));
    } catch (err) {
      if (isCancelled(err) || err instanceof UploadVersionConflictError) throw err;
      lastErr = err instanceof Error ? err : new Error(String(err));
    }
    if (i < PART_ATTEMPTS - 1 && !lost()) {
      const delay = RETRY_DELAYS_MS[Math.min(i, RETRY_DELAYS_MS.length - 1)];
      await pause(delay, transport, req.signal);
    }
    if (lost()) break;
  }
  throw lastErr;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Wait before the next try. A cancel ends the wait at once. */
async function pause(ms: number, transport: Transport, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  const waited = (transport.sleep ?? defaultSleep)(ms);
  if (!signal) return waited;
  let onAbort = (): void => {};
  const aborted = new Promise<never>((_resolve, reject) => { onAbort = () => reject(cancelled()); });
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await Promise.race([waited, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** A limit per minute never asks for a longer wait than this. */
const RATE_MINUTE_S = 60;
/** Ask again after this long at the latest. */
const RATE_WAIT_S = 5;
/** Two minutes of waits for one request. */
const RATE_WAITS = 24;

/**
 * Sends a request that the server counts, and waits while it says "too many
 * requests". A folder of files can reach a limit per minute, and every file
 * after that would fail. The minute slides, so room for a few more comes back
 * every second: asking again soon keeps the queue moving. A refused request
 * did nothing, so the same one goes again. A limit that lasts longer than the
 * minute is for the person to know, at once.
 */
async function pastRateLimit<R extends { status?: number; retryAfter?: string | null }>(
  send: () => Promise<R>,
  transport: Transport,
  signal?: AbortSignal,
): Promise<R> {
  for (let waits = 0; ; waits++) {
    const res = await send();
    const seconds = res.status === 429 ? Number(res.retryAfter ?? NaN) : NaN;
    if (!(seconds >= 1 && seconds <= RATE_MINUTE_S) || waits === RATE_WAITS) return res;
    await pause(Math.min(seconds, RATE_WAIT_S) * 1000, transport, signal);
  }
}

export async function uploadFileInParts(request: UploadRequest, transport: Transport): Promise<UploadOutcome> {
  throwIfAborted(request.signal);
  // Bytes that are sent again are counted from the start again. The bar waits
  // for them instead of running backwards.
  let shown = 0;
  const req: UploadRequest = {
    ...request,
    onProgress: (bytes) => {
      shown = Math.max(shown, Math.min(bytes, request.file.size));
      request.onProgress?.(shown);
    },
  };
  const small = req.file.size <= ONE_SHOT_MAX_BYTES ? await uploadInOneRequest(req, transport) : null;
  const outcome = small ?? await uploadInSession(req, transport);
  // The upload is whole. The transport may want to know (the real one counts
  // it for usage analytics, by size only); a hook that throws changes nothing.
  try {
    transport.done?.(req.file.size, small !== null);
  } catch {
    /* not this module's problem */
  }
  return outcome;
}

/** What the server says about the file it now holds. */
function outcomeOf(data: any): UploadOutcome {
  // Every upload route answers `version`; older servers sent `current_version`.
  return { fileId: data?.file?.id ?? null, version: data?.file?.version ?? data?.file?.current_version };
}

/** The whole file as one request body. */
async function wholeBody(req: UploadRequest): Promise<Blob> {
  return req.file instanceof Blob ? req.file : await req.file.slice(0, req.file.size);
}

function putHeaders(req: UploadRequest): Record<string, string> {
  return { "Content-Type": req.mimeType || "application/octet-stream", ...sourceMtimeHeaders(req.lastModifiedMs) };
}

/** Null: this server wants init first, and the caller goes that way. */
async function uploadInOneRequest(req: UploadRequest, transport: Transport): Promise<UploadOutcome | null> {
  const path = oneShotPath(req);
  // Read once: a repeat is answered with what the first try stored, so every
  // try carries the same bytes, also when the file changes in between.
  const body = await wholeBody(req);
  const sent = await sendOneShot<HttpResult>({
    send: (key) => pastRateLimit(() => {
      throwIfAborted(req.signal);
      return transport.put({
        path,
        body,
        headers: { ...putHeaders(req), [IDEMPOTENCY_HEADER]: key },
        signal: req.signal,
        onProgress: req.onProgress,
      });
    }, transport, req.signal),
    newKey: () => crypto.randomUUID(),
    wait: (failures) => (failures < PART_ATTEMPTS ? RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length) - 1] : null),
    sleep: (ms) => pause(ms, transport, req.signal),
    isFinal: isCancelled,
  });
  if (!sent) return null;
  if (!sent.stored) {
    throw versionConflict(sent.answer.data, req) ?? new Error(failureMessage(sent.answer, tl("common.error.uploadFailed")));
  }
  req.onProgress?.(req.file.size);
  return outcomeOf(sent.answer.data);
}

async function uploadInSession(req: UploadRequest, transport: Transport): Promise<UploadOutcome> {
  const init = await pastRateLimit(() => transport.init({
    workspace_id: req.workspaceId,
    file_name: req.fileName,
    file_size: req.file.size,
    mime_type: req.mimeType || "application/octet-stream",
    ...(req.folderId !== undefined ? { folder_id: req.folderId } : {}),
    ...(req.fileId ? { file_id: req.fileId } : {}),
    ...(req.expectedVersion !== undefined ? { expected_version: req.expectedVersion } : {}),
  }), transport, req.signal);
  if (!init.ok || !init.session_id) {
    throw versionConflict(init, req) ?? new Error(init.error || tl("common.error.uploadInitFailed"));
  }
  throwIfAborted(req.signal);

  return init.resumable
    ? uploadParts(req, init.session_id, init.resumable, transport)
    : uploadSingle(req, init.upload_url || `/api/upload/${init.session_id}`, transport);
}

async function uploadSingle(req: UploadRequest, path: string, transport: Transport): Promise<UploadOutcome> {
  const res = await transport.put({
    path,
    body: await wholeBody(req),
    headers: putHeaders(req),
    signal: req.signal,
    onProgress: req.onProgress,
  });
  if (!accepted(res)) {
    throw versionConflict(res.data, req) ?? new Error(failureMessage(res, tl("common.error.uploadFailed")));
  }
  req.onProgress?.(req.file.size);
  return outcomeOf(res.data);
}

async function uploadParts(
  req: UploadRequest,
  sessionId: string,
  info: ResumableInfo,
  transport: Transport,
): Promise<UploadOutcome> {
  const { part_size: partSize, total_parts: totalParts } = info;
  const size = req.file.size;

  // Progress is the sum of finished parts plus each in-flight part's own
  // counter, which starts at zero again when the part is retried.
  let settled = 0;
  const inFlight = new Map<number, number>();
  const report = () => {
    if (!req.onProgress) return;
    let live = 0;
    for (const v of inFlight.values()) live += v;
    req.onProgress(Math.min(size, settled + live));
  };

  const sendPart = async (n: number): Promise<void> => {
    const start = (n - 1) * partSize;
    const chunk = await req.file.slice(start, Math.min(start + partSize, size));
    await withRetry(
      () => {
        inFlight.set(n, 0);
        return transport.put({
          path: `${info.part_upload_url}/${n}`,
          body: chunk,
          headers: { "Content-Type": "application/octet-stream" },
          signal: req.signal,
          onProgress: (loaded) => { inFlight.set(n, Math.min(loaded, chunk.size)); report(); },
        });
      },
      tl("common.error.partCountFailed", { count: String(n) }),
      transport,
      req,
      () => failure !== null,
    );
    inFlight.delete(n);
    settled += chunk.size;
    report();
  };

  let failure: Error | null = null;

  // A server that does not say `parallel_parts` creates the R2 multipart
  // upload lazily on the first part it receives. Two first parts racing would
  // each open their own, so part 1 of a fresh session goes alone and the rest
  // fan out once it has landed. Same reasoning as the web runner and
  // apps/cli/src/multipart.ts.
  const queue: number[] = [];
  for (let n = 1; n <= totalParts; n++) queue.push(n);
  if (info.parallel_parts !== true) await sendPart(queue.shift()!);
  throwIfAborted(req.signal);

  const worker = async (): Promise<void> => {
    while (queue.length > 0 && !failure && !req.signal?.aborted) {
      const n = queue.shift()!;
      try {
        await sendPart(n);
      } catch (err) {
        failure ??= err instanceof Error ? err : new Error(String(err));
      }
    }
  };
  const workers: Promise<void>[] = [];
  const asked = transport.partConcurrency?.() ?? PART_CONCURRENCY;
  const width = Number.isFinite(asked) && asked >= 1 ? Math.floor(asked) : PART_CONCURRENCY;
  // Counted before the first worker starts: each takes a part off the queue.
  const lanes = Math.min(width, queue.length);
  for (let i = 0; i < lanes; i++) workers.push(worker());
  await Promise.all(workers);
  throwIfAborted(req.signal);
  if (failure) throw failure;

  const res = await withRetry(
    () => pastRateLimit(
      () => transport.post(info.complete_url, sourceMtimeHeaders(req.lastModifiedMs), req.signal),
      transport,
      req.signal,
    ),
    tl("common.error.uploadCompleteFailed"),
    transport,
    req,
  );
  req.onProgress?.(size);
  return outcomeOf(res.data);
}
