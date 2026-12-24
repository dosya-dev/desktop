// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteClient } from "./remote-client";
import { NULL_ENV } from "./env-provider";

describe("presigned PUT refuses a file that changed underneath it", () => {
  let dir: string;
  let server: Server;
  let url: string;
  let onBody: (() => Promise<void>) | null = null;
  let replyEtag: string | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dosya-put-guard-"));
    server = createServer((req, res) => {
      req.on("data", () => {});
      req.on("end", async () => {
        await onBody?.();
        res.statusCode = 200;
        if (replyEtag) res.setHeader("ETag", replyEtag);
        res.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    url = `http://127.0.0.1:${port}/object`;
  });
  afterEach(async () => {
    onBody = null;
    replyEtag = undefined;
    await new Promise<void>((r) => server.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  });

  it("rejects when the file was rewritten in place to the same size during the PUT", async () => {
    const file = join(dir, "same-size.txt");
    await writeFile(file, "AAAAAAAAAA");
    const before = await stat(file);
    // Rewrite to the same byte count while the server is still "receiving".
    onBody = async () => { await writeFile(file, "BBBBBBBBBB"); };
    const client = new RemoteClient("https://api.dosya.dev", NULL_ENV);
    await expect(
      client.uploadToPresignedUrl(url, file, before.size, "text/plain", { expect: { size: before.size, mtimeMs: before.mtimeMs } }),
    ).rejects.toThrow(/changed during upload/);
  });

  it("resolves for an untouched file", async () => {
    const file = join(dir, "still.txt");
    await writeFile(file, "AAAAAAAAAA");
    const before = await stat(file);
    const client = new RemoteClient("https://api.dosya.dev", NULL_ENV);
    const result = await client.uploadToPresignedUrl(url, file, before.size, "text/plain", { expect: { size: before.size, mtimeMs: before.mtimeMs } });
    expect(result.md5).toMatch(/^[0-9a-f]{32}$/);
  });

  it("returns the MD5 of what it sent and accepts a matching ETag", async () => {
    const file = join(dir, "hashed.txt");
    await writeFile(file, "hello hash");
    const before = await stat(file);
    const { createHash } = await import("node:crypto");
    const md5 = createHash("md5").update("hello hash").digest("hex");
    replyEtag = `"${md5}"`;
    const client = new RemoteClient("https://api.dosya.dev", NULL_ENV);
    const result = await client.uploadToPresignedUrl(url, file, before.size, "text/plain");
    expect(result).toEqual({ md5 });
  });

  it("rejects when the server's ETag disagrees with the bytes sent", async () => {
    const file = join(dir, "corrupt.txt");
    await writeFile(file, "hello hash");
    const before = await stat(file);
    replyEtag = `"${"f".repeat(32)}"`;
    const client = new RemoteClient("https://api.dosya.dev", NULL_ENV);
    await expect(client.uploadToPresignedUrl(url, file, before.size, "text/plain")).rejects.toThrow(/content mismatch/i);
  });
});

// ── S8: the single-PUT door checks what the server stored ──
//
// That PUT is the commit. The file-changed check ran after it and threw a
// plain error, so the cloud kept a possibly torn copy while the base record
// kept the old version (the retry then 409'd into a false conflict), and the
// server's own digest of the bytes was never compared with what was sent.
//
// Two such PUTs exist: the one request a small file takes, and the PUT after
// init, which larger files take and every file on a server without the first.
import { createHash as s8Hash } from "node:crypto";
import { UploadNotCleanError } from "./remote-client";
import { setSyncDataDir } from "./config";

describe.each([["in one request", true], ["after init", false]])("single-PUT upload integrity, %s", (_door, oneRequest) => {
  let dir: string;
  let server: Server;
  let base: string;
  let reply: (body: Buffer) => any;
  let onPut: (() => Promise<void>) | null = null;
  let commits: string[] = [];
  const env = {
    ...NULL_ENV,
    getSessionCookies: async () => [{ name: "dosya_session", value: "v", domain: "127.0.0.1" }],
  } as any;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dosya-put-integrity-"));
    setSyncDataDir(dir); // the device id lives beside the sync config
    commits = [];
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/api/upload/init") {
          res.end(JSON.stringify({ ok: true, session_id: "s1" }));
          return;
        }
        if (!oneRequest && req.url !== "/api/upload/s1") {
          res.statusCode = 404;
          res.end(JSON.stringify({ ok: false, error: "Not found" }));
          return;
        }
        commits.push(req.url!.split("?")[0]);
        await onPut?.();
        res.statusCode = 201;
        res.end(JSON.stringify({ ok: true, file: reply(Buffer.concat(chunks)) }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(async () => {
    onPut = null;
    await new Promise<void>((r) => server.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  });

  const honest = (body: Buffer) => ({
    id: "f9", version: 4, created_at: 1_700_000_123,
    content_hash: s8Hash("sha256").update(body).digest("hex"),
    etag: s8Hash("md5").update(body).digest("hex"),
  });

  it("returns the streamed MD5 and the server's version and timestamp when everything matches", async () => {
    const file = join(dir, "a.txt");
    await writeFile(file, "hello integrity");
    reply = honest;
    const client = new RemoteClient(base, env);
    const r = await client.uploadFile(file, "ws", null, "auto", "f9");
    expect(r).toMatchObject({ fileId: "f9", version: 4, updatedAt: 1_700_000_123 });
    expect(r.md5).toBe(s8Hash("md5").update("hello integrity").digest("hex"));
    expect(commits).toEqual([oneRequest ? "/api/upload/file" : "/api/upload/s1"]);
  });

  it.each([
    ["SHA-256", { content_hash: "0".repeat(64) }],
    ["MD5", { etag: "0".repeat(32) }],
  ])("reports the committed version when the server's %s disagrees", async (_digest, wrong) => {
    const file = join(dir, "b.txt");
    await writeFile(file, "hello integrity");
    reply = (body) => ({ ...honest(body), ...wrong });
    const client = new RemoteClient(base, env);
    const err = await client.uploadFile(file, "ws", null, "auto", "f9").catch((e) => e);
    expect(err).toBeInstanceOf(UploadNotCleanError);
    expect(err.committed).toEqual({ fileId: "f9", version: 4, updatedAt: 1_700_000_123 });
  });

  it("reports the committed version when the file changed while it streamed", async () => {
    const file = join(dir, "c.txt");
    await writeFile(file, "hello integrity");
    reply = honest;
    onPut = async () => { await writeFile(file, "hello integrity, edited"); };
    const client = new RemoteClient(base, env);
    const err = await client.uploadFile(file, "ws", null, "auto", "f9").catch((e) => e);
    expect(err).toBeInstanceOf(UploadNotCleanError);
    expect(err.message).toMatch(/changed during upload/);
    expect(err.committed.version).toBe(4);
  });
});

describe("finding the file the server already has under a name", () => {
  // Rows as GET /api/files sends them: they never say which folder they are in.
  const rows = [
    { id: "f1", name: "old notes.txt", size_bytes: 9, current_version: 1, updated_at: 5 },
    { id: "f2", name: "notes.txt", size_bytes: 9, current_version: 3, updated_at: 5 },
  ];
  const ask = async (folderId: string | null, name: string, size: number) => {
    const client = new RemoteClient("https://api.dosya.dev", NULL_ENV);
    let path = "";
    (client as unknown as { fetchOnce: unknown }).fetchOnce = async (p: string) => {
      path = p;
      return { status: 200, headers: {}, json: async () => ({ ok: true, files: rows }), buffer: async () => Buffer.alloc(0) };
    };
    return { found: await client.findFileInFolder("ws", folderId, name, size), asked: new URL(path, "https://api.dosya.dev").searchParams };
  };

  it("finds it in a folder as well as at the top level", async () => {
    const inside = await ask("d1", "notes.txt", 9);
    expect(inside.asked.get("folder_id")).toBe("d1");
    expect(inside.found).toMatchObject({ id: "f2", current_version: 3, folder_id: "d1" });

    const top = await ask(null, "notes.txt", 9);
    expect(top.asked.has("folder_id")).toBe(false);
    expect(top.found).toMatchObject({ id: "f2", folder_id: null });
  });

  it("takes only the exact name with the exact size", async () => {
    expect((await ask("d1", "notes", 9)).found).toBeNull();
    expect((await ask("d1", "notes.txt", 8)).found).toBeNull();
  });
});
