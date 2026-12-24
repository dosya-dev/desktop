// apps/desktop/src/renderer/lib/upload-transport.ts
//
// The renderer's real HTTP transport for upload-in-parts.ts: init through the
// shared API client, bytes through XMLHttpRequest (fetch has no upload
// progress in Chromium), complete through fetch. Kept apart from the pure
// helper so the helper stays loadable under `node --test`.
import { api, apiBase, ApiError, NetworkError } from "./api-client";
import { EDGE_CHALLENGE_CODE, isEdgeChallenge } from "./request-failure";
import { isSessionLossResponse, sessionLoss } from "./session-loss";
import { tl } from "./locale-state";
import { trackEvent, trackUpload } from "./analytics";
import { currentBudget } from "./resource-budget";
import { ONE_SHOT_MARKER_HEADER } from "../../main/sync/one-shot-upload";
import {
  cancelledError,
  type HttpResult,
  type InitResponse,
  type PutOptions,
  type Transport,
} from "./upload-in-parts";

/** Per request, not per file: a 10 MB part or a sub-50 MB single PUT. */
const REQUEST_TIMEOUT_MS = 600_000;

function xhrPut(opts: PutOptions): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) { reject(cancelledError()); return; }
    const xhr = new XMLHttpRequest();
    // Uses the IPC-primed apiBase() - a bare relative path would resolve
    // against the renderer's own app://bundle origin and get swallowed by the
    // static-asset protocol handler instead of reaching the real API.
    xhr.open("PUT", `${apiBase()}${opts.path}`);
    xhr.withCredentials = true;
    for (const [k, v] of Object.entries(opts.headers ?? {})) xhr.setRequestHeader(k, v);
    xhr.timeout = REQUEST_TIMEOUT_MS;

    let begun = false;
    xhr.upload.onprogress = (e) => {
      if (e.loaded > 0) begun = true;
      if (e.lengthComputable) opts.onProgress?.(e.loaded);
    };
    const onAbort = () => xhr.abort();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    xhr.onloadend = () => opts.signal?.removeEventListener("abort", onAbort);

    xhr.onload = () => {
      let data: unknown = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        // Not JSON, so not the API's own answer. A small file has no init call
        // before it any more, so a security check in front of the API can show
        // here first: say what it was, as api-client.ts does.
        if (isEdgeChallenge({ get: (name) => xhr.getResponseHeader(name) })) {
          data = { ok: false, error: tl("common.error.ourSecurityCheckBlockedThisRequest"), code: EDGE_CHALLENGE_CODE };
        }
      }
      if (isSessionLossResponse(opts.path, xhr.status)) sessionLoss.report();
      resolve({
        status: xhr.status,
        data,
        marker: xhr.getResponseHeader(ONE_SHOT_MARKER_HEADER),
        retryAfter: xhr.getResponseHeader("Retry-After"),
      });
    };
    // Nothing of the file was sent, so the server cannot be reached. A small
    // file has no init call before it any more that would say it: say it here,
    // with the error and the words of api-client.ts.
    xhr.onerror = () => reject(begun
      ? new Error(tl("common.error.networkError"))
      : new NetworkError(tl("common.error.couldNotReachDosyaCheckYourConnectionAndTryAgain")));
    xhr.ontimeout = () => reject(new Error(tl("common.error.uploadTimedOut")));
    // Aborting an XHR fires `abort` (not `error`), so settle the promise
    // here - otherwise it hangs forever.
    xhr.onabort = () => reject(cancelledError());

    // Send the Blob directly - XHR streams it, no arrayBuffer() needed.
    xhr.send(opts.body);
  });
}

export const uploadTransport: Transport = {
  partConcurrency: () => currentBudget().uploadPartConcurrency,
  async init(body) {
    try {
      return await api.post<InitResponse>("/api/upload/init", body);
    } catch (err) {
      // The API client throws on non-2xx; the helper wants the refusal as
      // data so it can surface the server's sentence (quota, size cap...) and,
      // for a version conflict, the version the server holds. The status and
      // Retry-After tell it a rate limit that it can wait for.
      if (err instanceof ApiError) return { ...err.data, ok: false, error: err.message, status: err.status, retryAfter: err.retryAfter };
      if (err instanceof DOMException && err.name === "AbortError") throw cancelledError();
      throw err;
    }
  },
  put: xhrPut,
  // A finished upload, for usage analytics: its size band and nothing else. The
  // init call counts the start (api-client.ts); an upload in one request has no
  // init call, so its start is counted here.
  done(bytes, inOneRequest) {
    if (inOneRequest) trackEvent("upload_start");
    trackUpload(bytes);
  },
  async post(path, headers, signal) {
    let res: Response;
    try {
      res = await fetch(`${apiBase()}${path}`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", ...(headers ?? {}) },
        body: "{}",
        signal,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") throw cancelledError();
      throw err;
    }
    if (isSessionLossResponse(path, res.status)) sessionLoss.report();
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data, retryAfter: res.headers.get("Retry-After") };
  },
};
