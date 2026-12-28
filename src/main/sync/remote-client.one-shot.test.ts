// @vitest-environment node
//
// A file of up to 8 MB goes to the server in one request (PUT /api/upload/file)
// instead of init and then the bytes. What must not change with it: a torn or
// changed file is never taken for a clean upload, a version conflict reaches
// the engine as one, and a lost answer never stores the file twice.
//
// The server here is a real HTTP server that keeps the rules of the real
// route: a key it knows is answered with the stored file and 200.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { appendFile, mkdtemp, rm, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { MaintenanceError, RateLimitError, RemoteClient, UploadNotCleanError } from "./remote-client";
import { VersionConflictError, VersionTargetGoneError } from "./upload-metadata";
import { NULL_ENV } from "./env-provider";
import { setSyncDataDir } from "./config";

/** What the next reads of the file give instead of it, one entry per read; null = the file. */
const instead = vi.hoisted(() => [] as (null | (() => Readable))[]);
vi.mock("./source-pin", async (importOriginal) => {
  const real = await importOriginal<typeof import("./source-pin")>();
  const sourceReadStream: typeof real.sourceReadStream = (path, opts) => instead.shift()?.() ?? real.sourceReadStream(path, opts);
  return { ...real, sourceReadStream };
});

const MB = 1024 * 1024;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface Seen { method: string; url: URL; headers: IncomingMessage["headers"]; readonly body: Buffer }
type Handler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

const md5 = (b: Buffer | string) => createHash("md5").update(b).digest("hex");
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

describe("a small file in one request", () => {
  let dir: string;
  let server: Server;
  let base: string;
  /** Every request, in order, with the body that arrived. */
  let seen: Seen[];
  /** Files the route stored, by idempotency key. */
  let stored: Map<string, any>;
  /** What to do instead of the normal answer, one entry per one-request PUT. */
  let script: (Handler | "normal")[];
  /** How long the client waited between tries (the waits themselves are skipped). */
  let waits: number[];
  let cookie: string | null;
  let onCookie: (() => Promise<void>) | null;
  let integrity: any;
  const env = {
    ...NULL_ENV,
    getSessionCookies: async () => {
      await onCookie?.();
      return cookie ? [{ name: "dosya_session", value: cookie, domain: "127.0.0.1" }] : [];
    },
  } as any;

  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "Content-Type": "application/json", "X-Dosya-Upload": "one-shot", ...headers });
    res.end(JSON.stringify(body));
  };
  /** The same without the route's marker: a server that does not know it. */
  const foreign = (res: ServerResponse, status: number, body: string) => {
    res.writeHead(status, { "Content-Type": "text/html" });
    res.end(body);
  };
  const store = (key: string, url: URL, body: Buffer) => {
    const file = {
      id: url.searchParams.get("file_id") ?? `file_${stored.size + 1}`,
      name: url.searchParams.get("file_name"),
      version: Number(url.searchParams.get("expected_version") ?? 0) + 1,
      created_at: 1_700_000_123,
      size_bytes: body.length,
      content_hash: sha256(body),
      etag: md5(body),
    };
    stored.set(key, { ok: true, file });
    return { ok: true, file };
  };

  const oneShots = () => seen.filter((s) => s.url.pathname === "/api/upload/file");
  const keys = () => oneShots().map((s) => String(s.headers["x-dosya-idempotency-key"]));
  const paths = () => seen.map((s) => `${s.method} ${s.url.pathname}`);

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dosya-one-shot-"));
    setSyncDataDir(dir); // the device id lives beside the sync config
    seen = [];
    stored = new Map();
    script = [];
    instead.length = 0;
    waits = [];
    cookie = "v";
    onCookie = null;
    integrity = null;
    server = createServer((req, res) => {
      const url = new URL(req.url!, "http://x");
      const chunks: Buffer[] = [];
      const entry: Seen = { method: req.method!, url, headers: req.headers, get body() { return Buffer.concat(chunks); } };
      seen.push(entry);
      req.on("data", (c) => { chunks.push(c); });
      req.on("error", () => {});
      const step = url.pathname === "/api/upload/file" ? script.shift() ?? "normal" : "normal";
      if (step !== "normal") { void step(req, res); return; }
      req.on("end", () => {
        if (url.pathname === "/api/upload/init") return json(res, 201, { ok: true, session_id: "s1" });
        if (url.pathname === "/api/upload/s1") return json(res, 201, store("session", url, entry.body));
        if (url.pathname.startsWith("/api/files/")) return json(res, integrity ? 200 : 404, integrity ?? { ok: false });
        const key = String(req.headers["x-dosya-idempotency-key"]);
        const earlier = stored.get(key);
        if (earlier) return json(res, 200, earlier, { "X-Dosya-Idempotent-Replay": "true" });
        json(res, 201, store(key, url, entry.body));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    // Jitter off and the long waits skipped, but noted.
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) => {
      if ((ms ?? 0) >= 500) { waits.push(ms!); return realSetTimeout(fn, 0, ...args as []); }
      return realSetTimeout(fn, ms, ...args as []);
    }) as typeof setTimeout);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  });

  async function fileOf(content: Buffer | string, name = "a.txt"): Promise<string> {
    const path = join(dir, name);
    await writeFile(path, content);
    return path;
  }
  const readAll = (req: IncomingMessage) => new Promise<void>((r) => req.on("end", () => r()));

  // ── Which files, and what is sent ──

  it.each([["empty", 0], ["one byte", 1], ["8 MB exactly", 8 * MB]])("sends a file that is %s in one PUT with its length", async (_n, size) => {
    const content = Buffer.alloc(size, 7);
    const file = await fileOf(content);
    const r = await new RemoteClient(base, env).uploadFile(file, "ws", "fold", "auto");

    expect(paths()).toEqual(["PUT /api/upload/file"]);
    expect(seen[0].headers["content-length"]).toBe(String(size));
    expect(seen[0].headers["transfer-encoding"]).toBeUndefined();
    expect(seen[0].body.equals(content)).toBe(true);
    expect(r).toMatchObject({ fileId: "file_1", name: "a.txt", version: 1, updatedAt: 1_700_000_123, md5: md5(content) });
    expect(r.sourceStat?.size).toBe(size);
  });

  it("asks init first for one byte more", async () => {
    const file = await fileOf(Buffer.alloc(8 * MB + 1, 7));
    const r = await new RemoteClient(base, env).uploadFile(file, "ws", null, "auto");
    expect(paths()).toEqual(["POST /api/upload/init", "PUT /api/upload/s1"]);
    expect(r.version).toBe(1);
  });

  it.each([
    "a&b=c.txt", "1+1 = 2.txt", "#1 100%.txt", "caf\u00e9.txt", "cafe\u0301.txt",
    "\u{1F469}\u200d\u{1F467} family.jpg", "\u65e5\u672c\u8a9e.pdf",
  ])("keeps the name %s", async (name) => {
    const file = await fileOf("x", name);
    await new RemoteClient(base, env).uploadFile(file, "ws", null, "auto");
    expect(seen[0].url.searchParams.get("file_name")).toBe(name);
  });

  it("leaves out what a new file does not have", async () => {
    const file = await fileOf("x");
    await new RemoteClient(base, env).uploadFile(file, "ws", null, "auto", null, undefined, { expectedVersion: 3 });
    expect([...seen[0].url.searchParams.entries()]).toEqual([["workspace_id", "ws"], ["file_name", "a.txt"]]);
  });

  it("names the file and the version it replaces", async () => {
    const file = await fileOf("x");
    const r = await new RemoteClient(base, env).uploadFile(file, "ws", "fold", "auto", "f9", undefined, { expectedVersion: 3 });
    expect(Object.fromEntries(seen[0].url.searchParams)).toEqual({
      workspace_id: "ws", file_name: "a.txt", folder_id: "fold", file_id: "f9", expected_version: "3",
    });
    expect(r).toMatchObject({ fileId: "f9", version: 4 });
  });

  it("carries the session, the client, the file's own date and this computer's id, on the very first request", async () => {
    // A fresh module graph: nothing has loaded the device id yet.
    vi.resetModules();
    const fresh = await import("./remote-client");
    (await import("./config")).setSyncDataDir(dir);
    const file = await fileOf("x");
    await utimes(file, new Date(1_600_000_000_000), new Date(1_600_000_000_000));
    await new fresh.RemoteClient(base, env).uploadFile(file, "ws", null, "auto");
    expect(seen).toHaveLength(1);
    expect(seen[0].headers).toMatchObject({
      cookie: "dosya_session=v",
      "x-dosya-sync": "1",
      "x-dosya-client": "desktop",
      "x-dosya-source-mtime": "1600000000",
      "content-type": "application/octet-stream",
    });
    expect(String(seen[0].headers["x-dosya-device"])).toMatch(UUID_V4);
  });

  it("reads as fresh as the last answer, and passes its own on", async () => {
    const file = await fileOf("x");
    const client = new RemoteClient(base, env);
    script = [
      async (req, res) => { await readAll(req); json(res, 201, store("k", new URL(req.url!, base), Buffer.from("x")), { "X-D1-Bookmark": "b1" }); },
    ];
    await client.uploadFile(file, "ws", null, "auto");
    await client.uploadFile(file, "ws", null, "auto");
    await client.requestJson("/api/files/f1");
    expect(seen.map((s) => s.headers["x-d1-bookmark"])).toEqual([undefined, "b1", "b1"]);
  });

  // ── The key, and repeats ──

  it("gives every upload its own key, a real UUID in lower case", async () => {
    const file = await fileOf("x");
    const client = new RemoteClient(base, env);
    await client.uploadFile(file, "ws", null, "auto");
    await client.uploadFile(file, "ws", null, "auto");
    expect(keys()).toHaveLength(2);
    expect(keys()[0]).toMatch(UUID_V4);
    expect(keys()[1]).toMatch(UUID_V4);
    expect(keys()[0]).not.toBe(keys()[1]);
  });

  it("stores the file once when the answer to the first try is lost", async () => {
    const file = await fileOf("hello");
    script = [
      async (req, res) => {
        await readAll(req);
        store(String(req.headers["x-dosya-idempotency-key"]), new URL(req.url!, base), Buffer.from("hello"));
        res.destroy(); // stored, but nobody hears of it
      },
    ];
    const r = await new RemoteClient(base, env).uploadFile(file, "ws", null, "auto", "f9", undefined, { expectedVersion: 3 });
    expect(stored.size).toBe(1);
    expect(keys()).toHaveLength(2);
    expect(keys()[0]).toBe(keys()[1]);
    expect(r).toMatchObject({ fileId: "f9", version: 4, md5: md5("hello") });
    expect(waits).toEqual([1000]);
  });

  it("repeats a server error with the same key and the usual waits, then says what the server said", async () => {
    const file = await fileOf("hello");
    const broken: Handler = async (req, res) => { await readAll(req); json(res, 500, { ok: false, error: "Could not start the upload" }); };
    script = [broken, broken, broken, broken];
    await expect(new RemoteClient(base, env).uploadFile(file, "ws", null, "auto")).rejects.toThrow("Could not start the upload");
    expect(paths()).toEqual(Array(4).fill("PUT /api/upload/file"));
    expect(new Set(keys()).size).toBe(1);
    expect(waits).toEqual([1000, 3000, 8000]);
  });

  const running: Handler = async (req, res) => {
    await readAll(req);
    json(res, 409, { ok: false, error: "An upload with this idempotency key is in progress" }, { "Retry-After": "5" });
  };

  it("waits for a first try that is still running and takes its answer", async () => {
    const file = await fileOf("hello");
    script = [running, running];
    const r = await new RemoteClient(base, env).uploadFile(file, "ws", null, "auto");
    expect(new Set(keys()).size).toBe(1);
    expect(keys()).toHaveLength(3);
    expect(waits).toEqual([5000, 5000]);
    expect(r.fileId).toBe("file_1");
  });

  it("takes a new key when the first try is still running after two waits", async () => {
    const file = await fileOf("hello");
    script = [running, running, running];
    const r = await new RemoteClient(base, env).uploadFile(file, "ws", null, "auto");
    const [a, b, c, d] = keys();
    expect([b, c]).toEqual([a, a]);
    expect(d).toMatch(UUID_V4);
    expect(d).not.toBe(a);
    expect(waits).toEqual([5000, 5000]);
    expect(r.fileId).toBe("file_1");
  });

  it("takes a new key at once when the key belongs to another file", async () => {
    const file = await fileOf("hello");
    script = [async (req, res) => { await readAll(req); json(res, 409, { ok: false, error: "x", code: "idempotency_key_reused" }); }];
    await new RemoteClient(base, env).uploadFile(file, "ws", null, "auto");
    expect(keys()[0]).not.toBe(keys()[1]);
    expect(waits).toEqual([]);
  });

  // ── Refusals: the same errors as from init, and never the slow way ──

  const refuse = (status: number, body: unknown, headers?: Record<string, string>): Handler =>
    async (req, res) => { await readAll(req); json(res, status, body, headers); };

  it("raises a version conflict with the server's version, without asking anything else", async () => {
    const file = await fileOf("hello");
    script = [refuse(409, { ok: false, error: "version_conflict", current_version: 9 })];
    const err = await new RemoteClient(base, env).uploadFile(file, "ws", null, "auto", "f9", undefined, { expectedVersion: 3 }).catch((e) => e);
    expect(err).toBeInstanceOf(VersionConflictError);
    expect(err.currentVersion).toBe(9);
    expect(paths()).toEqual(["PUT /api/upload/file"]);
  });

  it.each([
    ["no space", 400, { ok: false, error: "Storage limit reached" }],
    ["too many uploads at once", 400, { ok: false, error: "Too many uploads in progress", error_code: "concurrent_upload_limit" }],
    ["no permission", 403, { ok: false, error: "You don't have permission to upload" }],
    ["the folder is gone", 404, { ok: false, error: "Folder not found" }],
    ["another upload won", 409, { ok: false, error: "Another upload of this file finished first; upload it again" }],
    ["too large for the plan", 413, { ok: false, error: "File exceeds maximum size of 1 MB" }],
  ])("%s: the server's sentence, asked once", async (_name, status, body) => {
    const file = await fileOf("hello");
    script = [refuse(status, body)];
    await expect(new RemoteClient(base, env).uploadFile(file, "ws", null, "auto")).rejects.toThrow(body.error);
    expect(paths()).toEqual(["PUT /api/upload/file"]);
    expect(waits).toEqual([]);
  });

  it("stops at a session that has ended", async () => {
    const file = await fileOf("hello");
    script = [refuse(401, { ok: false, error: "Not authenticated" })];
    await expect(new RemoteClient(base, env).uploadFile(file, "ws", null, "auto")).rejects.toThrow(/^SESSION_EXPIRED$/);
    expect(seen).toHaveLength(1);

    cookie = null; // signed out: nothing is sent at all
    await expect(new RemoteClient(base, env).uploadFile(file, "ws", null, "auto")).rejects.toThrow(/^SESSION_EXPIRED$/);
    expect(seen).toHaveLength(1);
  });

  it("hands a rate limit to the engine with the server's wait", async () => {
    const file = await fileOf("hello");
    script = [refuse(429, { ok: false, error: "Too many requests" }, { "Retry-After": "7" })];
    const err = await new RemoteClient(base, env).uploadFile(file, "ws", null, "auto").catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(err.retryAfterMs).toBe(7000);
    expect(seen).toHaveLength(1);
  });

  it("waits when the server's rate budget is used up, like every other request", async () => {
    const file = await fileOf("hello");
    const client = new RemoteClient(base, env);
    client.rateBudget = { remaining: 2, resetAt: Math.floor(Date.now() / 1000) + 30, limit: 300 };
    await client.uploadFile(file, "ws", null, "auto");
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(20_000);
  });

  it("knows a paused app from an outage", async () => {
    const file = await fileOf("hello");
    script = [refuse(503, { ok: false, code: "surface_disabled", surface: "desktop", message: "Back soon" })];
    const err = await new RemoteClient(base, env).uploadFile(file, "ws", null, "auto").catch((e) => e);
    expect(err).toBeInstanceOf(MaintenanceError);
    expect(err).toMatchObject({ surface: "desktop", message: "Back soon" });
    expect(seen).toHaveLength(1);
  });

  it.each<[string, Handler]>([
    ["413 of the route", refuse(413, { ok: false, error: "x", code: "upload_one_shot_too_large" })],
    ["404 of a server without the route", async (req, res) => { await readAll(req); foreign(res, 404, "<h1>Not found</h1>"); }],
    ["405 of a server without the route", async (req, res) => { await readAll(req); foreign(res, 405, ""); }],
  ])("goes the two-step way once after a %s", async (_name, handler) => {
    const file = await fileOf("hello");
    script = [handler];
    const r = await new RemoteClient(base, env).uploadFile(file, "ws", "fold", "auto", "f9", undefined, { expectedVersion: 3 });
    expect(paths()).toEqual(["PUT /api/upload/file", "POST /api/upload/init", "PUT /api/upload/s1"]);
    expect(JSON.parse(seen[1].body.toString())).toMatchObject({ workspace_id: "ws", file_name: "a.txt", folder_id: "fold", file_id: "f9", expected_version: 3, file_size: 5 });
    expect(r.md5).toBe(md5("hello"));
  });

  // ── Torn and changed files ──

  it("does not trust an upload whose bytes the server measured differently", async () => {
    const file = await fileOf("hello");
    script = [async (req, res) => {
      await readAll(req);
      const answer = store("k", new URL(req.url!, base), Buffer.from("hello"));
      json(res, 201, { ok: true, file: { ...answer.file, content_hash: "0".repeat(64) } });
    }];
    const err = await new RemoteClient(base, env).uploadFile(file, "ws", null, "auto", "f9", undefined, { expectedVersion: 3 }).catch((e) => e);
    expect(err).toBeInstanceOf(UploadNotCleanError);
    expect(err.committed).toEqual({ fileId: "f9", version: 4, updatedAt: 1_700_000_123 });
  });

  it("does not take the first try's upload for a file that changed before the second", async () => {
    const file = await fileOf("AAAAA");
    const when = new Date(1_700_000_000_000);
    await utimes(file, when, when);
    script = [
      async (req, res) => {
        await readAll(req);
        store(String(req.headers["x-dosya-idempotency-key"]), new URL(req.url!, base), Buffer.from("AAAAA"));
        // The same size and the same date: only the digest can tell.
        await writeFile(file, "BBBBB");
        await utimes(file, when, when);
        res.destroy();
      },
    ];
    const err = await new RemoteClient(base, env).uploadFile(file, "ws", null, "auto", "f9", undefined, { expectedVersion: 3 }).catch((e) => e);
    expect(err).toBeInstanceOf(UploadNotCleanError);
    expect(err.committed).toEqual({ fileId: "f9", version: 4, updatedAt: 1_700_000_123 });
    expect(stored.size).toBe(1);
  });

  it("does not call a file clean that grew while it was sent", async () => {
    const file = await fileOf(Buffer.alloc(MB, 1));
    let grown = false;
    onCookie = async () => { // after the file was measured, before it is read
      if (!grown) { grown = true; await appendFile(file, Buffer.alloc(3 * MB, 2)); }
    };
    // What a server does with too many bytes: it stores what was announced.
    const keepAnnounced: Handler = async (req, res) => {
      const key = String(req.headers["x-dosya-idempotency-key"]);
      await readAll(req);
      const earlier = stored.get(key);
      if (earlier) json(res, 200, earlier, { "X-Dosya-Idempotent-Replay": "true" });
      else json(res, 201, store(key, new URL(req.url!, base), Buffer.alloc(MB, 1)));
    };
    script = Array(4).fill(keepAnnounced);
    const err = await new RemoteClient(base, env).uploadFile(file, "ws", null, "auto", "f9", undefined, { expectedVersion: 3 }).catch((e) => e);
    expect(err).toBeInstanceOf(UploadNotCleanError);
    expect(err.committed.version).toBe(4);
    expect(stored.size).toBe(1);
  });

  it("does not store a file that shrank after it was measured", async () => {
    const file = await fileOf(Buffer.alloc(MB, 1));
    onCookie = async () => { await truncate(file, 1000); };
    await expect(new RemoteClient(base, env).uploadFile(file, "ws", null, "auto")).rejects.toThrow(/Short read/);
    expect(stored.size).toBe(0);
  });

  // ── Answers that arrive before the body is through ──

  /** Read nothing of the body. How much was sent all the same is known when the client has hung up. */
  const leaveUnread = (req: IncomingMessage) => {
    server.keepAliveTimeout = 0; // the server does not end the line itself
    const line = req.socket;
    const closed = new Promise<void>((r) => line.on("close", () => r()));
    req.removeAllListeners("data");
    req.pause();
    return async () => { req.resume(); await closed; return line.bytesRead; };
  };

  it("takes a repeat's answer that arrives before the body, and still checks the whole file", async () => {
    const content = Buffer.alloc(8 * MB);
    for (let i = 0; i < content.length; i += 4096) content.writeUInt32LE(i, i);
    const file = await fileOf(content);
    let sentAgain!: () => Promise<number>;
    script = [
      async (req, res) => {
        await readAll(req);
        store(String(req.headers["x-dosya-idempotency-key"]), new URL(req.url!, base), content);
        res.destroy();
      },
      (req, res) => { // knows the key, needs no byte of the body
        sentAgain = leaveUnread(req);
        json(res, 200, stored.get(String(req.headers["x-dosya-idempotency-key"])), { "X-Dosya-Idempotent-Replay": "true" });
      },
    ];
    const r = await new RemoteClient(base, env).uploadFile(file, "ws", null, "auto");
    expect(r.md5).toBe(md5(content));
    expect(oneShots()).toHaveLength(2);
    expect(await sentAgain()).toBeLessThan(content.length); // the rest was not sent
  });

  it("does not call an upload clean when the file could not be read to its end after a repeat's answer", async () => {
    const content = Buffer.alloc(2 * MB, 1);
    const file = await fileOf(content);
    let hungUp!: () => void;
    const answered = new Promise<void>((r) => { hungUp = r; });
    script = [
      async (req, res) => {
        await readAll(req);
        store(String(req.headers["x-dosya-idempotency-key"]), new URL(req.url!, base), content);
        res.destroy();
      },
      (req, res) => {
        void leaveUnread(req)().then(hungUp); // the client hangs up once it has the answer
        json(res, 200, stored.get(String(req.headers["x-dosya-idempotency-key"])), { "X-Dosya-Idempotent-Replay": "true" });
      },
    ];
    instead.push(null, () => Readable.from((async function* () {
      yield content.subarray(0, MB);
      await answered;
      throw new Error("EIO: i/o error, read");
    })()));
    const err = await new RemoteClient(base, env).uploadFile(file, "ws", null, "auto", "f9", undefined, { expectedVersion: 3 }).catch((e) => e);
    expect(err).toBeInstanceOf(UploadNotCleanError);
    expect(err.committed).toEqual({ fileId: "f9", version: 4, updatedAt: 1_700_000_123 });
    expect(oneShots()).toHaveLength(2);
  });

  it.each([
    ["a refusal", 403, { ok: false, error: "You don't have permission to upload" }, "You don't have permission to upload"],
    ["a rate limit", 429, { ok: false, error: "Too many requests" }, "RATE_LIMITED"],
  ])("reads %s that arrives before the body, and stops sending", async (_name, status, body, message) => {
    const file = await fileOf(Buffer.alloc(8 * MB, 3));
    let sent!: () => Promise<number>;
    script = [(req, res) => {
      sent = leaveUnread(req);
      json(res, status, body);
    }];
    await expect(new RemoteClient(base, env).uploadFile(file, "ws", null, "auto")).rejects.toThrow(message);
    expect(seen).toHaveLength(1);
    expect(await sent()).toBeLessThan(8 * MB);
  });

  it("sends nothing when the upload was cancelled before it began", async () => {
    const file = await fileOf("hello");
    const client = new RemoteClient(base, env) as any;
    await expect(client.streamUpload("/api/upload/file", file, 5, "dosya_session=v", undefined, AbortSignal.abort())).rejects.toThrow("Upload cancelled");
    await new Promise((r) => setTimeout(r, 50)); // a late error of the line would surface here
    expect(seen).toEqual([]);
  });

  // ── Progress ──

  it("never shows progress running backwards, and ends at the size", async () => {
    const size = 4 * MB;
    const file = await fileOf(Buffer.alloc(size, 5));
    script = [(req, res) => { req.on("data", () => { if (req.socket.bytesRead > 2 * MB) res.destroy(); }); }];
    const shown: number[] = [];
    await new RemoteClient(base, env).uploadFile(file, "ws", null, "auto", null, (bytes) => shown.push(bytes));
    expect(oneShots()).toHaveLength(2);
    expect(shown.length).toBeGreaterThan(2);
    expect(shown.every((b, i) => i === 0 || b >= shown[i - 1])).toBe(true);
    expect(shown.at(-1)).toBe(size);
  });

  // ── A conflict that may be about our own first try ──
  //
  // When the first try's answer is lost and its key cannot serve any more, the
  // file may have been stored all the same. The next try is then refused as a
  // version conflict against our own upload, and the engine would put a
  // conflict copy of identical bytes in the folder.

  const conflictNow = refuse(409, { ok: false, error: "version_conflict", current_version: 4 });

  it("counts a conflict as stored when the server holds exactly this file after a lost try", async () => {
    const file = await fileOf("hello");
    script = [(_req, res) => { res.destroy(); }, conflictNow];
    integrity = { ok: true, file: { id: "f9", size_bytes: 5, content_hash: sha256("hello"), current_version: 4, updated_at: 1_700_000_500 } };
    const r = await new RemoteClient(base, env).uploadFile(file, "ws", null, "auto", "f9", undefined, { expectedVersion: 3 });
    expect(r).toMatchObject({ fileId: "f9", version: 4, updatedAt: 1_700_000_500, md5: md5("hello") });
    expect(paths()).toEqual(["PUT /api/upload/file", "PUT /api/upload/file", "GET /api/files/f9"]);
  });

  // Audit F25: the file this update names was deleted (or moved, which in a
  // two-way pair is a delete and a new upload) by another device. The engine
  // keeps the edit and sends it as a new file; the client only has to say so.
  it("says the version target is gone when the server has no such file any more", async () => {
    const file = await fileOf("hello");
    script = [refuse(404, { ok: false, error: "File not found for versioning" })];
    const err = await new RemoteClient(base, env).uploadFile(file, "ws", null, "auto", "f9", undefined, { expectedVersion: 3 }).catch((e) => e);
    expect(err).toBeInstanceOf(VersionTargetGoneError);
    expect(err.fileId).toBe("f9");
    expect(paths()).toEqual(["PUT /api/upload/file"]);
  });

  it("keeps another 404 of the route a plain refusal", async () => {
    const file = await fileOf("hello");
    script = [refuse(404, { ok: false, error: "Destination folder not found" })];
    const err = await new RemoteClient(base, env).uploadFile(file, "ws", "fold", "auto", "f9", undefined, { expectedVersion: 3 }).catch((e) => e);
    expect(err).not.toBeInstanceOf(VersionTargetGoneError);
    expect(err.message).toBe("Destination folder not found");
  });

  it.each([
    ["other bytes", { ok: true, file: { id: "f9", size_bytes: 5, content_hash: sha256("other"), current_version: 4, updated_at: 5 } }],
    ["no digest", { ok: true, file: { id: "f9", size_bytes: 5, content_hash: null, current_version: 4, updated_at: 5 } }],
    ["no such file", null],
  ])("keeps the conflict when the server holds %s", async (_name, held) => {
    const file = await fileOf("hello");
    script = [(_req, res) => { res.destroy(); }, conflictNow];
    integrity = held;
    const err = await new RemoteClient(base, env).uploadFile(file, "ws", null, "auto", "f9", undefined, { expectedVersion: 3 }).catch((e) => e);
    expect(err).toBeInstanceOf(VersionConflictError);
    expect(err.currentVersion).toBe(4);
  });
});
