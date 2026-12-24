// The window's own HTTP side of an upload, with a faked XMLHttpRequest and fetch.
// .tsx so vitest runs it: api-client loads the text catalogs, which node --test cannot.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NetworkError, primeApiBase } from "./api-client";
import { t } from "./i18n";
import { sessionLoss } from "./session-loss";
import { uploadFileInParts } from "./upload-in-parts";
import { uploadTransport } from "./upload-transport";

interface Answer {
  status: number; body: string; headers?: Record<string, string>;
  /** The line breaks after this many bytes of the file, before any answer. */
  brokenAfter?: number;
}
interface Sent { method: string; url: string; headers: Record<string, string>; withCredentials: boolean; body: Blob }

let answers: Answer[] = [];
let sent: Sent[] = [];
const track = vi.fn();
const fetchMock = vi.fn();

class FakeXhr {
  upload: { onprogress: ((e: unknown) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onloadend: (() => void) | null = null;
  withCredentials = false;
  status = 0;
  responseText = "";
  private request = { method: "", url: "", headers: {} as Record<string, string> };
  private received: Record<string, string> = {};

  open(method: string, url: string): void { this.request = { method, url, headers: {} }; }
  setRequestHeader(name: string, value: string): void { this.request.headers[name] = value; }
  getResponseHeader(name: string): string | null { return this.received[name.toLowerCase()] ?? null; }
  send(body: Blob): void {
    sent.push({ ...this.request, withCredentials: this.withCredentials, body });
    const answer = answers.shift()!;
    queueMicrotask(() => {
      if (answer.brokenAfter !== undefined) {
        this.upload.onprogress?.({ lengthComputable: true, loaded: answer.brokenAfter, total: body.size });
        this.onerror?.();
        this.onloadend?.();
        return;
      }
      this.status = answer.status;
      this.responseText = answer.body;
      this.received = Object.fromEntries(Object.entries(answer.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
      this.onload?.();
      this.onloadend?.();
    });
  }
}

const stored: Answer = {
  status: 201,
  body: JSON.stringify({ ok: true, file: { id: "f1", version: 1 } }),
  headers: { "X-Dosya-Upload": "one-shot" },
};
const small = (extra = {}) => ({
  file: new Blob(["hello"]), fileName: "a&b.txt", mimeType: "text/plain", workspaceId: "ws", folderId: null, ...extra,
});

beforeEach(async () => {
  answers = [];
  sent = [];
  track.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
  vi.stubGlobal("fetch", fetchMock);
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    getApiBase: async () => "https://api.test",
    analytics: { track },
  };
  await primeApiBase();
});
afterEach(() => vi.unstubAllGlobals());

describe("the window's upload transport", () => {
  it("sends a small file as one PUT with the session cookie, and still counts a start and an upload", async () => {
    answers = [stored];
    expect(await uploadFileInParts(small(), uploadTransport)).toEqual({ fileId: "f1", version: 1 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      method: "PUT",
      url: "https://api.test/api/upload/file?workspace_id=ws&file_name=a%26b.txt",
      withCredentials: true,
      headers: { "Content-Type": "text/plain", "X-Dosya-Idempotency-Key": expect.stringMatching(/^[0-9a-f-]{36}$/) },
    });
    expect(sent[0].body.size).toBe(5);
    expect(track.mock.calls.map((c) => c[0])).toEqual(["upload_start", "file_upload"]);
  });

  it("counts one start for a larger file, whose init call stands for it", async () => {
    fetchMock.mockResolvedValue(Response.json({ ok: true, session_id: "s1", upload_url: "/api/upload/s1", resumable: null }));
    answers = [stored];
    await uploadFileInParts(small({ file: new Blob([new Uint8Array(8 * 1024 * 1024 + 1)]) }), uploadTransport);
    expect(sent.map((s) => s.url)).toEqual(["https://api.test/api/upload/s1"]);
    expect(track.mock.calls.map((c) => c[0])).toEqual(["upload_start", "file_upload"]);
  });

  it("hands over the two headers the one-request upload decides by", async () => {
    answers = [
      { status: 409, body: '{"ok":false,"error":"x"}', headers: { "X-Dosya-Upload": "one-shot", "Retry-After": "5" } },
      { status: 404, body: "<html>" },
    ];
    const put = () => uploadTransport.put({ path: "/api/upload/file?x=1", body: new Blob([]) });
    expect(await put()).toEqual({ status: 409, data: { ok: false, error: "x" }, marker: "one-shot", retryAfter: "5" });
    expect(await put()).toEqual({ status: 404, data: {}, marker: null, retryAfter: null });
  });

  it("keeps the version the server holds when init refuses with a conflict", async () => {
    fetchMock.mockResolvedValue(Response.json({ ok: false, error: "version_conflict", current_version: 9 }, { status: 409 }));
    expect(await uploadTransport.init({})).toMatchObject({ ok: false, error: "version_conflict", current_version: 9 });
  });

  it("waits when init or the last step of a larger file meets the rate limit", async () => {
    const limited = () => Response.json({ ok: false, error: "Too many requests" }, { status: 429, headers: { "Retry-After": "40" } });
    fetchMock
      .mockResolvedValueOnce(limited())
      .mockResolvedValueOnce(Response.json({
        ok: true, session_id: "s1",
        resumable: { part_size: 8 * 1024 * 1024, total_parts: 2, part_upload_url: "/api/upload/s1/part", complete_url: "/api/upload/s1/complete" },
      }))
      .mockResolvedValueOnce(limited())
      .mockResolvedValueOnce(Response.json({ ok: true, file: { id: "f2", version: 1 } }));
    answers = [{ status: 200, body: '{"ok":true}' }, { status: 200, body: '{"ok":true}' }];
    const waits: number[] = [];
    const out = await uploadFileInParts(
      small({ file: new Blob([new Uint8Array(8 * 1024 * 1024 + 1)]) }),
      { ...uploadTransport, sleep: async (ms) => { waits.push(ms); } },
    );
    expect(out).toEqual({ fileId: "f2", version: 1 });
    expect(waits).toEqual([5000, 5000]);
    expect(sent).toHaveLength(2);
    expect(track.mock.calls.map((c) => c[0])).toEqual(["upload_start", "file_upload"]);
  });

  it("says that a security check blocked the upload, which init said before", async () => {
    answers = [{ status: 403, body: "<html>", headers: { "cf-mitigated": "challenge" } }];
    await expect(uploadFileInParts(small(), uploadTransport)).rejects.toThrow(t("common.error.ourSecurityCheckBlockedThisRequest"));
    expect(sent).toHaveLength(1);
  });

  it("says that dosya cannot be reached when the file could not even start, which init said before", async () => {
    const broken = (brokenAfter: number): Answer => ({ status: 0, body: "", brokenAfter });
    const upload = () => uploadFileInParts(small(), { ...uploadTransport, sleep: async () => {} });

    answers = [broken(0), broken(0), broken(0)];
    const offline = await upload().catch((err: unknown) => err);
    expect(offline).toBeInstanceOf(NetworkError);
    expect((offline as Error).message).toBe(t("common.error.couldNotReachDosyaCheckYourConnectionAndTryAgain"));
    expect(sent).toHaveLength(3);

    answers = [broken(3), broken(3), broken(3)];
    await expect(upload()).rejects.toThrow(t("common.error.networkError"));
  });

  it("tells the app when the session has ended", async () => {
    const lost = vi.fn();
    const off = sessionLoss.subscribe(lost);
    answers = [{ status: 401, body: '{"ok":false,"error":"Not authenticated"}', headers: { "X-Dosya-Upload": "one-shot" } }];
    await expect(uploadFileInParts(small(), uploadTransport)).rejects.toThrow("Not authenticated");
    off();
    expect(lost).toHaveBeenCalledTimes(1);
  });
});
