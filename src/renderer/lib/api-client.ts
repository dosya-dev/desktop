/**
 * Typed API client for dosya.dev REST API.
 *
 * Uses fetch with credentials: 'include' so Electron's Chromium
 * automatically sends the dosya_session cookie.
 */

import { isSessionLossResponse, sessionLoss } from "./session-loss";
import { t } from "./i18n";
import { EDGE_CHALLENGE_CODE, isAbortError, isEdgeChallenge } from "./request-failure";
import { recordApiActivity } from "./analytics";

export { EDGE_CHALLENGE_CODE } from "./request-failure";

let _apiBase: string | null = null;

async function getApiBase(): Promise<string> {
  if (_apiBase) return _apiBase;
  _apiBase = await window.electronAPI.getApiBase();
  return _apiBase;
}

/** Must be awaited once at app bootstrap (main.tsx) before the first render. */
export async function primeApiBase(): Promise<void> {
  _apiBase = await window.electronAPI.getApiBase();
}

/**
 * Synchronous API base for URL building (img/video/iframe src attributes,
 * which can't await). Safe anywhere below the app root: main.tsx primes it
 * before rendering.
 */
export function apiBase(): string {
  if (!_apiBase) throw new Error(t("common.error.apiBaseNotPrimed"));
  return _apiBase;
}

export class ApiError extends Error {
  status: number;
  data: Record<string, unknown>;
  /** The answer's Retry-After header, as sent. */
  retryAfter: string | null;

  constructor(
    message: string,
    status: number,
    data: Record<string, unknown> = {},
    retryAfter: string | null = null,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.data = data;
    this.retryAfter = retryAfter;
  }
}

/**
 * The request never produced a response the app could read. Kept apart from
 * ApiError on purpose: many callers read `instanceof ApiError` as "the server
 * answered", and this is the opposite. `message` is already human and
 * translated; the original TypeError is kept as `cause` for logs.
 */
export class NetworkError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "NetworkError";
  }
}

/** True when `err` is the WAF refusal raised above (any auth or API route). */
export function isEdgeChallengeError(err: unknown): err is ApiError {
  return err instanceof ApiError && err.data.code === EDGE_CHALLENGE_CODE;
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export async function apiRequest<T>(
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const apiBase = await getApiBase();
  const { method = "GET", body, headers = {}, signal } = options;

  const fetchHeaders: Record<string, string> = { ...headers };
  if (body && !(body instanceof FormData) && !(body instanceof ArrayBuffer)) {
    fetchHeaders["Content-Type"] = "application/json";
  }

  let res: Response;
  try {
    res = await fetch(`${apiBase}${path}`, {
      method,
      headers: fetchHeaders,
      body:
        body instanceof FormData || body instanceof ArrayBuffer
          ? body
          : body
            ? JSON.stringify(body)
            : undefined,
      credentials: "include",
      signal,
    });
  } catch (err) {
    // A rejected fetch() means no readable response at all: offline, DNS,
    // TLS, or a response the browser refused to hand over (CORS). Chromium's
    // own text for that is "Failed to fetch (api.dosya.dev)", which is what
    // QA TC-014/015 saw on the sign-in form. Callers cancelling on purpose
    // still get their AbortError untouched.
    if (isAbortError(err)) throw err;
    throw new NetworkError(t("common.error.couldNotReachDosyaCheckYourConnectionAndTryAgain"), err);
  }

  // Cloudflare answered instead of the API: a WAF managed challenge (today
  // the "leaked password" rule on the auth routes). The page it sends is an
  // HTML puzzle this app cannot solve. Main makes the refusal readable (see
  // main/edge-challenge.ts); without that it lands in the catch above.
  if (isEdgeChallenge(res.headers)) {
    throw new ApiError(t("common.error.ourSecurityCheckBlockedThisRequest"), res.status, {
      code: EDGE_CHALLENGE_CODE,
    });
  }

  if (!res.ok) {
    // A dead session is a global fact, not this one caller's problem: the
    // auth context confirms and signs out (see session-loss.ts).
    if (isSessionLossResponse(path, res.status)) sessionLoss.report();
    let errorData: Record<string, unknown> = {};
    try {
      errorData = await res.json();
    } catch {
      // non-JSON error response
    }
    throw new ApiError(
      // The server's own message as sent, but for the code of a locked folder,
      // which `data.error` keeps; only the fallback is ours.
      errorData.error === "folder_locked"
        ? t("common.error.thisFolderIsLockedUnlockItInTheWebAppToOpenItHere")
        : (errorData.error as string) || t("common.error.requestFailedStatus", { status: res.status }),
      res.status,
      errorData,
      res.headers.get("Retry-After"),
    );
  }

  // One place for the activity catalogue: a succeeded call that stands for an
  // action (a share created, a folder deleted) is named here and handed to
  // main, which keeps it only if the person agreed (lib/analytics.ts).
  recordApiActivity(method, path);

  // Handle empty responses (204, etc.)
  const contentType = res.headers.get("content-type");
  if (!contentType || !contentType.includes("application/json")) {
    return undefined as T;
  }

  // A JSON content-type with an empty/truncated body makes res.json() throw a
  // raw SyntaxError that callers branching on `instanceof ApiError` won't
  // recognize. Normalize it: an empty body → undefined, malformed → ApiError.
  // Clone BEFORE reading so we can still inspect the body if json() fails.
  const bodyClone = res.clone();
  try {
    return await res.json();
  } catch {
    const text = await bodyClone.text().catch(() => "");
    if (!text.trim()) return undefined as T;
    throw new ApiError(t("common.error.malformedResponseFromServer"), res.status);
  }
}

// Convenience methods
export const api = {
  get: <T>(path: string, signal?: AbortSignal) =>
    apiRequest<T>(path, { signal }),

  post: <T>(path: string, body?: unknown) =>
    apiRequest<T>(path, { method: "POST", body }),

  put: <T>(path: string, body?: unknown) =>
    apiRequest<T>(path, { method: "PUT", body }),

  patch: <T>(path: string, body?: unknown) =>
    apiRequest<T>(path, { method: "PATCH", body }),

  delete: <T>(path: string, body?: unknown) =>
    apiRequest<T>(path, { method: "DELETE", body }),
};
