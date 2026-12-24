/**
 * A small file in ONE request: PUT /api/upload/file with the file as the body.
 * It does what POST /api/upload/init and PUT /api/upload/{session} do
 * together, one round trip instead of two.
 *
 * The rules of that route live here once, because two parts of this app upload
 * by it: the sync client (remote-client.ts, streams from disk) and the
 * window's own uploads (renderer/lib/upload-in-parts.ts, sends a Blob). Pure
 * and import-free, so both bundles and `node --test` load it.
 */

/**
 * The largest file that goes up this way, 0 bytes included. A refusal (no
 * space, no permission, signed out) reaches the client only after the whole
 * body was sent. For a small file that costs nothing; for 40 MB on a phone
 * line it costs a minute, and init would have said no at once. So everything
 * larger asks init first, as before.
 */
export const ONE_SHOT_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Names one upload with a UUID v4. A repeat under the same key is answered
 * with the file the first try stored, instead of storing it a second time.
 */
export const IDEMPOTENCY_HEADER = "X-Dosya-Idempotency-Key";

/**
 * On every answer of the route, refusals included. A 404 without it comes from
 * a server that has no such route; a 404 with it is the route's own answer.
 */
export const ONE_SHOT_MARKER_HEADER = "X-Dosya-Upload";

export interface OneShotTarget {
  workspaceId: string;
  fileName: string;
  folderId?: string | null;
  /** The file this upload replaces, when it is a new version of one. */
  fileId?: string | null;
  /** The version it replaces; 0 = the name must be free. */
  expectedVersion?: number | null;
}

/**
 * The address of one upload. The body is the file, so what init takes as JSON
 * travels in the query. What is not known is left out: "null" would be read as
 * an id.
 */
export function oneShotPath(target: OneShotTarget): string {
  const query = new URLSearchParams({ workspace_id: target.workspaceId, file_name: target.fileName });
  if (target.folderId) query.set("folder_id", target.folderId);
  if (target.fileId) query.set("file_id", target.fileId);
  if (typeof target.expectedVersion === "number") query.set("expected_version", String(target.expectedVersion));
  return `/api/upload/file?${query}`;
}

/** What came back for one try. */
export interface OneShotAnswer {
  status: number;
  /** The JSON body, whatever is in it. */
  data: any;
  /** The answer's ONE_SHOT_MARKER_HEADER, when it has one. */
  marker?: string | null;
  /** The answer's Retry-After, when it has one. */
  retryAfter?: string | null;
}

export type OneShotVerdict =
  /** This try stored the file, or an earlier one had and this is its answer. */
  | "stored"
  /** An earlier try under this key is still running: wait as told. */
  | "busy"
  /** This key belongs to another file: only a new key helps. */
  | "new-key"
  /** This server does not take the file in one request: init, then the bytes. */
  | "two-step"
  /** Nothing certain came back: send it again under the same key. */
  | "repeat"
  /** Final, with the same sentence and code as init or the PUT would give. */
  | "refused";

export function judgeOneShot({ status, data, marker, retryAfter }: OneShotAnswer): OneShotVerdict {
  if (status >= 200 && status < 300) {
    if (data?.ok === false) return "refused";
    return typeof data?.file?.id === "string" && data.file.id ? "stored" : "repeat";
  }
  if (status === 409) {
    if (data?.code === "idempotency_key_reused") return "new-key";
    const running = retryAfter != null && !data?.code && data?.error !== "version_conflict";
    return running ? "busy" : "refused";
  }
  if (status === 413 && data?.code === "upload_one_shot_too_large") return "two-step";
  if ((status === 404 || status === 405) && !marker) return "two-step";
  // A switch that pauses this app, not an outage: no repeat can help.
  if (status === 503 && data?.code === "surface_disabled") return "refused";
  return status >= 400 && status < 500 ? "refused" : "repeat";
}

/** How a caller sends one try and paces the repeats. */
export interface OneShotSteps<A extends OneShotAnswer> {
  /** Send the file once under `key`. Rejects when no answer arrived. */
  send(key: string): Promise<A>;
  /** A real UUID v4 in lower case, another one every time. */
  newKey(): string;
  /** Milliseconds to wait after the failed try number `failures`; null = give up. */
  wait(failures: number): number | null;
  sleep(ms: number): Promise<void>;
  /** True for an error that no repeat can help (cancelled, signed out). */
  isFinal(err: unknown): boolean;
}

export interface OneShotSent<A extends OneShotAnswer> {
  /** True: the server holds the file. False: `answer` is its last word. */
  stored: boolean;
  answer: A;
  /**
   * An earlier try ended without a clear answer, so the server may hold the
   * file although this answer refuses it: a version conflict can then be about
   * our own first try.
   */
  unsure: boolean;
}

/** Waits for one running try before the upload gets a new key. */
const BUSY_WAITS = 2;
/** Keys one upload may use up, the first one included. */
const MAX_KEYS = 3;
/** What the server sends with "still running"; used when its value cannot be read. */
const BUSY_WAIT_MS = 5_000;

/** Retry-After is a number of seconds or a date. */
function retryAfterMs(raw: string | null | undefined): number {
  const text = (raw ?? "").trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isNaN(at) ? BUSY_WAIT_MS : Math.max(0, at - Date.now());
}

/**
 * Send a file in one request until the server has said its last word. Null:
 * this server wants the two steps instead.
 *
 * All repeats of one upload carry the same key, so a try whose answer was lost
 * is answered again and never stored twice. A new key is taken only where the
 * old one cannot serve any more. That has a limit of its own, apart from the
 * caller's waits: a short outage uses those up and can leave the first try
 * running on the server for minutes, and then only a new key gets through.
 */
export async function sendOneShot<A extends OneShotAnswer>(steps: OneShotSteps<A>): Promise<OneShotSent<A> | null> {
  let key = steps.newKey();
  let keys = 1;
  let failures = 0;
  let busy = 0;
  let unsure = false;
  for (;;) {
    let answer: A;
    try {
      answer = await steps.send(key);
    } catch (err) {
      const ms = steps.isFinal(err) ? null : steps.wait(++failures);
      if (ms === null) throw err;
      unsure = true;
      await steps.sleep(ms);
      continue;
    }

    const verdict = judgeOneShot(answer);
    if (verdict === "two-step") return null;
    if (verdict === "stored" || verdict === "refused") return { stored: verdict === "stored", answer, unsure };

    if (verdict !== "new-key") unsure = true;
    if (verdict === "busy" && busy < BUSY_WAITS) {
      busy++;
      await steps.sleep(retryAfterMs(answer.retryAfter));
      continue;
    }
    if (verdict === "repeat") {
      const ms = steps.wait(++failures);
      if (ms === null) return { stored: false, answer, unsure };
      await steps.sleep(ms);
    } else {
      if (keys === MAX_KEYS) return { stored: false, answer, unsure };
      keys++;
      key = steps.newKey();
      busy = 0;
    }
  }
}
