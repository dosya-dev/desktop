// apps/desktop/src/renderer/lib/upload-in-parts.test.ts
//
// The renderer's manual upload flows (Upload page, file browser drag-drop,
// "upload new version") used to send the whole file as ONE request body.
// Cloudflare refuses any body over 100 MB at the edge, before the API runs,
// so every large upload died with a bare "Network error". These tests pin
// the replacement: small files stay a single PUT (up to 8 MB without asking
// init first), large files go through the server's resumable part API the
// same way the sync engine does.
//
// node --test resolves imports literally: the ".ts" extension is required.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  uploadFileInParts,
  isUploadCancelled,
  cancelledError,
  UploadVersionConflictError,
  PART_CONCURRENCY,
  PART_ATTEMPTS,
  type HttpResult,
  type Transport,
  type InitResponse,
  type PutOptions,
} from "./upload-in-parts.ts";

type PutCall = { path: string; bytes: Uint8Array; headers: Record<string, string> };
type PostCall = { path: string; headers: Record<string, string> };

const MB = 1024 * 1024;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** The route's own answers carry this; a server without the route does not. */
const MARKER = "one-shot";

interface FakeOptions {
  init?: Partial<InitResponse>;
  /** Decide each PUT's outcome; default is a 200 with the stored file. */
  onPut?: (call: PutCall, attempt: number) => Promise<HttpResult> | HttpResult;
  onPost?: (call: PostCall, attempt: number) => HttpResult;
  /** Awaited before each PUT resolves - lets a test hold parts in flight. */
  gate?: (call: PutCall) => Promise<void>;
}

function fakeTransport(opts: FakeOptions = {}) {
  const inits: Record<string, unknown>[] = [];
  const puts: PutCall[] = [];
  const posts: PostCall[] = [];
  const waits: number[] = [];
  const finished: [number, boolean][] = [];
  const attempts = new Map<string, number>();
  const count = (path: string) => {
    const n = (attempts.get(path) ?? 0) + 1;
    attempts.set(path, n);
    return n;
  };
  const transport: Transport = {
    async init(body) {
      inits.push(body);
      return {
        ok: true,
        session_id: "s1",
        upload_url: "/api/upload/s1",
        resumable: null,
        ...opts.init,
      } as InitResponse;
    },
    async put(p: PutOptions) {
      const bytes = new Uint8Array(await p.body.arrayBuffer());
      const call = { path: p.path, bytes, headers: p.headers ?? {} };
      puts.push(call);
      const n = count(p.path);
      if (opts.gate) await opts.gate(call);
      p.onProgress?.(bytes.length);
      return opts.onPut ? await opts.onPut(call, n) : stored(200, `e${n}`);
    },
    async post(path, headers) {
      const call = { path, headers: headers ?? {} };
      posts.push(call);
      return opts.onPost?.(call, count(path)) ?? { status: 200, data: { ok: true, file: { id: "f-complete", version: 2 } } };
    },
    async sleep(ms) { waits.push(ms); },
    done(bytes, inOneRequest) { finished.push([bytes, inOneRequest]); },
  };
  return { transport, inits, puts, posts, waits, finished };
}

const stored = (status = 201, id = "f-single", version = 1): HttpResult => ({ status, data: { ok: true, file: { id, version } }, marker: MARKER });
const refused = (status: number, data: unknown): HttpResult => ({ status, data, marker: MARKER });

function blobOf(size: number): Blob {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = i % 251;
  return new Blob([bytes]);
}

/** Just over the one-request limit: three parts of 4 MB, 4 MB and 10 bytes. */
const LARGE = 8 * MB + 10;
const resumable3 = {
  resumable: {
    part_size: 4 * MB,
    total_parts: 3,
    part_upload_url: "/api/upload/s1/part",
    complete_url: "/api/upload/s1/complete",
    status_url: "/api/upload/s1/status",
  },
};

function request(file: Blob, extra: Partial<Parameters<typeof uploadFileInParts>[0]> = {}) {
  return {
    file,
    fileName: "big.bin",
    mimeType: "application/octet-stream",
    workspaceId: "ws1",
    folderId: null,
    lastModifiedMs: 1_700_000_000_000,
    ...extra,
  };
}

const target = (call: PutCall) => new URL(call.path, "https://api.test");
const query = (call: PutCall) => Object.fromEntries(target(call).searchParams);
const keyOf = (call: PutCall) => call.headers["X-Dosya-Idempotency-Key"];
const tick = () => new Promise<void>((r) => setTimeout(r, 0));
/** Waits for something the upload does by itself; fails instead of hanging when it never does. */
async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    if (check()) return;
    await tick();
  }
  assert.fail(`never happened: ${what}`);
}

describe("a small file in one request", () => {
  for (const size of [0, 10, 8 * MB]) {
    it(`sends ${size} bytes as one PUT, without asking init first`, async () => {
      const { transport, inits, puts, posts, finished } = fakeTransport({ onPut: () => stored(201, "f-single", 3) });
      const out = await uploadFileInParts(request(blobOf(size), { folderId: "fold", mimeType: "image/png" }), transport);

      assert.deepEqual(inits, []);
      assert.deepEqual(posts, []);
      assert.equal(puts.length, 1);
      assert.equal(target(puts[0]).pathname, "/api/upload/file");
      assert.deepEqual(query(puts[0]), { workspace_id: "ws1", file_name: "big.bin", folder_id: "fold" });
      assert.equal(puts[0].bytes.length, size);
      assert.equal(puts[0].headers["Content-Type"], "image/png");
      assert.equal(puts[0].headers["X-Dosya-Source-Mtime"], "1700000000");
      assert.match(keyOf(puts[0]), UUID_V4);
      assert.deepEqual(out, { fileId: "f-single", version: 3 });
      assert.deepEqual(finished, [[size, true]]);
    });
  }

  it("asks init first for one byte more", async () => {
    const { transport, inits, puts, finished } = fakeTransport({ onPut: () => stored(201, "f-session") });
    const out = await uploadFileInParts(request(blobOf(8 * MB + 1)), transport);
    assert.equal(inits.length, 1);
    assert.deepEqual(puts.map((p) => p.path), ["/api/upload/s1"]);
    assert.equal(out.fileId, "f-session");
    assert.deepEqual(finished, [[8 * MB + 1, false]]);
  });

  it("keeps every name exactly", async () => {
    for (const fileName of ["a&b=c.txt", "1+1 = 2.txt", "#1 100%.txt", "cafe\u0301.txt", "caf\u00e9.txt", "\u{1F469}\u200d\u{1F467}.jpg"]) {
      const { transport, puts } = fakeTransport();
      await uploadFileInParts(request(blobOf(3), { fileName }), transport);
      assert.equal(query(puts[0]).file_name, fileName);
    }
  });

  it("names the replaced file and no folder for a new version, so it stays in its folder", async () => {
    const { transport, puts } = fakeTransport();
    await uploadFileInParts(request(blobOf(3), { folderId: undefined, fileId: "f-old" }), transport);
    assert.deepEqual(query(puts[0]), { workspace_id: "ws1", file_name: "big.bin", file_id: "f-old" });
  });

  it("stores the file once when the first answer is lost: the same key again", async () => {
    const files = new Map<string, HttpResult>();
    const { transport, puts, waits } = fakeTransport({
      onPut: (call, attempt) => {
        const earlier = files.get(keyOf(call));
        if (earlier) return { ...earlier, status: 200 };
        files.set(keyOf(call), stored(201, `f${files.size + 1}`));
        if (attempt === 1) throw new Error("Network error");
        return files.get(keyOf(call))!;
      },
    });
    const out = await uploadFileInParts(request(blobOf(10)), transport);
    assert.equal(files.size, 1);
    assert.equal(puts.length, 2);
    assert.equal(keyOf(puts[0]), keyOf(puts[1]));
    assert.equal(out.fileId, "f1");
    assert.deepEqual(waits, [1000]);
  });

  it("sends the same bytes on every try, also when the file changes in between", async () => {
    // A file handed over from File Explorer is read from disk by every slice().
    let reads = 0;
    const file = { size: 3, slice: async () => new Blob([new Uint8Array([++reads, 0, 0])]) };
    const { transport, puts } = fakeTransport({
      onPut: (_call, attempt) => {
        if (attempt === 1) throw new Error("Network error");
        return stored(200);
      },
    });
    await uploadFileInParts({ ...request(blobOf(3)), file }, transport);
    assert.equal(puts.length, 2);
    assert.deepEqual(puts[1].bytes, puts[0].bytes);
  });

  it("gives every file its own key", async () => {
    const { transport, puts } = fakeTransport();
    await uploadFileInParts(request(blobOf(1)), transport);
    await uploadFileInParts(request(blobOf(1)), transport);
    assert.notEqual(keyOf(puts[0]), keyOf(puts[1]));
  });

  it("repeats a server error with the waits it always had, then says what the server said", async () => {
    const { transport, inits, puts, waits } = fakeTransport({ onPut: () => refused(500, { ok: false, error: "Could not start the upload" }) });
    await assert.rejects(uploadFileInParts(request(blobOf(10)), transport), /Could not start the upload/);
    assert.equal(puts.length, PART_ATTEMPTS);
    assert.equal(new Set(puts.map(keyOf)).size, 1);
    assert.deepEqual(waits, [1000, 3000]);
    assert.deepEqual(inits, []);
  });

  it("waits for a first try that is still running, then takes a new key", async () => {
    const running: HttpResult = { ...refused(409, { ok: false, error: "in progress" }), retryAfter: "5" };
    const { transport, puts, waits } = fakeTransport({ onPut: (_call, attempt) => (attempt <= 3 ? running : stored()) });
    const out = await uploadFileInParts(request(blobOf(10)), transport);
    const keys = puts.map(keyOf);
    assert.equal(keys.length, 4);
    assert.equal(new Set(keys.slice(0, 3)).size, 1);
    assert.notEqual(keys[3], keys[0]);
    assert.match(keys[3], UUID_V4);
    assert.deepEqual(waits, [5000, 5000]);
    assert.equal(out.fileId, "f-single");
  });

  it("turns a refusal into the server's sentence: one PUT, and never the slow way", async () => {
    for (const [status, data] of [
      [413, { ok: false, error: "quota exceeded" }],
      [400, { ok: false, error: "Too many uploads in progress", error_code: "concurrent_upload_limit" }],
      [401, { ok: false, error: "Not authenticated" }],
      [403, { ok: false, error: "You don't have permission to upload" }],
      [404, { ok: false, error: "Folder not found" }],
      [429, { ok: false, error: "Too many requests" }],
    ] as const) {
      const { transport, inits, puts, finished } = fakeTransport({ onPut: () => refused(status, data) });
      await assert.rejects(uploadFileInParts(request(blobOf(10)), transport), (err: Error) => err.message === data.error);
      assert.equal(puts.length, 1, data.error);
      assert.deepEqual(inits, [], data.error);
      assert.deepEqual(finished, [], data.error);
    }
  });

  it("goes the two-step way once when this server wants it", async () => {
    for (const [status, data, marker] of [
      [413, { ok: false, error: "x", code: "upload_one_shot_too_large" }, MARKER],
      [404, { ok: false, error: "Not found" }, null],
      [405, {}, null],
    ] as const) {
      const { transport, inits, puts, finished } = fakeTransport({
        onPut: (call) => (call.path === "/api/upload/s1" ? stored(201, "f-session") : { status, data, marker }),
      });
      const out = await uploadFileInParts(request(blobOf(10)), transport);
      assert.deepEqual(puts.map((p) => target(p).pathname), ["/api/upload/file", "/api/upload/s1"]);
      assert.equal(inits.length, 1);
      assert.equal(out.fileId, "f-session");
      assert.deepEqual(finished, [[10, false]]);
    }
  });

  it("does not repeat a cancelled upload", async () => {
    const { transport, puts } = fakeTransport({ onPut: () => { throw cancelledError(); } });
    await assert.rejects(uploadFileInParts(request(blobOf(10)), transport), isUploadCancelled);
    assert.equal(puts.length, 1);
  });

  it("sends nothing when it is cancelled while the file is still being read", async () => {
    const controller = new AbortController();
    const file = { size: 3, slice: async () => { controller.abort(); return new Blob([new Uint8Array(3)]); } };
    const { transport, puts } = fakeTransport();
    await assert.rejects(uploadFileInParts({ ...request(blobOf(3), { signal: controller.signal }), file }, transport), isUploadCancelled);
    assert.deepEqual(puts, []);
  });

  it("ends the running request when it is cancelled", async () => {
    const controller = new AbortController();
    const { transport } = fakeTransport();
    let running = false;
    // Like the real one: only its signal ends a request that gets no answer.
    transport.put = (p) => new Promise((_resolve, reject) => {
      running = true;
      p.signal?.addEventListener("abort", () => reject(cancelledError()));
    });
    let end: unknown;
    uploadFileInParts(request(blobOf(10), { signal: controller.signal }), transport).catch((err) => { end = err; });
    await until(() => running, "the request is on its way");
    controller.abort();
    await until(() => end !== undefined, "the upload ends");
    assert.ok(isUploadCancelled(end));
  });

  it("ends at once when it is cancelled while it waits for the next try", async () => {
    const controller = new AbortController();
    const { transport, puts } = fakeTransport({ onPut: () => { throw new Error("Network error"); } });
    transport.sleep = () => new Promise(() => {}); // would never end by itself
    const done = uploadFileInParts(request(blobOf(10), { signal: controller.signal }), transport);
    await tick();
    await tick();
    controller.abort();
    await assert.rejects(done, isUploadCancelled);
    assert.equal(puts.length, 1);
  });

  it("shows progress that never runs backwards, up to the size", async () => {
    const seen: number[] = [];
    let attempt = 0;
    const { transport } = fakeTransport();
    transport.put = async (p) => {
      attempt++;
      for (const loaded of attempt === 1 ? [4, 8] : [2, 6, 10]) p.onProgress?.(loaded);
      if (attempt === 1) throw new Error("Network error");
      return stored();
    };
    await uploadFileInParts(request(blobOf(10), { onProgress: (b) => seen.push(b) }), transport);
    assert.deepEqual(seen, [4, 8, 8, 8, 10, 10]);
  });

  it("does not run progress back when it goes the two-step way after all", async () => {
    const seen: number[] = [];
    const { transport } = fakeTransport();
    transport.put = async (p) => {
      for (const loaded of [5, 10]) p.onProgress?.(loaded);
      return p.path === "/api/upload/s1" ? stored() : { status: 404, data: {}, marker: null };
    };
    await uploadFileInParts(request(blobOf(10), { onProgress: (b) => seen.push(b) }), transport);
    assert.deepEqual(seen, [5, 10, 10, 10, 10]);
  });
});

describe("the server's rate limit", () => {
  // Its refusal comes from in front of the route, so it carries no marker.
  const limited = (seconds: string): HttpResult => ({ status: 429, data: { ok: false, error: "Too many requests" }, marker: null, retryAfter: seconds });

  it("waits and sends the small file again under its key", async () => {
    const { transport, inits, puts, waits } = fakeTransport({
      onPut: (_call, attempt) => (attempt === 1 ? limited("60") : attempt === 2 ? limited("3") : stored()),
    });
    const out = await uploadFileInParts(request(blobOf(10)), transport);
    assert.equal(out.fileId, "f-single");
    assert.deepEqual(waits, [5000, 3000]);
    assert.equal(puts.length, 3);
    assert.equal(new Set(puts.map(keyOf)).size, 1);
    assert.deepEqual(inits, []);
  });

  it("waits with init and with the last step of a larger file in the same folder", async () => {
    const { transport, inits, puts, posts, waits } = fakeTransport({
      init: resumable3,
      onPost: (_call, attempt) => (attempt === 1 ? limited("40") : { status: 200, data: { ok: true, file: { id: "f-complete", version: 1 } } }),
    });
    const init = transport.init;
    let asked = 0;
    transport.init = async (body) => (++asked === 1 ? { ok: false, error: "Too many requests", status: 429, retryAfter: "40" } : init(body));
    const out = await uploadFileInParts(request(blobOf(LARGE)), transport);
    assert.equal(out.fileId, "f-complete");
    assert.deepEqual(waits, [5000, 5000]);
    assert.equal(asked, 2);
    assert.equal(inits.length, 1);
    assert.equal(puts.length, 3, "no part goes up twice");
    assert.equal(posts.length, 2);
  });

  it("tells the person after two minutes", async () => {
    const { transport, puts, waits } = fakeTransport({ onPut: () => limited("60") });
    await assert.rejects(uploadFileInParts(request(blobOf(10)), transport), /Too many requests/);
    assert.equal(waits.reduce((sum, ms) => sum + ms, 0), 120_000);
    assert.equal(puts.length, 25);
  });

  it("tells the person at once about a limit that lasts longer", async () => {
    for (const seconds of ["61", "86400", "0", "soon"]) {
      const { transport, puts, waits } = fakeTransport({ onPut: () => limited(seconds) });
      await assert.rejects(uploadFileInParts(request(blobOf(10)), transport), /Too many requests/);
      assert.equal(puts.length, 1, seconds);
      assert.deepEqual(waits, [], seconds);
    }
  });

  it("ends at once when it is cancelled while it waits", async () => {
    const controller = new AbortController();
    const { transport, puts } = fakeTransport({ onPut: () => limited("60") });
    let waiting = false;
    transport.sleep = () => { waiting = true; return new Promise(() => {}); }; // would never end by itself
    const done = uploadFileInParts(request(blobOf(10), { signal: controller.signal }), transport);
    done.catch(() => {});
    await until(() => waiting, "the wait for the rate limit");
    controller.abort();
    await assert.rejects(done, isUploadCancelled);
    assert.equal(puts.length, 1);
  });
});

describe("the version an upload replaces", () => {
  const conflict = refused(409, { ok: false, error: "version_conflict", current_version: 4 });

  for (const version of [0, 7]) {
    it(`sends ${version} with a small file, in the query`, async () => {
      const { transport, puts } = fakeTransport();
      await uploadFileInParts(request(blobOf(1), { expectedVersion: version }), transport);
      assert.equal(query(puts[0]).expected_version, String(version));
    });
    it(`sends ${version} with a large file, in init`, async () => {
      const { transport, inits } = fakeTransport({ init: resumable3 });
      await uploadFileInParts(request(blobOf(LARGE), { expectedVersion: version }), transport);
      assert.equal(inits[0].expected_version, version);
    });
  }

  it("says nothing about a version when the caller does not", async () => {
    const small = fakeTransport();
    await uploadFileInParts(request(blobOf(1)), small.transport);
    assert.ok(!("expected_version" in query(small.puts[0])));
    const large = fakeTransport({ init: resumable3 });
    await uploadFileInParts(request(blobOf(LARGE)), large.transport);
    assert.ok(!("expected_version" in large.inits[0]));
  });

  const isConflict = (sentence: string, current: number | null) => (err: unknown) => {
    assert.ok(err instanceof UploadVersionConflictError);
    assert.equal(err.code, "version_conflict");
    assert.equal(err.currentVersion, current);
    assert.equal(err.message, sentence); // the text's key here: no translator is loaded
    return true;
  };
  const TAKEN = "files.error.aFileWithThisNameAlreadyExists";
  const CHANGED = "editor.description.thisFileChangedSinceYouOpenedIt";

  it("hands a conflict of a small file to the caller with the version the server holds, asked once", async () => {
    const { transport, puts, inits } = fakeTransport({ onPut: () => conflict });
    await assert.rejects(uploadFileInParts(request(blobOf(1), { expectedVersion: 0 }), transport), isConflict(TAKEN, 4));
    assert.equal(puts.length, 1);
    assert.deepEqual(inits, []);
  });

  it("does the same for init, which knows no status here", async () => {
    const { transport, puts } = fakeTransport({ init: { ok: false, error: "version_conflict", current_version: 9 } });
    await assert.rejects(uploadFileInParts(request(blobOf(LARGE), { fileId: "f", expectedVersion: 7 }), transport), isConflict(CHANGED, 9));
    assert.deepEqual(puts, []);
  });

  it("does the same for the bytes of a session", async () => {
    const { transport, puts } = fakeTransport({ onPut: () => conflict });
    await assert.rejects(uploadFileInParts(request(blobOf(LARGE), { expectedVersion: 7 }), transport), isConflict(CHANGED, 4));
    assert.equal(puts.length, 1);
  });

  it("does the same for the last step of a large file, without repeating it", async () => {
    const { transport, posts } = fakeTransport({ init: resumable3, onPost: () => refused(409, { ok: false, error: "version_conflict" }) });
    await assert.rejects(uploadFileInParts(request(blobOf(LARGE), { expectedVersion: 7 }), transport), isConflict(CHANGED, null));
    assert.equal(posts.length, 1);
  });
});

describe("uploadFileInParts", () => {
  it("splits a large file into parts and completes the session", async () => {
    const { transport, puts, posts, finished } = fakeTransport({ init: resumable3 });
    const file = blobOf(LARGE);
    const whole = new Uint8Array(await file.arrayBuffer());

    const out = await uploadFileInParts(request(file), transport);

    assert.deepEqual(
      puts.map((p) => p.path).sort(),
      ["/api/upload/s1/part/1", "/api/upload/s1/part/2", "/api/upload/s1/part/3"],
    );
    const byPath = new Map(puts.map((p) => [p.path, p.bytes]));
    assert.deepEqual(byPath.get("/api/upload/s1/part/1"), whole.slice(0, 4 * MB));
    assert.deepEqual(byPath.get("/api/upload/s1/part/2"), whole.slice(4 * MB, 8 * MB));
    assert.deepEqual(byPath.get("/api/upload/s1/part/3"), whole.slice(8 * MB));
    assert.equal(posts.length, 1);
    assert.equal(posts[0].path, "/api/upload/s1/complete");
    assert.equal(posts[0].headers["X-Dosya-Source-Mtime"], "1700000000");
    assert.deepEqual(out, { fileId: "f-complete", version: 2 });
    assert.deepEqual(finished, [[LARGE, false]]);
  });

  /** Nine parts of up to 1 MB: enough to see how wide the upload runs. */
  const resumable9 = { ...resumable3.resumable, part_size: MB, total_parts: 9 };
  const NINE = 8 * MB + 5;

  /** Lets the held parts go one by one until `total` have started and ended. */
  const drain = (started: () => number, release: Array<() => void>, total: number) => until(() => {
    release.shift()?.();
    return started() === total && release.length === 0;
  }, `${total} parts`);

  it("sends the first part alone, then fans out no wider than PART_CONCURRENCY", async () => {
    const started: string[] = [];
    let inFlight = 0;
    let peak = 0;
    let firstDone = false;
    let startedAfterFirst = 0;
    const release: Array<() => void> = [];
    const { transport } = fakeTransport({
      init: { resumable: resumable9 },
      gate: (call) => new Promise<void>((resolve) => {
        started.push(call.path);
        inFlight++;
        peak = Math.max(peak, inFlight);
        if (firstDone) startedAfterFirst++;
        else assert.equal(call.path, "/api/upload/s1/part/1", "no part may start before part 1 finished");
        release.push(() => {
          inFlight--;
          if (call.path.endsWith("/part/1")) firstDone = true;
          resolve();
        });
      }),
    });

    const done = uploadFileInParts(request(blobOf(NINE)), transport);
    await drain(() => started.length, release, 9);
    await done;

    assert.equal(started.length, 9);
    assert.equal(startedAfterFirst, 8);
    assert.ok(peak <= PART_CONCURRENCY, `peak ${peak} exceeded ${PART_CONCURRENCY}`);
  });

  it("sends part 1 with the others when the server has prepared the upload", async () => {
    let inFlight = 0;
    let peak = 0;
    let started = 0;
    const release: Array<() => void> = [];
    const { transport, posts } = fakeTransport({
      init: { resumable: { ...resumable9, parallel_parts: true } },
      gate: () => new Promise<void>((resolve) => {
        started++;
        inFlight++;
        peak = Math.max(peak, inFlight);
        release.push(() => { inFlight--; resolve(); });
      }),
    });
    const done = uploadFileInParts(request(blobOf(NINE)), transport);
    await until(() => started === PART_CONCURRENCY, "parts beside part 1");
    assert.equal(release.length, PART_CONCURRENCY, "nothing has been answered yet");
    await drain(() => started, release, 9);
    await done;
    assert.equal(peak, PART_CONCURRENCY);
    assert.equal(posts.length, 1);
  });

  it("runs the last two parts side by side", async () => {
    const started: string[] = [];
    let letGo!: () => void;
    const held = new Promise<void>((r) => { letGo = r; });
    const { transport } = fakeTransport({
      init: resumable3,
      gate: (call) => {
        started.push(call.path);
        return call.path.endsWith("/part/1") ? Promise.resolve() : held;
      },
    });
    const done = uploadFileInParts(request(blobOf(LARGE)), transport);
    await until(() => started.length === 3, "part 2 and part 3 under way together");
    letGo();
    await done;
  });

  it("fans out no wider than the transport's partConcurrency budget", async () => {
    let inFlight = 0;
    let peak = 0;
    const release: Array<() => void> = [];
    let started = 0;
    const { transport } = fakeTransport({
      init: { resumable: { ...resumable9, parallel_parts: true } },
      gate: () => new Promise<void>((resolve) => {
        started++;
        inFlight++;
        peak = Math.max(peak, inFlight);
        release.push(() => { inFlight--; resolve(); });
      }),
    });
    transport.partConcurrency = () => 1;
    const done = uploadFileInParts(request(blobOf(NINE)), transport);
    await drain(() => started, release, 9);
    await done;
    assert.equal(peak, 1);
  });

  it("retries a part that fails on the network and still completes", async () => {
    const { transport, puts, posts } = fakeTransport({
      init: resumable3,
      onPut: (call, attempt) => {
        if (call.path.endsWith("/part/2") && attempt === 1) throw new Error("Network error");
        return { status: 200, data: { ok: true } };
      },
    });

    await uploadFileInParts(request(blobOf(LARGE)), transport);

    assert.equal(puts.filter((p) => p.path.endsWith("/part/2")).length, 2);
    assert.equal(posts.length, 1);
  });

  it("gives up on a part after PART_ATTEMPTS and never completes the session", async () => {
    const { transport, puts, posts } = fakeTransport({
      init: resumable3,
      onPut: (call) => {
        if (call.path.endsWith("/part/3")) return { status: 500, data: { ok: false, error: "R2 hiccup" } };
        return { status: 200, data: { ok: true } };
      },
    });

    await assert.rejects(uploadFileInParts(request(blobOf(LARGE)), transport), /R2 hiccup/);

    assert.equal(puts.filter((p) => p.path.endsWith("/part/3")).length, PART_ATTEMPTS);
    assert.deepEqual(posts, []);
  });

  it("starts nothing new and repeats nothing once a part has failed for good", async () => {
    let letGo!: () => void;
    const held = new Promise<void>((r) => { letGo = r; });
    const { transport, puts, posts } = fakeTransport({
      init: { resumable: { ...resumable9, parallel_parts: true } },
      gate: (call) => (call.path.endsWith("/part/1") ? Promise.resolve() : held),
      onPut: (call) => (call.path.endsWith("/part/3")
        ? { status: 500, data: { ok: false, error: "a later failure" } }
        : call.path.endsWith("/part/1") ? { status: 500, data: { ok: false, error: "R2 hiccup" } } : { status: 200, data: { ok: true } }),
    });
    const done = uploadFileInParts(request(blobOf(NINE)), transport);
    await until(() => puts.filter((p) => p.path.endsWith("/part/1")).length === PART_ATTEMPTS, "the last try of part 1");
    await tick();
    letGo(); // parts 2 and 3 were running and end now
    await assert.rejects(done, /R2 hiccup/);
    assert.deepEqual(puts.map((p) => p.path.split("/").pop()).sort(), ["1", "1", "1", "2", "3"]);
    assert.deepEqual(posts, []);
  });

  it("does not send a part again that was waiting when another one failed for good", async () => {
    const sent: string[] = [];
    let wake!: () => void;
    let waits = 0;
    const { transport } = fakeTransport({ init: { resumable: resumable9 } });
    transport.sleep = () => (++waits === 1 ? new Promise<void>((r) => { wake = r; }) : Promise.resolve());
    transport.put = async (p) => {
      const n = p.path.split("/").pop()!;
      sent.push(n);
      if (n === "1") return { status: 200, data: { ok: true } };
      if (n === "2") throw new Error("Network error"); // its wait is the one that is held
      await until(() => waits > 0, "part 2 waits for its next try");
      return { status: 500, data: { ok: false, error: "R2 hiccup" } };
    };
    const done = uploadFileInParts(request(blobOf(NINE)), transport);
    done.catch(() => {});
    await until(() => sent.filter((n) => n === "3").length === PART_ATTEMPTS, "the last try of part 3");
    await tick();
    wake();
    await assert.rejects(done, /R2 hiccup/);
    assert.equal(sent.filter((n) => n === "2").length, 1);
  });

  it("stops sending parts once the signal aborts", async () => {
    const controller = new AbortController();
    const { transport, puts, posts } = fakeTransport({
      init: resumable3,
      onPut: (call) => {
        if (call.path.endsWith("/part/1")) controller.abort();
        return { status: 200, data: { ok: true } };
      },
    });

    await assert.rejects(
      uploadFileInParts(request(blobOf(LARGE), { signal: controller.signal }), transport),
      /Cancelled/,
    );

    assert.equal(puts.length, 1, "no further part after the abort");
    assert.deepEqual(posts, []);
  });

  it("reports cumulative progress that ends at the file size", async () => {
    const seen: number[] = [];
    const { transport } = fakeTransport({ init: resumable3 });

    await uploadFileInParts(request(blobOf(LARGE), { onProgress: (b) => seen.push(b) }), transport);

    assert.ok(seen.length > 0);
    for (let i = 1; i < seen.length; i++) assert.ok(seen[i] >= seen[i - 1], "progress never goes backwards");
    assert.equal(seen[seen.length - 1], LARGE);
  });

  it("does not run progress back when a part is sent again beside others", async () => {
    const seen: number[] = [];
    let secondTry!: () => void;
    const again = new Promise<void>((r) => { secondTry = r; });
    let tries = 0;
    const { transport } = fakeTransport({ init: { resumable: resumable9 } });
    transport.put = async (p) => {
      const n = Number(p.path.split("/").pop());
      if (n === 2 && ++tries === 1) { p.onProgress?.(0.75 * MB); throw new Error("Network error"); }
      if (n === 2) { secondTry(); await tick(); }
      // The others report their first bytes while this second try has sent none.
      if (n > 2) { await again; p.onProgress?.(10); }
      p.onProgress?.(p.body.size);
      return { status: 200, data: { ok: true } };
    };
    await uploadFileInParts(request(blobOf(NINE), { onProgress: (b) => seen.push(b) }), transport);
    assert.equal(tries, 2);
    for (let i = 1; i < seen.length; i++) assert.ok(seen[i] >= seen[i - 1], `went back at ${i}: ${seen.join(", ")}`);
    assert.equal(seen.at(-1), NINE);
  });

  it("leaves folder_id out of a new-version init so the file stays in its folder", async () => {
    const { transport, inits } = fakeTransport();

    await uploadFileInParts(request(blobOf(LARGE), { folderId: undefined, fileId: "f-old" }), transport);

    assert.equal(inits.length, 1);
    assert.equal(inits[0].file_id, "f-old");
    assert.ok(!("folder_id" in inits[0]), "folder_id must be absent, not null");
  });

  it("surfaces the server's init refusal as the error message", async () => {
    const { transport, puts } = fakeTransport({ init: { ok: false, error: "File exceeds maximum size of 1 GB" } });

    await assert.rejects(uploadFileInParts(request(blobOf(LARGE)), transport), /File exceeds maximum size of 1 GB/);
    assert.deepEqual(puts, []);
  });

  it("turns the HTTP failure of a session's single PUT into the server's message without retrying", async () => {
    const { transport, puts } = fakeTransport({
      onPut: () => ({ status: 413, data: { ok: false, error: "quota exceeded" } }),
    });

    await assert.rejects(uploadFileInParts(request(blobOf(LARGE)), transport), /quota exceeded/);
    assert.equal(puts.length, 1);
  });
});
