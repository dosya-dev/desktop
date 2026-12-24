// @vitest-environment node
// A pair whose server does not answer must not read "Synced". The real engine
// and the real client talk to a server on this computer that can stop
// listening, close for maintenance, ask for a break or answer with an error.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeT, type Messages } from "../../i18n/translator";
import { summarizeSyncStatus } from "../sync-status-summary";
import { FakeCloud, LivePair, sleep, until } from "./live-pair.testing";
import { RemoteClient } from "./remote-client";
import { NULL_ENV } from "./env-provider";
import type { SyncMode } from "./types";

vi.setConfig({ testTimeout: 60_000 }); // real folders, watchers and settle times

const en = JSON.parse(readFileSync(join(__dirname, "../../i18n/messages/en.json"), "utf8")) as Messages;

type Trouble = "maintenance" | "busy" | 500 | 403 | null;

/** The server's answer to an upload it stored. */
const stored = (f: { id: string; version: number; updatedAt: number }, body: Buffer) =>
  ({ ok: true, file: { id: f.id, version: f.version, updated_at: f.updatedAt, content_hash: createHash("sha256").update(body).digest("hex") } });

/** A FakeCloud behind HTTP, for the requests these tests cause. */
class CloudServer {
  trouble: Trouble = null;
  /** Only the listing has the trouble; everything else answers. */
  onlyListing = false;
  /** Every connection that sends the file of this name breaks. */
  breaks: string | null = null;
  private server!: Server;
  private port = 0;
  private sessions = new Map<string, { name: string; folderId: string }>();

  constructor(readonly cloud: FakeCloud, readonly host = "127.0.0.1") {}

  get base(): string {
    return `http://${this.host}:${this.port}`;
  }

  async listen(): Promise<void> {
    this.server = createServer((req, res) => void this.answer(req, res).catch((err) => res.destroy(err)));
    await new Promise<void>((done) => this.server.listen(this.port, "127.0.0.1", done));
    this.port = (this.server.address() as AddressInfo).port;
  }

  async goAway(): Promise<void> {
    if (!this.server.listening) return;
    this.server.closeAllConnections();
    await new Promise<void>((done) => this.server.close(() => done()));
  }

  private async answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url!, this.base);
    const path = url.pathname;
    const reply = (status: number, data: unknown, headers: Record<string, string> = {}): void => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(data));
    };
    if (this.trouble && (!this.onlyListing || path === "/api/sync/snapshot")) {
      if (this.trouble === "maintenance") return reply(503, { ok: false, code: "surface_disabled", surface: "desktop", message: "back soon" });
      if (this.trouble === "busy") return reply(429, { ok: false, error: "Too many requests" }, { "Retry-After": "1" });
      return reply(this.trouble, { ok: false, error: "No" });
    }
    if (path === "/api/me") return reply(200, { ok: true, user: { id: "me" } });
    if (path === "/api/sync/snapshot") {
      if (url.searchParams.has("summary")) return reply(404, { ok: false });
      const since = Number(url.searchParams.get("since") ?? 0) || undefined;
      const listing = await this.cloud.client().fetchSnapshotFast("ws", "root", since);
      return reply(200, { ok: true, ...listing, hasMore: false });
    }
    if (path === "/api/sync/download-manifest") {
      const ids: string[] = JSON.parse(body.toString()).file_ids;
      return reply(200, { ok: true, downloads: ids.map((id) => ({ fileId: id, url: `${this.base}/blob/${id}`, name: id, size: this.cloud.files.get(id)!.bytes.length })) });
    }
    const id = /^\/(?:blob|api\/files)\/([^/]+)/.exec(path)?.[1];
    if (id && req.method === "GET") return void res.writeHead(200).end(this.cloud.files.get(id)?.bytes);
    if (path === "/api/folders" && req.method === "POST") {
      const { name, parent_id } = JSON.parse(body.toString());
      return reply(201, { ok: true, folder: this.cloud.folder(name, parent_id ?? "root") });
    }
    if (path === "/api/folders/batch") {
      const wanted: { name: string; parent_id: string | null }[] = JSON.parse(body.toString()).folders;
      return reply(200, { ok: true, folders: wanted.map((f) => ({ ...this.cloud.folder(f.name, f.parent_id ?? "root"), parent_id: f.parent_id })) });
    }
    if (id && req.method === "DELETE") {
      this.cloud.removeId(id);
      return reply(200, { ok: true });
    }
    if (id && path.endsWith("/rename")) {
      await this.cloud.client().renameFile(id, JSON.parse(body.toString()).name);
      return reply(200, { ok: true });
    }
    if (path === "/api/upload/file") {
      const name = url.searchParams.get("file_name")!;
      if (name === this.breaks) return void res.destroy();
      const f = this.cloud.put(name, body.toString(), { folderId: url.searchParams.get("folder_id") ?? "root" });
      return reply(201, stored(f, body), { "X-Dosya-Upload": "1" });
    }
    if (path === "/api/upload/init") {
      const { file_name, folder_id } = JSON.parse(body.toString());
      if (file_name === this.breaks) return void res.destroy();
      const session = `session-${this.sessions.size + 1}`;
      this.sessions.set(session, { name: file_name, folderId: folder_id });
      return reply(200, { ok: true, session_id: session });
    }
    const session = this.sessions.get(/^\/api\/upload\/([^/]+)$/.exec(path)?.[1] ?? "");
    if (session) {
      const f = this.cloud.put(session.name, body.toString(), { folderId: session.folderId });
      return reply(201, stored(f, body));
    }
    return reply(200, { ok: true, folder: { id: "root", is_synced: 1 }, workspace: { id: "ws", default_region: "auto" } });
  }
}

describe("a pair whose server does not answer", () => {
  let live: LivePair;
  let server: CloudServer;

  beforeEach(() => {
    vi.spyOn(Math, "random").mockReturnValue(0); // the client's pauses between attempts at their shortest
  });
  afterEach(async () => {
    await live.close();
    await server.goAway();
    vi.restoreAllMocks();
  });

  const start = async (mode: SyncMode, opts: { host?: string; trouble?: Trouble; gone?: boolean; onlyListing?: boolean } = {}): Promise<void> => {
    const cloud = new FakeCloud();
    cloud.put("there.txt", "one");
    server = new CloudServer(cloud, opts.host);
    await server.listen();
    server.trouble = opts.trouble ?? null;
    server.onlyListing = opts.onlyListing ?? false;
    live = await LivePair.create(cloud, mode);
    live.prepare = (engine) => {
      const env = { ...NULL_ENV, userDataDir: engine.env.userDataDir, getSessionCookies: async () => [{ name: "dosya_session", value: "s", domain: server.host }] };
      engine.client = new RemoteClient(server.base, env);
    };
    if (opts.gone) await server.goAway();
    await live.start();
  };
  const trayLine = (): string => summarizeSyncStatus(live.engine.getStatus(), makeT("en", en, en));
  const becomes = (status: string): Promise<void> => until(`the pair to be ${status} (it is ${live.status()}: ${live.rt?.errorMessage ?? ""})`, () => live.status() === status, 40_000);
  const LISTENING: SyncMode[] = ["two-way", "pull", "pull-safe"];
  const SENDING: SyncMode[] = ["push", "push-safe"];

  it.each(LISTENING)("%s says offline when the server goes away, and goes on when it is back", async (mode) => {
    await start(mode);
    await live.idle();
    expect(trayLine()).toBe("All synced");
    await server.goAway();
    await becomes("offline");
    expect(trayLine()).toBe("Offline");
    expect(live.rt.errorMessage).toMatch(/^Cannot connect to dosya\.dev right now/);

    await server.listen();
    live.cloud.put("later.txt", "two");
    await until("the new file", async () => (await live.disk())["later.txt"] === "two", 40_000);
    await live.idle();
    expect(trayLine()).toBe("All synced");
    expect(live.trashed).toEqual([]);
  });

  it.each(LISTENING)("%s says offline when it starts without the server, and does its first run when it is back", async (mode) => {
    await start(mode, { gone: true });
    await live.save("mine.txt", "three");
    await becomes("offline");
    expect(trayLine()).toBe("Offline");
    expect(live.log.join("\n")).not.toMatch(/Initial sync complete|Everything up to date/);

    await server.listen();
    await until("the first file", async () => (await live.disk())["there.txt"] === "one", 40_000);
    await live.idle();
    expect(trayLine()).toBe("All synced");
    expect(live.trashed).toEqual([]);
    expect(live.cloud.trash).toEqual([]);
    if (mode === "two-way") expect(live.cloud.contents()).toEqual({ "mine.txt": "three", "there.txt": "one" });
  });

  it.each(SENDING)("%s says offline when it cannot send, and sends by itself when the server is back", async (mode) => {
    await start(mode);
    await live.idle();
    await server.goAway();
    await live.save("new.txt", "four");
    await live.save("newer.txt", "five");
    await becomes("offline");
    expect(trayLine()).toBe("Offline");
    // Not a fault of these files, and not one of their five attempts.
    expect(live.errors()).toEqual([]);

    await server.listen();
    await live.engine.checkRecovery();
    await until("the files to be sent", () => live.cloud.contents()["newer.txt"] === "five" && live.cloud.contents()["new.txt"] === "four", 40_000);
    await live.idle();
    expect(trayLine()).toBe("All synced");
    expect(live.errors()).toEqual([]);
  });

  it.each(SENDING)("%s says offline when it starts without the server, with nothing to send too", async (mode) => {
    await start(mode);
    await live.save("mine.txt", "three");
    await until("the file to be sent", () => live.cloud.contents()["mine.txt"] === "three");
    await live.idle();
    await server.goAway();
    await live.restart();
    await becomes("offline");
    expect(trayLine()).toBe("Offline");
    await live.save("new.txt", "four");

    await server.listen();
    await live.engine.checkRecovery();
    await until("the file to be sent", () => live.cloud.contents()["new.txt"] === "four", 40_000);
    await live.idle();
    expect(trayLine()).toBe("All synced");
    expect(live.errors()).toEqual([]);
  });

  it("push deletes and renames on the server what was deleted and renamed here meanwhile", async () => {
    await start("push");
    for (const name of ["a.txt", "b.txt", "c.txt", "d.txt"]) await live.save(name, `the text of ${name}`.padEnd(5000));
    await until("the files to be sent", () => Object.keys(live.cloud.contents()).length === 5);
    await live.idle();
    const renamed = live.cloud.find("b.txt")!.id;
    await server.goAway();
    await rm(join(live.root, "a.txt"));
    await rename(join(live.root, "b.txt"), join(live.root, "e.txt"));
    await becomes("offline");

    await server.listen();
    await live.engine.checkRecovery();
    await until("both to reach the server", () => Object.keys(live.cloud.contents()).sort().join() === "c.txt,d.txt,e.txt,there.txt", 40_000);
    await live.idle();
    expect(live.cloud.find("e.txt")?.id).toBe(renamed);
    expect(live.cloud.trash).toEqual([`a.txt=${"the text of a.txt".padEnd(5000)}`]);
    expect(live.errors()).toEqual([]);
  });

  it.each(SENDING)("%s goes on with the other files when only one connection breaks", async (mode) => {
    await start(mode);
    await live.idle();
    server.breaks = "bad.txt";
    await live.save("bad.txt", "never arrives");
    await live.save("good.txt", "arrives");
    await until("the other file to be sent", () => live.cloud.contents()["good.txt"] === "arrives", 40_000);
    await until("the reason at the file", () => live.errors().length > 0, 40_000);
    await live.idle();
    expect(live.errors()).toMatchObject([{ filePath: "bad.txt", permanent: false }]);
    expect(trayLine()).toBe("1 file not synced");
  });

  it("notices it with a name that has several addresses, none of which answers", async () => {
    await start("two-way", { host: "localhost" });
    await live.idle();
    await server.goAway();
    await becomes("offline");
    expect(trayLine()).toBe("Offline");
    // Nothing new on the server: the check every half minute ends it.
    await server.listen();
    await sleep(100);
    await live.engine.checkRecovery();
    await live.idle();
    expect(trayLine()).toBe("All synced");
  });

  it.each([...LISTENING, ...SENDING])("%s says so when the server closes for maintenance", async (mode) => {
    await start(mode);
    await live.idle();
    server.trouble = "maintenance";
    if (mode.startsWith("push")) await live.save("new.txt", "four");
    await becomes("offline");
    expect(live.rt.errorMessage).toBe("Paused for maintenance: back soon");
    expect(trayLine()).toBe(en["sync.label.syncPausedMaintenance"]);
    server.trouble = null;
    await live.engine.checkRecovery();
    await live.idle();
    expect(trayLine()).toBe("All synced");
    if (mode.startsWith("push")) await until("the file to be sent", () => live.cloud.contents()["new.txt"] === "four");
  });

  it.each([...LISTENING, ...SENDING])("%s says so when it starts during maintenance", async (mode) => {
    await start(mode, { trouble: "maintenance" });
    if (mode.startsWith("push")) await live.save("new.txt", "four");
    await becomes("offline");
    expect(live.rt.errorMessage).toBe("Paused for maintenance: back soon");
    server.trouble = null;
    await live.engine.checkRecovery();
    await live.idle();
    expect(trayLine()).toBe("All synced");
  });

  it.each([...LISTENING, ...SENDING])("%s waits when the server asks for a break, and goes on by itself", async (mode) => {
    await start(mode);
    await live.idle();
    server.trouble = "busy";
    if (mode.startsWith("push")) await live.save("new.txt", "four");
    await becomes("rate-limited");
    expect(trayLine()).toBe("Waiting");
    server.trouble = null;
    live.cloud.put("later.txt", "two");
    await live.idle();
    expect(trayLine()).toBe("All synced");
    if (mode.startsWith("push")) await until("the file to be sent", () => live.cloud.contents()["new.txt"] === "four");
    else expect((await live.disk())["later.txt"]).toBe("two");
  });

  it.each([500, 403] as const)("a server that answers the listing with %i is not offline", async (trouble) => {
    await start("two-way");
    await live.idle();
    server.onlyListing = true;
    server.trouble = trouble;
    await until("the activity to say so", () => live.log.some((l) => l.startsWith("Could not check the server for changes")), 40_000);
    expect(live.status()).toBe("idle");
    server.trouble = null;
    live.cloud.put("later.txt", "two");
    await until("the new file", async () => (await live.disk())["later.txt"] === "two", 40_000);
  });

  it("a first run that gets an error for a listing waits for the next poll, as before", async () => {
    await start("two-way", { trouble: 403, onlyListing: true });
    await until("the activity to say so", () => live.log.some((l) => l.startsWith("Could not fetch remote state")), 40_000);
    server.trouble = null;
    await until("the first file", async () => (await live.disk())["there.txt"] === "one", 40_000);
    await live.idle();
  });
});
