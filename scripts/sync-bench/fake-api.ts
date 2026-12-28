/**
 * Sync-engine benchmark: an in-process HTTP stand-in for api.dosya.dev that
 * answers exactly the routes src/main/sync/remote-client.ts calls, with the
 * same shapes the real routes return (read from apps/api on 2026-12-27).
 *
 * It keeps file rows in memory and blobs on disk, counts every request, byte
 * and storage operation, and can inject faults. It is NOT the real server:
 * nothing here says anything about D1 or Workers CPU. What it does mirror on
 * purpose, because the client's behaviour depends on it:
 *   - PUT /api/files/:id/sync bumps updated_at (repo-d1/files.ts:429)
 *   - a re-upload of an existing name becomes a new version
 *   - delta polls filter `updated_at > since` and carry tombstones
 *   - full listings page by 5000 with an id cursor
 *   - blob downloads honour Range / If-Range and send an MD5 ETag
 */
import http from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, rm, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

export interface FakeFile {
  id: string; name: string; folderId: string; size: number; md5: string; sha256: string;
  version: number; updatedAt: number; createdAt: number; sourceModifiedAt: number | null; blob: string; isSynced: boolean;
}
export interface FakeFolder { id: string; name: string; parentId: string | null }

export interface Counters {
  requests: Record<string, number>;
  bytesIn: number;
  bytesOut: number;
  r2: { put: number; get: number; part: number; complete: number; delete: number };
  /** Rows the real server would touch, by our model of each route (see routeModel). */
  d1Writes: number;
}

export interface Faults {
  /** Abort the connection once this many body bytes of ONE upload request arrived (then clears itself). */
  abortUploadAtBytes?: number;
  /** Refuse everything with ECONNRESET-like aborts while true. */
  offline?: boolean;
  /** Session cookie values (one device each) whose connections are dropped: that device is offline, the others are not. */
  offlineCookies?: Set<string>;
}

const PAGE = 5000;
/** apps/api/src/lib/upload/part-size.ts planParts: 10 MiB under 2 GiB, 16 MiB from 2 GiB. */
export const PART_SIZE = 10 * 1024 * 1024;
export const LARGE_PART_SIZE = 16 * 1024 * 1024;
export const partSizeFor = (size: number): number => (size >= 2 * 1024 * 1024 * 1024 ? LARGE_PART_SIZE : PART_SIZE);
let clockOffsetMs = 0;
/** The server's clock, whole seconds. `FakeApi.clockOffsetMs` skews it against the devices' clocks. */
const now = (): number => Math.floor((Date.now() + clockOffsetMs) / 1000);

export class FakeApi {
  /** How far the server's clock is ahead of this process's clock (negative: behind). */
  get clockOffsetMs(): number { return clockOffsetMs; }
  set clockOffsetMs(ms: number) { clockOffsetMs = ms; }
  readonly files = new Map<string, FakeFile>();
  /** Indexes kept in step with `files`: the real server has these, and a linear scan per request made a 100k-file run O(n²). */
  private readonly byName = new Map<string, FakeFile>();
  private readonly byBlob = new Map<string, FakeFile>();
  private nameKey(folderId: string, name: string): string { return `${folderId}\u0000${name}`; }
  /** The live file called `name` in `folderId`, if any. */
  inFolder(folderId: string, name: string): FakeFile | undefined { return this.byName.get(this.nameKey(folderId, name)); }
  private indexFile(f: FakeFile): void { this.byName.set(this.nameKey(f.folderId, f.name), f); this.byBlob.set(f.blob, f); }
  private unindexFile(f: FakeFile): void { if (this.byName.get(this.nameKey(f.folderId, f.name)) === f) this.byName.delete(this.nameKey(f.folderId, f.name)); if (this.byBlob.get(f.blob) === f) this.byBlob.delete(f.blob); }
  readonly folders = new Map<string, FakeFolder>();
  readonly tombstones: { id: string; at: number; kind: "file" | "folder" }[] = [];
  readonly counters: Counters = { requests: {}, bytesIn: 0, bytesOut: 0, r2: { put: 0, get: 0, part: 0, complete: 0, delete: 0 }, d1Writes: 0 };
  readonly faults: Faults = {};
  /** name -> ms timestamp of the commit that created/updated it (for latency). */
  readonly committedAt = new Map<string, number>();
  /** sha256 of every content that went to the trash (deleted rows and replaced versions): the server keeps versions and a trash, so none of it is lost. */
  readonly trashHashes = new Set<string>();
  readonly log: string[] = [];
  /** Date.now() of the last request that reached the server (idle detection). */
  lastRequestAt = 0;
  /** The same, not counting delta polls: an idle device still polls. */
  lastBusyRequestAt = 0;
  private server: http.Server | null = null;
  private seq = 0;
  private pendingBlobs = new Map<string, { md5: string; sha256: string; size: number; blob: string }>();
  private sessions = new Map<string, { name: string; folderId: string; size: number; fileId: string | null; expectedVersion: number | null; blob: string; sourceMtime: number | null; parts: Set<number>; completing?: Promise<FakeFile> }>();
  private idem = new Map<string, { status: number; body: unknown }>();
  base = "";

  /**
   * Keep the object a new version or a delete replaced, as R2 keeps the
   * object of an older version until it is pruned: a download that was
   * handed the old object's URL still finds it. On for the fuzz (seed 10's
   * "Download failed: HTTP 404" was this fake unlinking the object under a
   * download the real server would have served); off for the bench, whose
   * 2 GB videos would fill the work folder.
   */
  keepReplacedBlobs = false;

  constructor(readonly blobDir: string, readonly rootId = "root") {
    this.folders.set(rootId, { id: rootId, name: "Root", parentId: null });
  }

  async start(): Promise<string> {
    await mkdir(this.blobDir, { recursive: true });
    this.server = http.createServer((req, res) => { this.handle(req, res).catch((err) => { this.log.push(`500 ${req.method} ${req.url}: ${err?.stack ?? err}`); if (!res.headersSent) res.writeHead(500); res.end(); }); });
    this.server.keepAliveTimeout = 65_000;
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.base;
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.server?.close(() => r()));
    this.server?.closeAllConnections?.();
  }

  /** Forget every row, blob and counter (between runs). */
  async reset(): Promise<void> {
    this.files.clear(); this.byName.clear(); this.byBlob.clear(); this.folders.clear(); this.folders.set(this.rootId, { id: this.rootId, name: "Root", parentId: null });
    this.tombstones.length = 0; this.trashHashes.clear(); this.pendingBlobs.clear(); this.sessions.clear(); this.idem.clear(); this.committedAt.clear();
    this.resetCounters();
    await rm(this.blobDir, { recursive: true, force: true });
    await mkdir(this.blobDir, { recursive: true });
  }

  resetCounters(): void {
    const c = this.counters;
    c.requests = {}; c.bytesIn = 0; c.bytesOut = 0; c.r2 = { put: 0, get: 0, part: 0, complete: 0, delete: 0 }; c.d1Writes = 0;
  }

  snapshotCounters(): Counters { return JSON.parse(JSON.stringify(this.counters)); }

  // ── Direct edits "from another device" (no HTTP) ──────────────────

  async putFile(relPath: string, bytes: Buffer, sourceModifiedAt: number | null = null): Promise<FakeFile> {
    const parts = relPath.split("/"); const name = parts.pop()!;
    let folderId = this.rootId;
    for (const p of parts) folderId = this.folderNamed(p, folderId).id;
    const blob = `b_${++this.seq}`;
    const fh = await open(join(this.blobDir, blob), "w"); await fh.writeFile(bytes); await fh.close();
    const existing = this.inFolder(folderId, name);
    return this.storeRow(existing?.id ?? null, name, folderId, bytes.length, md5(bytes), sha256(bytes), blob, sourceModifiedAt);
  }

  deleteByPath(relPath: string): boolean {
    const f = this.find(relPath); if (!f) return false;
    this.dropFile(f.id); return true;
  }

  /** Somebody renames a file on the web. */
  renameByPath(relPath: string, newName: string): boolean {
    const f = this.find(relPath); if (!f) return false;
    this.unindexFile(f); f.name = newName; this.indexFile(f); f.updatedAt = now(); this.counters.d1Writes++;
    return true;
  }

  find(relPath: string): FakeFile | undefined {
    const parts = relPath.split("/"); const name = parts.pop()!;
    let folderId: string | undefined = this.rootId;
    for (const p of parts) { folderId = [...this.folders.values()].find((d) => d.name === p && d.parentId === folderId)?.id; if (!folderId) return undefined; }
    return this.inFolder(folderId, name);
  }

  pathOf(f: FakeFile): string {
    const segs = [f.name]; let d = this.folders.get(f.folderId);
    while (d && d.id !== this.rootId) { segs.unshift(d.name); d = d.parentId ? this.folders.get(d.parentId) : undefined; }
    return segs.join("/");
  }

  /** path -> {size, sha256} of every live file. */
  tree(): Record<string, { size: number; sha256: string; version: number }> {
    const out: Record<string, { size: number; sha256: string; version: number }> = {};
    for (const f of this.files.values()) out[this.pathOf(f)] = { size: f.size, sha256: f.sha256, version: f.version };
    return out;
  }

  // ── Internals ─────────────────────────────────────────────────────

  private folderNamed(name: string, parentId: string): FakeFolder {
    let d = [...this.folders.values()].find((x) => x.name === name && x.parentId === parentId);
    if (!d) { d = { id: `d_${++this.seq}`, name, parentId }; this.folders.set(d.id, d); this.counters.d1Writes++; }
    return d;
  }

  private storeRow(id: string | null, name: string, folderId: string, size: number, md5: string, sha256: string, blob: string, sourceModifiedAt: number | null): FakeFile {
    const t = now();
    // Like the real completion doors (adoptNameHolder in upload/[sessionId]/complete.ts and the one-shot route): a new upload
    // whose name a live file in the folder already carries becomes that file's next version, never a second file of the name.
    let f = id ? this.files.get(id) : this.inFolder(folderId, name);
    if (f) {
      if (f.blob !== blob) { this.trashHashes.add(f.sha256); if (!this.keepReplacedBlobs) void unlink(join(this.blobDir, f.blob)).catch(() => {}); }
      this.unindexFile(f);
      Object.assign(f, { size, md5, sha256, blob, version: f.version + 1, updatedAt: t, sourceModifiedAt });
      this.indexFile(f);
    } else {
      f = { id: id ?? `f_${++this.seq}`, name, folderId, size, md5, sha256, version: 1, updatedAt: t, createdAt: t, sourceModifiedAt, blob, isSynced: false };
      this.files.set(f.id, f); this.indexFile(f);
    }
    this.counters.d1Writes++;
    this.committedAt.set(this.pathOf(f), Date.now());
    return f;
  }

  private dropFile(id: string): boolean {
    const f = this.files.get(id); if (!f) return false;
    this.trashHashes.add(f.sha256);
    { const g = this.files.get(id); if (g) this.unindexFile(g); } this.files.delete(id); this.tombstones.push({ id, at: now(), kind: "file" }); this.counters.d1Writes++; this.counters.r2.delete++;
    if (!this.keepReplacedBlobs) void unlink(join(this.blobDir, f.blob)).catch(() => {});
    return true;
  }

  private row(f: FakeFile, withHash: boolean): Record<string, unknown> {
    return { id: f.id, name: f.name, folder_id: f.folderId, size_bytes: f.size, mime_type: "application/octet-stream", extension: f.name.split(".").pop() ?? null,
      region: "auto", updated_at: f.updatedAt, current_version: f.version, source_modified_at: f.sourceModifiedAt, ...(withHash ? { content_hash: f.sha256 } : {}) };
  }

  private fileAnswer(f: FakeFile): Record<string, unknown> {
    return { id: f.id, name: f.name, r2_key: f.blob, size_bytes: f.size, mime_type: "application/octet-stream", extension: f.name.split(".").pop() ?? null,
      region: "auto", version: f.version, created_at: f.updatedAt, content_hash: f.sha256, hash_verified: false, etag: `"${f.md5}"` };
  }

  private count(route: string): void { this.counters.requests[route] = (this.counters.requests[route] ?? 0) + 1; if (route !== "snapshot.delta" && route !== "snapshot.summary") this.lastBusyRequestAt = Date.now(); }

  private json(res: http.ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
    const buf = Buffer.from(JSON.stringify(body));
    this.counters.bytesOut += buf.length;
    res.writeHead(status, { "Content-Type": "application/json", "Content-Length": String(buf.length), Date: new Date(now() * 1000).toUTCString(), "X-RateLimit-Remaining": "100000", "X-RateLimit-Limit": "100000", "X-RateLimit-Reset": String(now() + 60), ...extra });
    res.end(buf);
  }

  /** Read a body into a blob file, hashing as it goes. Honors abortUploadAtBytes. */
  private async sinkBody(req: http.IncomingMessage, blob: string, mode: { offset?: number } = {}): Promise<{ md5: string; sha256: string; size: number }> {
    const m = createHash("md5"); const s = createHash("sha256"); let size = 0;
    const path = join(this.blobDir, blob);
    const ws = mode.offset !== undefined ? createWriteStream(path, { flags: "r+", start: mode.offset }) : createWriteStream(path);
    await new Promise<void>((resolve, reject) => {
      req.on("data", (c: Buffer) => {
        size += c.length; this.counters.bytesIn += c.length; m.update(c); s.update(c);
        if (this.faults.abortUploadAtBytes !== undefined && size >= this.faults.abortUploadAtBytes) {
          this.faults.abortUploadAtBytes = undefined; this.log.push(`fault: aborted upload after ${size} bytes`);
          req.socket.destroy(); ws.destroy(); reject(new Error("fault-abort")); return;
        }
        if (!ws.write(c)) { req.pause(); ws.once("drain", () => req.resume()); }
      });
      req.on("end", () => ws.end());
      req.on("error", reject); ws.on("error", reject); ws.on("finish", resolve);
    });
    return { md5: m.digest("hex"), sha256: s.digest("hex"), size };
  }

  private async readJson(req: http.IncomingMessage): Promise<any> {
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
    const buf = Buffer.concat(chunks); this.counters.bytesIn += buf.length;
    return buf.length ? JSON.parse(buf.toString("utf8")) : {};
  }

  private async serveBlob(req: http.IncomingMessage, res: http.ServerResponse, f: FakeFile): Promise<void> {
    this.counters.r2.get++;
    const path = join(this.blobDir, f.blob);
    const st = await stat(path).catch(() => null);
    if (!st) { res.writeHead(404); res.end(); return; }
    const etag = `"${f.md5}"`;
    let start = 0; let status = 200;
    const range = req.headers.range; const ifRange = req.headers["if-range"];
    if (typeof range === "string") {
      const m = /^bytes=(\d+)-$/.exec(range);
      if (m && (!ifRange || ifRange === etag)) {
        start = Number(m[1]);
        if (start >= st.size) { res.writeHead(416, { "Content-Range": `bytes */${st.size}` }); res.end(); return; }
        status = 206;
      }
    }
    const len = st.size - start;
    const headers: Record<string, string> = { "Content-Type": "application/octet-stream", "Content-Length": String(len), ETag: etag, "Accept-Ranges": "bytes", "Last-Modified": new Date(f.updatedAt * 1000).toUTCString() };
    if (status === 206) headers["Content-Range"] = `bytes ${start}-${st.size - 1}/${st.size}`;
    res.writeHead(status, headers);
    const rs = createReadStream(path, { start });
    rs.on("data", (c) => { this.counters.bytesOut += c.length; });
    await new Promise<void>((resolve) => { rs.pipe(res); res.on("close", resolve); rs.on("error", () => { res.destroy(); resolve(); }); });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    this.lastRequestAt = Date.now();
    if (this.faults.offline) { req.socket.destroy(); return; }
    if (this.faults.offlineCookies?.size) {
      const cookie = /dosya_session=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
      if (cookie && this.faults.offlineCookies.has(cookie)) { req.socket.destroy(); return; }
    }
    const url = new URL(req.url ?? "/", this.base);
    const p = url.pathname; const q = url.searchParams; const method = req.method ?? "GET";
    let m: RegExpExecArray | null;

    if (p === "/api/me") { this.count("me"); return this.json(res, 200, { ok: true, user: { id: "u_bench" } }); }
    if ((m = /^\/api\/workspaces\/([^/]+)$/.exec(p))) { this.count("workspace"); return this.json(res, 200, { ok: true, workspace: { id: m[1], default_region: "auto" } }); }

    // ── blobs (presigned PUT / GET) ──
    if ((m = /^\/r2\/([^/]+)$/.exec(p))) {
      const key = m[1];
      if (method === "PUT") {
        this.count("r2.put"); this.counters.r2.put++;
        const d = await this.sinkBody(req, key);
        this.pendingBlobs.set(key, { ...d, blob: key });
        res.writeHead(200, { ETag: `"${d.md5}"` }); res.end(); return;
      }
      this.count("r2.get");
      const f = this.byBlob.get(key);
      if (f) return this.serveBlob(req, res, f);
      // An older version's object, kept (keepReplacedBlobs): served as R2 would.
      if (this.keepReplacedBlobs && await stat(join(this.blobDir, key)).catch(() => null)) return this.serveBlob(req, res, { blob: key, md5: "" } as FakeFile);
      res.writeHead(404); res.end(); return;
    }

    // ── listing ──
    if (p === "/api/sync/snapshot") {
      const root = q.get("folder_id") ?? this.rootId;
      const visibleFolders = [...this.folders.values()].filter((d) => d.id !== root && this.under(d.id, root));
      const visibleFiles = [...this.files.values()].filter((f) => this.under(f.folderId, root));
      if (q.get("summary") === "1") {
        this.count("snapshot.summary");
        return this.json(res, 200, { ok: true, root_folder_id: root, summary: { file_count: visibleFiles.length, sum_updated_at: visibleFiles.reduce((n, f) => n + f.updatedAt, 0), sum_version: visibleFiles.reduce((n, f) => n + f.version, 0) } });
      }
      const since = q.get("since") ? Number(q.get("since")) : null;
      const cursor = q.get("cursor");
      const withHash = q.get("hashes") === "1";
      let files = since !== null ? visibleFiles.filter((f) => f.updatedAt > since) : visibleFiles;
      files.sort((a, b) => (a.id < b.id ? -1 : 1));
      if (cursor) files = files.filter((f) => f.id > cursor);
      const page = files.slice(0, PAGE); const hasMore = files.length > PAGE;
      this.count(since !== null ? "snapshot.delta" : "snapshot.full");
      const body: Record<string, unknown> = { ok: true, root_folder_id: root, files: page.map((f) => this.row(f, withHash)), hasMore, nextCursor: hasMore ? page[page.length - 1].id : null };
      if (!cursor) {
        body.folders = visibleFolders.map((d) => ({ id: d.id, name: d.name, parent_id: d.parentId, file_count: 0 }));
        if (since !== null) body.deleted = { files: this.tombstones.filter((t) => t.kind === "file" && t.at > since).map((t) => t.id), folders: this.tombstones.filter((t) => t.kind === "folder" && t.at > since).map((t) => t.id) };
      } else if (!hasMore) { /* later pages carry no folders */ }
      return this.json(res, 200, body);
    }

    // ── bulk push (manifest / commit) ──
    if (p === "/api/sync/manifest" && method === "POST") {
      this.count("manifest");
      const body = await this.readJson(req);
      const uploads: unknown[] = []; let skipped = 0;
      for (const f of body.files ?? []) {
        const folderId = f.folder_id ?? this.rootId;
        const have = this.inFolder(folderId, f.name);
        if (have && have.size === f.size) { skipped++; continue; }
        const key = `u_${++this.seq}`;
        uploads.push({ relPath: f.relPath, fileId: have?.id ?? `f_${++this.seq}`, r2Key: key, name: f.name, url: `${this.base}/r2/${key}`, size: f.size, folderId, contentType: "application/octet-stream", ext: String(f.name).split(".").pop() ?? null });
      }
      return this.json(res, 200, { ok: true, uploads, skipped, refused: [] });
    }
    if (p === "/api/sync/commit" && method === "POST") {
      this.count("commit");
      const body = await this.readJson(req);
      const files: unknown[] = []; const refused: unknown[] = [];
      for (const e of body.files ?? []) {
        const blob = this.pendingBlobs.get(e.r2_key);
        if (!blob) { refused.push({ file_id: e.file_id, error: "No uploaded object for this key" }); continue; }
        this.pendingBlobs.delete(e.r2_key);
        const folderId = e.folder_id ?? this.rootId;
        const existing = this.files.get(e.file_id) ?? this.inFolder(folderId, e.name);
        if (existing && typeof e.expected_version === "number" && existing.version !== e.expected_version) { refused.push({ file_id: e.file_id, error: "version_conflict", current_version: existing.version }); continue; }
        const f = this.storeRow(existing?.id ?? e.file_id, e.name, folderId, blob.size, blob.md5, blob.sha256, blob.blob, e.source_modified_at ?? null);
        files.push({ id: f.id, current_version: f.version, updated_at: f.updatedAt });
      }
      return this.json(res, 200, { ok: true, committed: files.length, files, refused });
    }

    // ── one-shot upload ──
    if (p === "/api/upload/file" && method === "PUT") {
      this.count("upload.one-shot");
      const key = req.headers["x-dosya-idempotency-key"];
      const marker = { "X-Dosya-Upload": "1" };
      if (typeof key === "string" && this.idem.has(key)) { req.resume(); await new Promise((r) => req.on("end", r)); const a = this.idem.get(key)!; return this.json(res, a.status, a.body, marker); }
      const name = q.get("file_name")!; const folderId = q.get("folder_id") ?? this.rootId; const fileId = q.get("file_id"); const expected = q.get("expected_version");
      const target = fileId ? this.files.get(fileId) : this.inFolder(folderId, name);
      // Like lib/upload/open.ts + init-gates.ts: a version of a file that is not live (trashed by another device) is refused, never a second file of that name.
      if (fileId && !target) { req.resume(); await new Promise((r) => req.on("end", r)); return this.json(res, 404, { ok: false, error: "File not found for versioning" }, marker); }
      const blob = `b_${++this.seq}`;
      let d: { md5: string; sha256: string; size: number };
      try { d = await this.sinkBody(req, blob); } catch { return; }
      this.counters.r2.put++;
      if (target && expected !== null && target.version !== Number(expected)) { const a = { status: 409, body: { ok: false, error: "version_conflict", current_version: target.version } }; if (typeof key === "string") this.idem.set(key, a); return this.json(res, a.status, a.body, marker); }
      const srcHeader = req.headers["x-dosya-source-mtime"];
      const f = this.storeRow(target?.id ?? null, target?.name ?? name, target?.folderId ?? folderId, d.size, d.md5, d.sha256, blob, typeof srcHeader === "string" ? Number(srcHeader) || null : null);
      const a = { status: 201, body: { ok: true, file: this.fileAnswer(f) } };
      if (typeof key === "string") this.idem.set(key, a);
      return this.json(res, a.status, a.body, marker);
    }

    // ── init / PUT / parts / complete ──
    if (p === "/api/upload/init" && method === "POST") {
      this.count("upload.init");
      const b = await this.readJson(req);
      const folderId = b.folder_id ?? this.rootId;
      const target = b.file_id ? this.files.get(b.file_id) : undefined;
      if (b.file_id && !target) return this.json(res, 404, { ok: false, error: "File not found for versioning" });
      if (target && typeof b.expected_version === "number" && target.version !== b.expected_version) return this.json(res, 409, { ok: false, error: "version_conflict", current_version: target.version });
      const sid = `s_${++this.seq}`;
      const blob = `b_${++this.seq}`;
      this.sessions.set(sid, { name: b.file_name, folderId, size: b.file_size, fileId: target?.id ?? null, expectedVersion: b.expected_version ?? null, blob, sourceMtime: null, parts: new Set() });
      this.counters.d1Writes++;
      const resumable = b.file_size > 50 * 1024 * 1024 ? { part_size: partSizeFor(b.file_size), total_parts: Math.ceil(b.file_size / partSizeFor(b.file_size)), parallel_parts: true } : undefined;
      // The whole object is allocated here, once, so parts land at their offsets in any order (and a resumed part never wipes the others).
      if (resumable) { const fh = await open(join(this.blobDir, blob), "w"); await fh.truncate(b.file_size); await fh.close(); }
      return this.json(res, 200, { ok: true, session_id: sid, ...(resumable ? { resumable } : {}) });
    }
    if ((m = /^\/api\/upload\/([^/]+)\/part\/(\d+)$/.exec(p)) && method === "PUT") {
      this.count("upload.part"); this.counters.r2.part++;
      const s = this.sessions.get(m[1]); if (!s) return this.json(res, 404, { ok: false, error: "Upload session not found" });
      const n = Number(m[2]);
      try { await this.sinkBody(req, s.blob, { offset: (n - 1) * partSizeFor(s.size) }); } catch { return; }
      s.parts.add(n);
      return this.json(res, 200, { ok: true, part_number: n });
    }
    // Like apps/api/src/pages/api/upload/[sessionId]/status.ts: which parts the session holds, for a client that resumes (S5).
    if ((m = /^\/api\/upload\/([^/]+)\/status$/.exec(p)) && method === "GET") {
      this.count("upload.status");
      const s = this.sessions.get(m[1]); if (!s) return this.json(res, 404, { ok: false, error: "Upload session not found" });
      const parts = [...s.parts].sort((a, b) => a - b);
      const ps = partSizeFor(s.size);
      return this.json(res, 200, { ok: true, session_id: m[1], status: s.completing ? "complete" : parts.length ? "uploading" : "pending", size_bytes: s.size, part_size: ps, total_parts: Math.ceil(s.size / ps), bytes_uploaded: parts.length * ps, uploaded_parts: parts, has_multipart: parts.length > 0, file_id: null });
    }
    if ((m = /^\/api\/upload\/([^/]+)\/complete$/.exec(p)) && method === "POST") {
      this.count("upload.complete"); this.counters.r2.complete++;
      const s = this.sessions.get(m[1]); if (!s) return this.json(res, 404, { ok: false, error: "Upload session not found" });
      await this.readJson(req);
      const srcHeader = req.headers["x-dosya-source-mtime"];
      // Like the real route (claimForCompletion + "already complete" answers the recorded file):
      // a repeated or concurrent complete for one session yields ONE file row.
      if (!s.completing) {
        s.completing = (async () => {
          const d = await hashFileOnDisk(join(this.blobDir, s.blob));
          return this.storeRow(s.fileId, s.name, s.folderId, d.size, d.md5, d.sha256, s.blob, typeof srcHeader === "string" ? Number(srcHeader) || null : null);
        })();
        s.completing.then(() => setTimeout(() => this.sessions.delete(m![1]), 600_000).unref(), () => { s.completing = undefined; });
      } else { this.log.push(`repeat complete ${m[1]}`); this.count("upload.complete-repeat"); }
      const f = await s.completing;
      return this.json(res, 200, { ok: true, file: this.fileAnswer(f) });
    }
    if ((m = /^\/api\/upload\/([^/]+)$/.exec(p)) && method === "PUT") {
      this.count("upload.put"); this.counters.r2.put++;
      const s = this.sessions.get(m[1]); if (!s) return this.json(res, 404, { ok: false, error: "Upload session not found" });
      let d: { md5: string; sha256: string; size: number };
      try { d = await this.sinkBody(req, s.blob); } catch { return; }
      const srcHeader = req.headers["x-dosya-source-mtime"];
      const f = this.storeRow(s.fileId, s.name, s.folderId, d.size, d.md5, d.sha256, s.blob, typeof srcHeader === "string" ? Number(srcHeader) || null : null);
      this.sessions.delete(m[1]);
      return this.json(res, 200, { ok: true, file: this.fileAnswer(f) });
    }

    // ── downloads ──
    if (p === "/api/sync/download-manifest" && method === "POST") {
      this.count("download-manifest");
      const b = await this.readJson(req);
      const downloads = (b.file_ids ?? []).map((id: string) => this.files.get(id)).filter(Boolean).map((f: FakeFile) => ({ fileId: f.id, url: `${this.base}/r2/${f.blob}`, name: f.name, size: f.size }));
      return this.json(res, 200, { ok: true, downloads });
    }
    if ((m = /^\/api\/files\/([^/]+)\/download$/.exec(p))) {
      this.count("download.proxy");
      const f = this.files.get(m[1]); if (!f) { res.writeHead(404); res.end(); return; }
      return this.serveBlob(req, res, f);
    }

    // ── files ──
    if (p === "/api/files" && method === "GET") {
      this.count("files.list");
      const folderId = q.get("folder_id") ?? this.rootId; const name = q.get("q");
      const files = [...this.files.values()].filter((f) => f.folderId === folderId && (!name || f.name === name)).map((f) => this.row(f, false));
      return this.json(res, 200, { ok: true, files, folders: [], pagination: { total_pages: 1 } });
    }
    if (p === "/api/files/batch-delete" && method === "POST") {
      this.count("files.batch-delete");
      const b = await this.readJson(req);
      const deleted_ids = (b.file_ids ?? []).filter((id: string) => this.dropFile(id));
      // Like the real route: an id that is not live any more was trashed before (this fake has no other member's files).
      const already_trashed_ids = (b.file_ids ?? []).filter((id: string) => !deleted_ids.includes(id));
      return this.json(res, 200, { ok: true, deleted: deleted_ids.length, deleted_ids, ...(already_trashed_ids.length ? { already_trashed: already_trashed_ids.length, already_trashed_ids } : {}) });
    }
    if ((m = /^\/api\/files\/([^/]+)\/sync$/.exec(p)) && method === "POST") {
      this.count("files.sync-flag");
      await this.readJson(req);
      const f = this.files.get(m[1]);
      if (f) { f.isSynced = true; f.updatedAt = now(); this.counters.d1Writes++; } // repo-d1/files.ts:429 bumps updated_at
      return this.json(res, 200, { ok: true });
    }
    if ((m = /^\/api\/files\/([^/]+)\/rename$/.exec(p)) && method === "PUT") {
      this.count("files.rename");
      const b = await this.readJson(req); const f = this.files.get(m[1]);
      if (!f) return this.json(res, 404, { ok: false, error: "File not found" });
      this.unindexFile(f); f.name = b.name; this.indexFile(f); f.updatedAt = now(); this.counters.d1Writes++; return this.json(res, 200, { ok: true });
    }
    if ((m = /^\/api\/files\/([^/]+)\/move$/.exec(p)) && method === "PUT") {
      this.count("files.move");
      const b = await this.readJson(req); const f = this.files.get(m[1]);
      if (!f) return this.json(res, 404, { ok: false, error: "File not found" });
      this.unindexFile(f); f.folderId = b.folder_id ?? this.rootId; this.indexFile(f); f.updatedAt = now(); this.counters.d1Writes++; return this.json(res, 200, { ok: true });
    }
    if ((m = /^\/api\/files\/([^/]+)$/.exec(p))) {
      if (method === "DELETE") { this.count("files.delete"); return this.json(res, this.dropFile(m[1]) ? 200 : 404, { ok: true }); }
      this.count("files.get");
      const f = this.files.get(m[1]); if (!f) return this.json(res, 404, { ok: false, error: "File not found" });
      return this.json(res, 200, { ok: true, file: { id: f.id, size_bytes: f.size, content_hash: f.sha256, current_version: f.version, updated_at: f.updatedAt, name: f.name, folder_id: f.folderId } });
    }

    // ── folders ──
    if (p === "/api/folders/tree") { this.count("folders.tree"); return this.json(res, 200, { ok: true, folders: [...this.folders.values()].filter((d) => d.id !== this.rootId).map((d) => ({ id: d.id, name: d.name, parent_id: d.parentId, file_count: 0 })) }); }
    if (p === "/api/folders/batch" && method === "POST") {
      this.count("folders.batch");
      const b = await this.readJson(req);
      const folders = (b.folders ?? []).map((f: { name: string; parent_id: string | null }) => { const d = this.folderNamed(f.name, f.parent_id ?? this.rootId); return { id: d.id, name: d.name, parent_id: d.parentId }; });
      return this.json(res, 200, { ok: true, folders });
    }
    if (p === "/api/folders" && method === "POST") {
      this.count("folders.create");
      const b = await this.readJson(req); const d = this.folderNamed(b.name, b.parent_id ?? this.rootId);
      return this.json(res, 200, { ok: true, folder: { id: d.id, name: d.name, parent_id: d.parentId } });
    }
    if ((m = /^\/api\/folders\/([^/]+)\/sync$/.exec(p)) && method === "POST") { this.count("folders.sync-flag"); await this.readJson(req); return this.json(res, 200, { ok: true }); }
    if ((m = /^\/api\/folders\/([^/]+)$/.exec(p))) {
      this.count("folders.get");
      const d = this.folders.get(m[1]); if (!d) return this.json(res, 404, { ok: false, error: "Folder not found" });
      return this.json(res, 200, { ok: true, folder: { id: d.id, name: d.name, parent_id: d.parentId, is_synced: 1 } });
    }

    // ── block delta: never worth it here ──
    if (p === "/api/sync/chunks/missing" && method === "POST") { this.count("chunks.missing"); const b = await this.readJson(req); return this.json(res, 200, { ok: true, missing: b.hashes ?? [] }); }
    if (p.startsWith("/api/sync/chunks/")) { this.count("chunks.other"); await this.readJson(req).catch(() => {}); return this.json(res, 400, { ok: false, error: "not supported by the bench server" }); }

    this.count(`unknown ${method} ${p}`); this.log.push(`unknown route ${method} ${p}`);
    return this.json(res, 404, { ok: false, error: "No such route" });
  }

  private under(folderId: string, root: string): boolean {
    let id: string | null | undefined = folderId;
    while (id) { if (id === root) return true; id = this.folders.get(id)?.parentId; }
    return false;
  }
}

const md5 = (b: Buffer): string => createHash("md5").update(b).digest("hex");
const sha256 = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

async function hashFileOnDisk(path: string): Promise<{ md5: string; sha256: string; size: number }> {
  const m = createHash("md5"); const s = createHash("sha256"); let size = 0;
  for await (const c of createReadStream(path)) { m.update(c as Buffer); s.update(c as Buffer); size += (c as Buffer).length; }
  return { md5: m.digest("hex"), sha256: s.digest("hex"), size };
}

export { randomUUID };
