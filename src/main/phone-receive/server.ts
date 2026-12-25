import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import * as fsp from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import type { Identity } from "./cert.ts";
import type { ItemKey, Library } from "./library.ts";
import { FILE_KINDS, mediaExtension, type FileKind } from "./names.ts";

/**
 * The receiving end of "send photos to computer".
 *
 * A small HTTPS server that exists only while the receive screen is open. The
 * phone knows its certificate from the QR code, and the server knows the phone
 * by a token: the one in the QR code works once and is exchanged for a token
 * of the phone's own, of which only a hash is kept here.
 *
 *   POST /v1/pair   {deviceId, deviceName}   -> {token, computerName}
 *   POST /v1/hello                           -> {computerName}
 *   POST /v1/plan   {files, bytes, planning} -> {}      what this run will send
 *   POST /v1/check  {items: ItemKey[]}       -> {have: boolean[]}
 *   PUT  /v1/file   x-dosya-file, body       -> {bytes, preview?: slot}
 *   POST /v1/preview {slot, image}           -> {}      only when a file's answer asked for it
 *   POST /v1/done   {failed}                 -> {}
 */

export interface PairedDevice { id: string; name: string; tokenHash: string }

export interface ReceiveEvents {
  /** `address`: the one of this computer's that the phone came in on. */
  connected(device: PairedDevice, address: string): void;
  /** `planning`: the phone is still counting, and will say so again with more. */
  planned(files: number, bytes: number, planning: boolean): void;
  progress(bytes: number): void;
  /** Answers with a number to be sent a small picture of this file, or null. */
  received(file: { kind: FileKind; size: number; takenAt: number | null }): number | null;
  preview(slot: number, src: string): void;
  finished(failed: number): void;
}

export interface ReceiverOptions {
  identity: Identity;
  computerName: string;
  port: number;
  devices(): PairedDevice[];
  remember(device: PairedDevice): Promise<void>;
  library(device: PairedDevice): Promise<Library>;
  events: ReceiveEvents;
}

export interface Receiver {
  port: number;
  /** A fresh one-time pairing token. The one before it stops working. */
  newPairingToken(): string;
  close(): Promise<void>;
}

const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_CHECK_ITEMS = 2000;
const MAX_PREVIEW_CHARS = 100_000;
const MAX_CONNECTIONS = 32;
const MAX_FILE_BYTES = 256 * 1024 * 1024 * 1024;
/** A phone fetching an original from iCloud mid-file can be quiet for a while. */
const IDLE_MS = 120_000;
/** One disk write per network packet is slow. */
const WRITE_BYTES = 1024 * 1024;
/** How long a refused phone may go on sending before the line is cut. */
const LINGER_MS = 2000;

class Refused extends Error {
  readonly status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req as AsyncIterable<Buffer>) {
    size += part.length;
    if (size > MAX_JSON_BYTES) throw new Refused(413, "too_large");
    parts.push(part);
  }
  if (!size) return {};
  try {
    const value: unknown = JSON.parse(Buffer.concat(parts).toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* refused below */ }
  throw new Refused(400, "bad_json");
}

const text = (v: unknown, max: number): string => {
  if (typeof v !== "string" || !v || v.length > max) throw new Refused(400, "bad_request");
  return v;
};
/** Base64 of a JPEG and nothing else: it ends up in the page as a data: URL. */
const jpeg = (v: unknown): string => {
  const image = text(v, MAX_PREVIEW_CHARS);
  if (!/^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(image)) throw new Refused(400, "bad_request");
  return `data:image/jpeg;base64,${image}`;
};
const count = (v: unknown): number => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0);

function itemOf(raw: unknown): ItemKey {
  const v = (raw ?? {}) as Record<string, unknown>;
  if (!FILE_KINDS.includes(v.kind as FileKind)) throw new Refused(400, "bad_request");
  return { id: text(v.id, 200), kind: v.kind as FileKind, rev: typeof v.rev === "string" ? v.rev.slice(0, 64) : "" };
}

function reply(res: ServerResponse, status: number, body: object): void {
  if (res.headersSent || res.destroyed) return;
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": payload.length,
  });
  res.end(payload);
}

export async function startReceiver(opts: ReceiverOptions): Promise<Receiver> {
  let pairingHash: string | null = null;
  const libraries = new Map<string, Promise<Library>>();
  const writing = new Set<Promise<unknown>>();

  const libraryOf = (device: PairedDevice) => {
    let library = libraries.get(device.id);
    if (!library) {
      library = opts.library(device);
      libraries.set(device.id, library);
      library.catch(() => libraries.delete(device.id));
    }
    return library;
  };

  const tokenOf = (req: IncomingMessage) => hashToken(/^Bearer (.{1,200})$/.exec(req.headers.authorization ?? "")?.[1] ?? "");
  const deviceOf = (req: IncomingMessage): PairedDevice => {
    const hash = tokenOf(req);
    const device = opts.devices().find((d) => sameHash(d.tokenHash, hash));
    if (!device) throw new Refused(401, "not_paired");
    return device;
  };

  async function pair(req: IncomingMessage): Promise<object> {
    if (!pairingHash || !sameHash(pairingHash, tokenOf(req))) throw new Refused(401, "code_used");
    pairingHash = null; // before any await: the code opens the door once
    const body = await readJson(req);
    const token = randomBytes(32).toString("base64url");
    const device = { id: text(body.deviceId, 100), name: text(body.deviceName, 200), tokenHash: hashToken(token) };
    await opts.remember(device);
    opts.events.connected(device, req.socket.localAddress ?? "");
    return { token, computerName: opts.computerName };
  }

  async function takeFile(req: IncomingMessage, device: PairedDevice): Promise<object> {
    let meta: Record<string, unknown>;
    try {
      meta = JSON.parse(Buffer.from(String(req.headers["x-dosya-file"] ?? ""), "base64").toString("utf8")) as Record<string, unknown>;
    } catch {
      throw new Refused(400, "bad_request");
    }
    const item = itemOf(meta);
    const ext = mediaExtension(text(meta.fileName, 500));
    if (!ext) throw new Refused(415, "not_media");
    const takenAt = typeof meta.takenAt === "number" && Number.isFinite(meta.takenAt) ? meta.takenAt : null;

    const incoming = (await libraryOf(device)).begin(item, text(meta.name, 500), ext);
    if (!incoming) throw new Refused(409, "in_progress");
    let bytes = 0;
    try {
      const file = await fsp.open(incoming.tempPath, "wx");
      try {
        let batch: Buffer[] = [];
        let batched = 0;
        const write = async (rest: Buffer[]) => {
          while (rest.length) {
            let { bytesWritten } = await file.writev(rest);
            if (!bytesWritten) throw new Error("nothing written");
            while (rest.length && bytesWritten >= rest[0].length) bytesWritten -= rest.shift()!.length;
            if (rest.length && bytesWritten) rest[0] = rest[0].subarray(bytesWritten);
          }
        };
        // One batch goes to disk while the next comes in from the network.
        let writing: Promise<unknown> = Promise.resolve();
        const flush = async () => {
          const failed = await writing;
          if (failed) throw failed;
          writing = write(batch).then(() => undefined, (err: unknown) => err);
          batch = [];
          batched = 0;
        };
        // Throws when the phone goes away before the last chunk, so a cut file
        // never reaches commit(). The request outlives a failed write, because
        // the phone still has to hear that the disk is full.
        for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
          bytes += chunk.length;
          opts.events.progress(chunk.length);
          if (bytes > MAX_FILE_BYTES) throw new Refused(413, "too_large");
          batch.push(chunk);
          batched += chunk.length;
          if (batched >= WRITE_BYTES) await flush();
        }
        await flush();
        const failed = await writing;
        if (failed) throw failed;
      } finally {
        await file.close();
      }
      if (!req.complete) throw new Error("cut");
      if (!bytes) throw new Refused(400, "empty");
      await incoming.commit(bytes, takenAt);
      const slot = opts.events.received({ kind: item.kind, size: bytes, takenAt });
      return slot === null ? { bytes } : { bytes, preview: slot };
    } catch (err) {
      if (bytes) opts.events.progress(-bytes);
      await incoming.discard();
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOSPC" || code === "EDQUOT") throw new Refused(507, "disk_full");
      if (code === "EFBIG") throw new Refused(413, "too_large");
      throw err;
    }
  }

  async function route(req: IncomingMessage): Promise<object> {
    const at = `${req.method} ${req.url}`;
    if (at === "POST /v1/pair") return pair(req);
    const device = deviceOf(req);
    switch (at) {
      case "PUT /v1/file": return takeFile(req, device);
      case "POST /v1/hello":
        await readJson(req);
        opts.events.connected(device, req.socket.localAddress ?? "");
        return { computerName: opts.computerName };
      case "POST /v1/plan": {
        const body = await readJson(req);
        opts.events.planned(count(body.files), count(body.bytes), body.planning === true);
        return {};
      }
      case "POST /v1/preview": {
        const body = await readJson(req);
        opts.events.preview(count(body.slot), jpeg(body.image));
        return {};
      }
      case "POST /v1/check": {
        const { items } = await readJson(req);
        if (!Array.isArray(items) || items.length > MAX_CHECK_ITEMS) throw new Refused(400, "bad_request");
        return { have: await (await libraryOf(device)).has(items.map(itemOf)) };
      }
      case "POST /v1/done":
        opts.events.finished(count((await readJson(req)).failed));
        return {};
      default: throw new Refused(404, "not_found");
    }
  }

  const server: Server = createServer(
    { key: opts.identity.key, cert: opts.identity.cert, minVersion: "TLSv1.2", ALPNProtocols: ["http/1.1"], highWaterMark: 1024 * 1024 },
    (req, res) => {
      const work = route(req).then(
        (body) => reply(res, 200, body),
        (err: unknown) => {
          const refused = err instanceof Refused ? err : null;
          if (!refused && !req.destroyed) console.error("[phone-receive]", (err as Error)?.message);
          reply(res, refused?.status ?? 500, { error: refused?.message ?? "failed" });
          // Cutting the line at once (which "connection: close" would do) loses
          // the answer on its way out, so what the phone was still sending is
          // thrown away for a moment.
          if (!req.complete) {
            req.on("error", () => {});
            req.resume();
            setTimeout(() => req.destroy(), LINGER_MS).unref();
          }
        },
      );
      writing.add(work);
      void work.finally(() => writing.delete(work));
    },
  );
  server.maxConnections = MAX_CONNECTIONS;
  server.requestTimeout = 0; // a long video takes as long as it takes; IDLE_MS catches a dead phone
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = IDLE_MS;
  server.setTimeout(IDLE_MS, (socket) => socket.destroy());
  server.on("tlsClientError", () => {}); // a port scan is not an error of ours

  const listen = (port: number) =>
    new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "0.0.0.0", () => { server.off("error", reject); resolve(); });
    });
  // The same port as last time lets a remembered phone find us; any port will do.
  await listen(opts.port).catch((err: NodeJS.ErrnoException) => {
    if (opts.port && (err.code === "EADDRINUSE" || err.code === "EACCES")) return listen(0);
    throw err;
  });

  return {
    port: (server.address() as AddressInfo).port,
    newPairingToken() {
      const token = randomBytes(32).toString("base64url");
      pairingHash = hashToken(token);
      return token;
    },
    async close() {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
      await Promise.allSettled([...writing]); // half-written files are removed by now
    },
  };
}
