// @vitest-environment node
//
// Runs on vitest for the same reason remote-client.maintenance.test.ts does:
// remote-client.ts uses TS parameter properties and extensionless imports
// that Node's own test runner cannot load. See vitest.config.ts's include list.
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setSyncDataDir } from "./config-file";
import { RemoteClient, RemoteRefusedError } from "./remote-client";
import { NULL_ENV } from "./env-provider";

type FakeResponse = { status: number; body: unknown };

/** A client whose transport answers each call from `answers`, in order, and records the request bodies. */
function clientAnswering(answers: FakeResponse[]) {
  const client = new RemoteClient("https://api.dosya.dev", NULL_ENV);
  const bodies: unknown[] = [];
  (client as unknown as { fetchOnce: unknown }).fetchOnce = async (_path: string, opts: { body?: string }) => {
    bodies.push(opts?.body ? JSON.parse(opts.body) : undefined);
    const next = answers.shift();
    if (!next) throw new Error("test: no answer left");
    return {
      status: next.status,
      headers: {},
      json: async () => next.body,
      buffer: async () => Buffer.alloc(0),
    };
  };
  return { client, bodies };
}

describe("RemoteClient refusals carry the server's status and message", () => {
  it("deleteFilesBatch throws on a 403 instead of reading it as success", async () => {
    const { client } = clientAnswering([{ status: 403, body: { ok: false, error: "No delete permission" } }]);

    let caught: unknown;
    try {
      await client.deleteFilesBatch("ws1", ["a", "b"]);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(RemoteRefusedError);
    expect((caught as RemoteRefusedError).status).toBe(403);
    expect((caught as RemoteRefusedError).message).toBe("No delete permission");
  });

  it("deleteFilesBatch returns the server's deleted count and ids accumulated over chunks", async () => {
    const ids = Array.from({ length: 501 }, (_, i) => `f${i}`);
    const firstChunkIds = ids.slice(0, 499);
    const { client, bodies } = clientAnswering([
      { status: 200, body: { ok: true, deleted: 499, deleted_ids: firstChunkIds, folders_deleted: 0 } },
      { status: 200, body: { ok: true, deleted: 1, deleted_ids: ["f500"], folders_deleted: 0 } },
    ]);

    const result = await client.deleteFilesBatch("ws1", ids);

    expect(result.deleted).toBe(500);
    expect(result.deletedIds).toEqual([...firstChunkIds, "f500"]);
    expect(bodies.map((b) => (b as { file_ids: string[] }).file_ids.length)).toEqual([500, 1]);
  });

  it("deleteFilesBatch reports a 2xx shortfall as exactly the ids the server listed", async () => {
    const { client } = clientAnswering([
      { status: 200, body: { ok: true, deleted: 1, deleted_ids: ["a"], folders_deleted: 0 } },
    ]);

    const result = await client.deleteFilesBatch("ws1", ["a", "b"]);

    expect(result.deleted).toBe(1);
    expect(result.deletedIds).toEqual(["a"]);
  });

  it("deleteFilesBatch passes on the ids the server says were in its trash already", async () => {
    const { client } = clientAnswering([
      { status: 200, body: { ok: true, deleted: 1, deleted_ids: ["a"], folders_deleted: 0, already_trashed: 1, already_trashed_ids: ["b"] } },
    ]);

    const result = await client.deleteFilesBatch("ws1", ["a", "b", "c"]);

    expect(result.deletedIds).toEqual(["a"]);
    expect(result.alreadyGoneIds).toEqual(["b"]);
  });

  it("deleteFilesBatch still reports a dead session as SESSION_EXPIRED", async () => {
    const { client } = clientAnswering([{ status: 401, body: { ok: false, error: "Not authenticated" } }]);
    await expect(client.deleteFilesBatch("ws1", ["a"])).rejects.toThrow("SESSION_EXPIRED");
  });

  it("deleteFile, moveFile and renameFile throw RemoteRefusedError on a 403", async () => {
    const { client } = clientAnswering([
      { status: 403, body: { error: "You don't have permission to delete this file" } },
      { status: 403, body: { error: "You don't have permission to move files" } },
      { status: 403, body: { error: "You don't have permission to rename files" } },
    ]);

    for (const call of [
      () => client.deleteFile("f1"),
      () => client.moveFile("f1", "folder"),
      () => client.renameFile("f1", "new.txt"),
    ]) {
      let caught: unknown;
      try { await call(); } catch (err) { caught = err; }
      expect(caught).toBeInstanceOf(RemoteRefusedError);
      expect((caught as RemoteRefusedError).status).toBe(403);
      expect((caught as RemoteRefusedError).message).toMatch(/permission/);
    }
  });

  it("createFolder tells a name the server does not take from a server in trouble", async () => {
    const { client } = clientAnswering([
      { status: 400, body: { ok: false, error: 'Folder name "x" is too long (max 100 chars)' } },
      ...Array.from({ length: 4 }, () => ({ status: 500, body: { ok: false, error: "Could not create folder" } })),
    ]);
    vi.useFakeTimers();
    try {
      const refusal = await client.createFolder("ws1", "x", null).catch((err) => err);
      expect(refusal).toBeInstanceOf(RemoteRefusedError);
      expect(refusal).toMatchObject({ status: 400, message: 'Folder name "x" is too long (max 100 chars)' });

      const trouble = client.createFolder("ws1", "x", null).catch((err) => err);
      await vi.runAllTimersAsync(); // the pauses between the attempts
      expect(await trouble).toMatchObject({ status: 500, message: "Could not create folder" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("deleteFile keeps treating 404 as already gone", async () => {
    const { client } = clientAnswering([{ status: 404, body: { error: "File not found" } }]);
    await expect(client.deleteFile("f1")).resolves.toBeUndefined();
  });
});

describe("a deletion the client sends more than once", () => {
  let server: Server;
  let dataDir: string;
  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "dosya-delete-twice-")); // the client keeps its device id there
    setSyncDataDir(dataDir);
  });
  afterEach(async () => {
    await new Promise<void>((done) => server.close(() => done()));
    await rm(dataDir, { recursive: true, force: true });
  });

  /**
   * The server's own rule for DELETE /api/files/:id: a live file goes to the
   * trash, one that is there already is removed for good, unless the request
   * says `trash_only`. `answer` decides what becomes of the reply.
   */
  async function serverWith(files: Record<string, "live" | "trashed">, answer: (res: ServerResponse, nth: number) => boolean) {
    let requests = 0;
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url!, "http://server");
      const id = url.pathname.split("/").pop()!;
      const reply = (status: number, body: unknown): void => {
        if (!answer(res, ++requests)) return;
        res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
      };
      if (req.method !== "DELETE" || !files[id]) return reply(404, { ok: false, error: "File not found" });
      if (files[id] === "live") {
        files[id] = "trashed";
        return reply(200, { ok: true, permanent: false });
      }
      if (url.searchParams.get("trash_only") === "1") return reply(200, { ok: true, already_trashed: true });
      delete files[id];
      return reply(200, { ok: true, permanent: true });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const client = new RemoteClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, {
      ...NULL_ENV, getSessionCookies: async () => [{ name: "dosya_session", value: "s", domain: "127.0.0.1" }],
    });
    return { client, requests: () => requests };
  }

  it("leaves the file in the trash when the first answer is lost", async () => {
    const files: Record<string, "live" | "trashed"> = { f1: "live" };
    const { client, requests } = await serverWith(files, (res, nth) => {
      if (nth === 1) res.destroy(); // the file is in the trash, the line drops
      return nth > 1;
    });
    await client.deleteFile("f1");
    expect(requests()).toBe(2);
    expect(files).toEqual({ f1: "trashed" });
  });

  it("leaves the file in the trash when something on the way answers with an error", async () => {
    const files: Record<string, "live" | "trashed"> = { f1: "live" };
    const { client, requests } = await serverWith(files, (res, nth) => {
      if (nth === 1) res.writeHead(502, { "Content-Type": "text/html" }).end("Bad gateway");
      return nth > 1;
    });
    await client.deleteFile("f1");
    expect(requests()).toBe(2);
    expect(files).toEqual({ f1: "trashed" });
  });

  it("leaves a file that somebody else has put into the trash since", async () => {
    const files: Record<string, "live" | "trashed"> = { f1: "trashed" };
    const { client } = await serverWith(files, () => true);
    await client.deleteFile("f1");
    expect(files).toEqual({ f1: "trashed" });
  });
});
