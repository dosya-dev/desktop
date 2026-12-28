// @vitest-environment node
//
// A file over 50 MB goes up in parts. They used to be sent one after the
// other, each behind the answer to the last one. These tests pin the rules for
// sending several at once: when part 1 goes alone, how many are on the line
// for one file and for all files together, also after the line dropped, and
// that a file is only completed when every part is confirmed and the file on
// disk is still the same.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import { mkdtemp, open, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { RateLimitError, RemoteClient } from "./remote-client";
import { VersionTargetGoneError } from "./upload-metadata";
import { NULL_ENV } from "./env-provider";
import { setSyncDataDir } from "./config";

/** Every read of the file on disk. */
const reads = vi.hoisted(() => [] as Readable[]);
vi.mock("./source-pin", async (importOriginal) => {
  const real = await importOriginal<typeof import("./source-pin")>();
  const sourceReadStream: typeof real.sourceReadStream = (path, opts) => {
    const stream = real.sourceReadStream(path, opts);
    reads.push(stream);
    return stream;
  };
  return { ...real, sourceReadStream };
});

const MB = 1024 * 1024;
const PART = 10 * MB;
const SIZE = 52 * MB + 100; // six parts, the last one short
const PARTS = 6;

interface PartCall { session: string; n: number; attempt: number; bytes: number; sha: string; device: unknown }
type PartAnswer = { status: number; body?: unknown; headers?: Record<string, string> } | "cut" | undefined;

describe("a large file in parts", () => {
  let dir: string;
  let server: Server;
  let base: string;
  let client: RemoteClient;
  let parallel: boolean | undefined;
  let partSize: number;
  /** Parts whose bytes arrived in full, in the order of arrival. */
  let parts: PartCall[];
  /** Every request as "METHOD path". */
  let paths: string[];
  /** What each part's start and end looked like from the server. */
  let log: string[];
  let inFlight: number;
  let peak: number;
  let sessions: number;
  /** Awaited before a part is answered, with its number and try. */
  let gate: (n: number, attempt: number) => Promise<void> | void;
  let answer: (n: number, attempt: number) => PartAnswer;
  /** Parts answered with this status before a byte of them was read. */
  let refuseUnread: Map<number, number>;
  /** Parts whose line is cut once, after this many bytes. */
  let cutAfter: Map<number, number>;
  /** What such a part had sent when the client hung up. */
  let sentUnread: Map<number, Promise<number>>;
  let completeAnswers: { status: number; body: unknown }[];
  /** What the status route says about a session. */
  let status: (path: string) => { status: number; body: unknown };
  /** What init answers instead of a new session, when set. */
  let initAnswer: { status: number; body: unknown } | null;
  /** The pauses between tries, and how many ran at the same time. */
  let waits: number[];
  let waiting: number;
  let mostWaiting: number;
  const env = {
    ...NULL_ENV,
    getSessionCookies: async () => [{ name: "dosya_session", value: "v", domain: "127.0.0.1" }],
  } as any;

  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dosya-parts-"));
    setSyncDataDir(dir);
    parallel = undefined;
    partSize = PART;
    parts = [];
    paths = [];
    log = [];
    inFlight = 0;
    peak = 0;
    sessions = 0;
    gate = () => {};
    answer = () => undefined;
    refuseUnread = new Map();
    cutAfter = new Map();
    reads.length = 0;
    sentUnread = new Map();
    completeAnswers = [];
    status = () => ({ status: 200, body: { ok: true, uploaded_parts: [], bytes_uploaded: 0 } });
    initAnswer = null;
    waits = [];
    waiting = 0;
    mostWaiting = 0;
    const attempts = new Map<string, number>();
    server = createServer((req, res) => {
      const path = req.url!;
      paths.push(`${req.method} ${path}`);
      const part = /^\/api\/upload\/(s\d+)\/part\/(\d+)$/.exec(path);
      const sha = createHash("sha256");
      let bytes = 0;
      const n = part ? Number(part[2]) : 0;
      const attempt = part ? (attempts.get(path) ?? 0) + 1 : 0;
      if (part) {
        attempts.set(path, attempt);
        inFlight++;
        peak = Math.max(peak, inFlight);
        log.push(`start ${n}`);
      }
      req.on("error", () => {});
      if (refuseUnread.has(n)) {
        server.keepAliveTimeout = 0; // the server does not end the line itself
        const line = req.socket;
        sentUnread.set(n, new Promise((r) => line.on("close", () => r(line.bytesRead))));
        req.pause();
        json(res, refuseUnread.get(n)!, { ok: false, error: "x" }, { "Retry-After": "9" });
        setTimeout(() => req.resume(), 200); // by then the client has hung up
        return;
      }
      req.on("data", (c: Buffer) => {
        bytes += c.length;
        sha.update(c);
        if (bytes > (cutAfter.get(n) ?? Infinity)) { cutAfter.delete(n); inFlight--; res.destroy(); }
      });
      req.on("end", async () => {
        if (path === "/api/upload/init") {
          if (initAnswer) return json(res, initAnswer.status, initAnswer.body);
          const id = `s${++sessions}`;
          return json(res, 201, {
            ok: true, session_id: id,
            resumable: {
              part_size: partSize, total_parts: Math.ceil(SIZE / partSize), part_upload_url: `/api/upload/${id}/part`,
              complete_url: `/api/upload/${id}/complete`, status_url: `/api/upload/${id}/status`,
              ...(parallel === undefined ? {} : { parallel_parts: parallel }),
            },
          });
        }
        if (path.endsWith("/status")) { const said = status(path); return json(res, said.status, said.body); }
        if (path.endsWith("/complete")) {
          const next = completeAnswers.shift();
          if (next) return json(res, next.status, next.body);
          return json(res, 200, { ok: true, file: { id: "f1", version: 2, created_at: 1_700_000_123 } });
        }
        parts.push({ session: part![1], n, attempt, bytes, sha: sha.digest("hex"), device: req.headers["x-dosya-device"] });
        await gate(n, attempt);
        const said = answer(n, attempt);
        inFlight--;
        log.push(`end ${n}`);
        if (said === "cut") { res.destroy(); return; }
        json(res, said?.status ?? 200, said?.body ?? { ok: true, part_number: n }, said?.headers);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    client = new RemoteClient(base, env);

    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) => {
      if ((ms ?? 0) >= 500) {
        waits.push(ms!);
        mostWaiting = Math.max(mostWaiting, ++waiting);
        return realSetTimeout((...a: []) => { waiting--; fn(...a); }, 0, ...args as []);
      }
      return realSetTimeout(fn, ms, ...args as []);
    }) as typeof setTimeout);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  });

  /** A file that takes no space on disk, with a mark at the start of every part. */
  async function bigFile(name = "big.bin"): Promise<string> {
    const path = join(dir, name);
    await writeFile(path, "");
    await truncate(path, SIZE);
    const fh = await open(path, "r+");
    for (let n = 1; n <= PARTS; n++) await fh.write(Buffer.from([n]), 0, 1, (n - 1) * PART);
    await fh.close();
    return path;
  }
  const until = (check: () => boolean) => vi.waitFor(() => { if (!check()) throw new Error("not yet"); }, { timeout: 20_000, interval: 5 });
  const completes = () => paths.filter((p) => p.endsWith("/complete"));
  /** Holds every part until `open()` is called. */
  function holdAll() {
    let letGo!: () => void;
    const held = new Promise<void>((r) => { letGo = r; });
    gate = () => held;
    return letGo;
  }

  it("sends part 1 alone when the server has not prepared the upload, then the others together", async () => {
    let letGo!: () => void;
    const rest = new Promise<void>((r) => { letGo = r; });
    gate = (n) => (n === 1 ? undefined : rest);
    const done = client.uploadFile(await bigFile(), "ws", null, "auto");
    await until(() => inFlight === 4);
    expect(log.slice(0, 2)).toEqual(["start 1", "end 1"]);
    letGo();
    await done;
    expect(peak).toBe(4);
    expect(completes()).toHaveLength(1);
  });

  it("sends 4 parts at once from the start when the server allows it, and never a fifth", async () => {
    parallel = true;
    client.partLimit = () => 6; // room for more, but not for one file
    const letGo = holdAll();
    const done = client.uploadFile(await bigFile(), "ws", null, "auto");
    await until(() => inFlight === 4);
    await new Promise((r) => setTimeout(r, 100));
    expect(log).toEqual(expect.arrayContaining(["start 1", "start 2", "start 3", "start 4"]));
    expect(inFlight).toBe(4);
    letGo();
    const r = await done;
    expect(peak).toBe(4);
    expect(r).toMatchObject({ fileId: "f1", name: "big.bin", version: 2, updatedAt: 1_700_000_123 });
    expect(r.sourceStat?.size).toBe(SIZE);
  });

  it("goes part 1 first when the server says that it is not prepared", async () => {
    parallel = false;
    await client.uploadFile(await bigFile(), "ws", null, "auto");
    expect(log.slice(0, 2)).toEqual(["start 1", "end 1"]);
  });

  it("sends every byte once, in the right part, and completes after the last answer", async () => {
    parallel = true;
    await client.uploadFile(await bigFile(), "ws", null, "auto");
    const sorted = [...parts].sort((a, b) => a.n - b.n);
    expect(sorted.map((p) => [p.n, p.bytes])).toEqual([[1, PART], [2, PART], [3, PART], [4, PART], [5, PART], [6, SIZE - 5 * PART]]);
    for (const p of sorted) {
      const content = Buffer.alloc(p.bytes);
      content[0] = p.n;
      expect(p.sha, `part ${p.n}`).toBe(createHash("sha256").update(content).digest("hex"));
      expect(p.device).toBeTruthy();
    }
    expect(log.filter((l) => l.startsWith("end"))).toHaveLength(PARTS);
    expect(paths.at(-1)).toBe("POST /api/upload/s1/complete");
  });

  it("says the version target is gone when init has no such file any more, before a part goes (audit F25)", async () => {
    initAnswer = { status: 404, body: { ok: false, error: "File not found for versioning" } };
    const err = await client.uploadFile(await bigFile(), "ws", null, "auto", "f9").catch((e) => e);
    expect(err).toBeInstanceOf(VersionTargetGoneError);
    expect(err.fileId).toBe("f9");
    expect(parts).toEqual([]);
  });

  it("does not ask a fresh session for its status", async () => {
    await client.uploadFile(await bigFile(), "ws", null, "auto");
    expect(paths.filter((p) => p.includes("/status"))).toEqual([]);
  });

  // A try that died half-way (the app killed, the laptop closed) used to send
  // every part again on the next try. The engine now keeps the session the
  // try opened, and the next try of the same bytes asks the server which
  // parts it holds (audit S5).
  describe("the session an earlier try opened", () => {
    const note = async (path: string, mtimeShift = 0) => ({ sessionId: "s9", size: SIZE, mtimeMs: (await stat(path)).mtimeMs + mtimeShift });
    const holds = (stored: number[], extra: Record<string, unknown> = {}) => () => ({
      status: 200,
      body: { ok: true, session_id: "s9", status: "uploading", size_bytes: SIZE, part_size: PART, total_parts: PARTS, bytes_uploaded: stored.length * PART, uploaded_parts: stored, has_multipart: true, file_id: null, ...extra },
    });
    const inits = () => paths.filter((p) => p === "POST /api/upload/init");
    const asked = () => paths.filter((p) => p.includes("/status"));
    const partSha = (n: number) => createHash("sha256").update(Buffer.concat([Buffer.from([n]), Buffer.alloc(Math.min(PART, SIZE - (n - 1) * PART) - 1)])).digest("hex");

    it("asks which parts the server holds and sends only the others, then completes", async () => {
      status = holds([1, 2, 4]);
      const path = await bigFile();
      let shown = 0;
      const r = await client.uploadFile(path, "ws", null, "auto", undefined, (b) => { shown = Math.max(shown, b); }, { resume: await note(path) });
      expect(asked()).toEqual(["GET /api/upload/s9/status"]);
      expect(inits()).toEqual([]);
      expect(parts.map((p) => p.n).sort()).toEqual([3, 5, 6]);
      expect(parts.every((p) => p.session === "s9")).toBe(true);
      expect(parts.find((p) => p.n === 3)!.sha).toBe(partSha(3));
      expect(parts.find((p) => p.n === 6)!.sha).toBe(partSha(6));
      expect(completes()).toEqual(["POST /api/upload/s9/complete"]);
      expect(shown).toBe(SIZE);
      expect(r.fileId).toBe("f1");
    });

    it("only completes when every part is already there", async () => {
      status = holds([1, 2, 3, 4, 5, 6]);
      const path = await bigFile();
      await client.uploadFile(path, "ws", null, "auto", undefined, undefined, { resume: await note(path) });
      expect(parts).toEqual([]);
      expect(inits()).toEqual([]);
      expect(completes()).toEqual(["POST /api/upload/s9/complete"]);
    });

    it("starts afresh when the file is not the same bytes any more", async () => {
      status = holds([1, 2, 3]);
      const path = await bigFile();
      await client.uploadFile(path, "ws", null, "auto", undefined, undefined, { resume: await note(path, 1000) });
      expect(asked()).toEqual([]);
      expect(inits()).toHaveLength(1);
      expect(parts.map((p) => p.n).sort()).toEqual([1, 2, 3, 4, 5, 6]);
      expect(parts.every((p) => p.session === "s1")).toBe(true);
    });

    it("starts afresh when the server no longer has the session", async () => {
      status = () => ({ status: 404, body: { ok: false, error: "Upload session not found" } });
      const path = await bigFile();
      await client.uploadFile(path, "ws", null, "auto", undefined, undefined, { resume: await note(path) });
      expect(asked()).toEqual(["GET /api/upload/s9/status"]);
      expect(inits()).toHaveLength(1);
      expect(parts.map((p) => p.n).sort()).toEqual([1, 2, 3, 4, 5, 6]);
    });

    it.each([
      ["holds no part", holds([])],
      ["is complete", holds([1], { status: "complete" })],
      ["describes another size", holds([1], { size_bytes: SIZE - 1 })],
      ["describes another part count", holds([1], { total_parts: PARTS + 1 })],
    ])("starts afresh when the session %s", async (_name, says) => {
      status = says;
      const path = await bigFile();
      await client.uploadFile(path, "ws", null, "auto", undefined, undefined, { resume: await note(path) });
      expect(inits()).toHaveLength(1);
      expect(parts).toHaveLength(PARTS);
    });

    it("tells the engine about the session it opens, before the first part goes", async () => {
      const told: { note: unknown; partsByThen: number }[] = [];
      const path = await bigFile();
      const { mtimeMs } = await stat(path);
      await client.uploadFile(path, "ws", null, "auto", undefined, undefined, { onMultipartSession: (note) => told.push({ note, partsByThen: parts.length }) });
      expect(told).toEqual([{ note: { sessionId: "s1", size: SIZE, mtimeMs }, partsByThen: 0 }]);
    });
  });

  it("keeps one limit over all files, and follows it when it moves", async () => {
    parallel = true;
    let limit = 5;
    client.partLimit = () => limit;
    const letGo = holdAll();
    const both = Promise.all([
      client.uploadFile(await bigFile("a.bin"), "ws", null, "auto"),
      client.uploadFile(await bigFile("b.bin"), "ws", null, "auto"),
    ]);
    await until(() => parts.length === 5);
    await new Promise((r) => setTimeout(r, 100));
    expect(inFlight).toBe(5);
    limit = 2; // memory got tight: the running ones end, then two at a time
    const letGoRest = holdAll();
    letGo();
    await until(() => parts.length === 7);
    await new Promise((r) => setTimeout(r, 100));
    expect(inFlight).toBe(2);
    letGoRest();
    await both;
    expect(completes()).toHaveLength(2);
    expect(parts).toHaveLength(2 * PARTS);
  });

  it("goes one part at a time under a bandwidth limit", async () => {
    parallel = true;
    client.setBandwidthLimits(500 * MB, 0);
    await client.uploadFile(await bigFile(), "ws", null, "auto");
    expect(peak).toBe(1);
    expect(parts).toHaveLength(PARTS);
  });

  it("sends only the lost part again", async () => {
    parallel = true;
    answer = (n, attempt) => {
      if (n === 2 && attempt === 1) return "cut";
      if (n === 3 && attempt === 1) return { status: 500, body: { ok: false, error: "Part could not be stored" } };
      return undefined;
    };
    await client.uploadFile(await bigFile(), "ws", null, "auto");
    const tries = (n: number) => parts.filter((p) => p.n === n).length;
    expect([1, 2, 3, 4, 5, 6].map(tries)).toEqual([1, 2, 2, 1, 1, 1]);
    expect(completes()).toHaveLength(1);
  });

  it("goes one part at a time after the line dropped, and four again when 16 in a row have arrived", async () => {
    parallel = true;
    partSize = MB; // 53 parts
    const four = until(() => parts.length === 4);
    let letGo!: () => void;
    const rest = new Promise<void>((r) => { letGo = r; });
    let inARow = 0;
    let together = 0;
    const isCut = (n: number, attempt: number) => attempt === 1 && (n <= 4 || n === 6);
    gate = (n, attempt) => {
      if (n <= 4 && attempt === 1) return four;
      return inARow < 16 ? new Promise((r) => setTimeout(r, 5)) : rest;
    };
    answer = (n, attempt) => {
      if (isCut(n, attempt)) {
        // The line drops with four parts on it, and later once more with one.
        if (n <= 4) peak = 0;
        inARow = 0;
        return "cut";
      }
      if (++inARow === 16) together = peak;
      return undefined;
    };
    const done = client.uploadFile(await bigFile(), "ws", null, "auto");
    await until(() => inARow >= 16 && inFlight === 4);
    letGo();
    await done;
    expect(together).toBe(1);
    expect(peak).toBe(4);
    // Before each of the five repeats, and before the part that came next after
    // the second cut: the line may still be down.
    expect(waits).toEqual(Array(6).fill(1000));
    expect(parts.filter((p) => !isCut(p.n, p.attempt)).map((p) => p.n).sort((a, b) => a - b))
      .toEqual(Array.from({ length: 53 }, (_, i) => i + 1));
    expect(completes()).toHaveLength(1);
  });

  it("uses up the tries of the parts one after the other while the line is down", async () => {
    parallel = true;
    const four = until(() => parts.length === 4);
    gate = (_n, attempt) => (attempt === 1 ? four : undefined);
    answer = () => "cut";
    await expect(client.uploadFile(await bigFile(), "ws", null, "auto")).rejects.toThrow();
    // No two pauses at the same time, so the line may be down for all of them
    // together. The first part without a try left ends the upload at once.
    expect(waits).toEqual([1000, 1000, 1000, 1000, 3000, 3000, 3000, 3000, 8000]);
    expect(mostWaiting).toBe(1);
    expect(completes()).toEqual([]);
  });

  it("lets the file go when the line is cut in the middle of a part", async () => {
    parallel = true;
    cutAfter.set(2, MB);
    await client.uploadFile(await bigFile(), "ws", null, "auto");
    expect(parts).toHaveLength(PARTS);
    expect(reads).toHaveLength(PARTS + 1);
    await vi.waitFor(() => expect(reads.map((r) => r.closed)).toEqual(Array(PARTS + 1).fill(true)));
  });

  it("does not send a part that was waiting for its turn when the upload was lost", async () => {
    parallel = true;
    client.partLimit = () => 2; // parts 3 and 4 wait for room
    let letGo!: () => void;
    const held = new Promise<void>((r) => { letGo = r; });
    gate = (n) => (n === 2 ? held : undefined);
    answer = (n) => (n === 1 ? { status: 401, body: { ok: false, error: "Not authenticated" } } : undefined);
    const failed = client.uploadFile(await bigFile(), "ws", null, "auto").catch((e) => e);
    await until(() => log.includes("end 1") && parts.length === 2);
    await new Promise((r) => setTimeout(r, 100)); // part 1 has made room, and part 3 would be on its way
    letGo();
    expect((await failed).message).toBe("SESSION_EXPIRED");
    expect(log.filter((l) => l.startsWith("start")).sort()).toEqual(["start 1", "start 2"]);
  });

  it("starts nothing new once a part has failed for good, lets the running ones end, and does not complete", async () => {
    parallel = true;
    let letGo!: () => void;
    const held = new Promise<void>((r) => { letGo = r; });
    gate = (n) => (n === 2 ? undefined : held);
    answer = (n) => {
      if (n === 2) return { status: 500, body: { ok: false, error: "Part could not be stored" } };
      if (n === 3) return { status: 500, body: { ok: false, error: "a later failure" } };
      return undefined;
    };
    const failed = client.uploadFile(await bigFile(), "ws", null, "auto").catch((e) => e);
    await until(() => log.filter((l) => l === "end 2").length === 4);
    await new Promise((r) => setTimeout(r, 100)); // the last answer has arrived
    letGo();
    const err = await failed;
    expect(err.message).toBe("Part could not be stored");
    // 2 used up its tries; 1, 3 and 4 were running and ended; 3 was not sent again.
    expect(parts.map((p) => p.n).sort()).toEqual([1, 2, 2, 2, 2, 3, 4]);
    expect(completes()).toEqual([]);
  });

  it("stops at once when the session ends", async () => {
    parallel = true;
    answer = (n) => (n === 1 ? { status: 401, body: { ok: false, error: "Not authenticated" } } : undefined);
    await expect(client.uploadFile(await bigFile(), "ws", null, "auto")).rejects.toThrow(/^SESSION_EXPIRED$/);
    expect(parts.filter((p) => p.n === 1)).toHaveLength(1);
    expect(completes()).toEqual([]);
  });

  it("hands a rate limit to the engine instead of asking again", async () => {
    parallel = true;
    answer = (n) => (n === 1 ? { status: 429, body: { ok: false }, headers: { "Retry-After": "9" } } : undefined);
    const err = await client.uploadFile(await bigFile(), "ws", null, "auto").catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(err.retryAfterMs).toBe(9000);
    expect(parts.filter((p) => p.n === 1)).toHaveLength(1);
    expect(completes()).toEqual([]);
  });

  it.each([
    ["a rate limit", 429, /^RATE_LIMITED$/],
    ["the end of the session", 401, /^SESSION_EXPIRED$/],
    ["a refusal", 403, /^x$/],
  ])("does not send the rest of a part after %s", async (_name, status, message) => {
    // Its place on the line is free for the next part from then on.
    refuseUnread.set(1, status);
    await expect(client.uploadFile(await bigFile(), "ws", null, "auto")).rejects.toThrow(message);
    expect(await sentUnread.get(1)).toBeLessThan(PART);
  });

  it("never completes a file that changed while its parts were sent", async () => {
    parallel = true;
    const file = await bigFile();
    gate = async (n) => { if (n === 6) await utimes(file, new Date(), new Date(1_600_000_000_000)); };
    await expect(client.uploadFile(file, "ws", null, "auto")).rejects.toThrow(/File changed during upload/);
    expect(parts).toHaveLength(PARTS);
    expect(completes()).toEqual([]);
  });

  it("repeats a complete that failed, and only that", async () => {
    parallel = true;
    completeAnswers = [{ status: 400, body: { ok: false, error: "not yet" } }];
    const r = await client.uploadFile(await bigFile(), "ws", null, "auto");
    expect(r.fileId).toBe("f1");
    expect(completes()).toHaveLength(2);
    expect(parts).toHaveLength(PARTS);
  });

  it("shows progress that only grows, counts no part twice and moves while parts are on the line", async () => {
    parallel = true;
    answer = (n, attempt) => (n === 2 && attempt === 1 ? "cut" : undefined);
    const shown: number[] = [];
    await client.uploadFile(await bigFile(), "ws", null, "auto", null, (bytes) => shown.push(bytes));
    expect(parts.filter((p) => p.n === 2)).toHaveLength(2);
    expect(shown.every((b, i) => i === 0 || b >= shown[i - 1])).toBe(true);
    expect(Math.max(...shown)).toBe(SIZE);
    // Not only at the end of a part: a part can take minutes on a slow line.
    expect(new Set(shown).size).toBeGreaterThan(PARTS * 3);
  });
});
