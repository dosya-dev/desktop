/**
 * "Keep on this Mac": the Music section's own offline cache (plan decision 9).
 *
 * Layout, one folder per signed-in account:
 *
 *   <userData>/music-cache/<accountId>/<fileId>-v<version>.<ext>
 *   <userData>/music-cache/<accountId>/index.json
 *
 * userData sits inside the sandbox container in the Mac App Store build, so
 * nothing here needs an entitlement. The sync folder and its index are not
 * used: they only cover synced folders, and live in the engine's process.
 *
 * Downloads go through the API with the session cookie, the same way
 * `file:open` does, and are pinned to a version (`?version=N`), so the file
 * on disk is exactly the version its name says. Each one streams to
 * `<name>.part` and is renamed only once complete: a dropped connection or a
 * full disk leaves no partial file and no index entry, so nothing claims to
 * be kept that is not. At most three downloads run at once, across every
 * list being kept.
 *
 * Versions. A Music item row carries no file version (the API sends none), so
 * the caller may pass `version: null`. The version is then read from the
 * file's metadata (GET /api/files/:id → current_version) and pinned. A kept
 * song's unknown version is re-checked when the last check is older than
 * REVALIDATE_MS, which is how a replaced song is found: a list page with Keep
 * on re-syncs its songs when it opens. A copy older than the version asked
 * for is downloaded again and the old file deleted; until the new one lands
 * the old one keeps playing. Offline, a kept song stays kept (it still plays);
 * a song the API says is gone (404/403) is removed.
 *
 * A list keeps a set of songs: `keep(items, listId)` makes the list's songs
 * exactly `items`, and `unkeep(ids, listId)` drops the list. A song stays on
 * disk while any list still keeps it (or it was kept without a list).
 *
 * This module has no Electron import, so it runs under node:test; the
 * session cookie and the account come in through `deps`
 * (music-cache-host.ts).
 */
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export type { KeepItem, KeepResult, KeptSong } from "./music-cache-types";
import type { KeepItem, KeepResult, KeptSong } from "./music-cache-types";

export interface MusicCacheDeps {
  /** <userData>/music-cache */
  root: string;
  /** The signed-in account, or null when nobody is. */
  accountId(): Promise<string | null>;
  /** An authenticated API request (the host adds the session cookie). */
  request(path: string, signal: AbortSignal): Promise<Response>;
  now?: () => number;
}

interface Entry {
  v: number;
  ext: string;
  file: string;
  bytes: number;
  lists: string[];
  checkedAt: number;
  keptAt: number;
  name: string;
  title: string;
  artist: string | null;
  durationMs: number | null;
  ws: string | null;
}

interface Index {
  version: 1;
  files: Record<string, Entry>;
  lists: Record<string, { at: number }>;
}

/** How long a version read from metadata is trusted before it is checked again. */
export const REVALIDATE_MS = 15 * 60_000;
/** Downloads running at once, across every keep. */
export const MAX_PARALLEL = 3;
/** A request bigger than any list may be (5000 items per list). */
const MAX_ITEMS = 5000;

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const EXT_RE = /^[a-z0-9]{1,10}$/;

/** True for a file or account id that is safe to put in a path. */
export function validId(id: unknown): id is string {
  return typeof id === "string" && ID_RE.test(id);
}

function cleanExt(ext: unknown): string {
  const e = typeof ext === "string" ? ext.toLowerCase().replace(/^\./, "") : "";
  return EXT_RE.test(e) ? e : "bin";
}

const str = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");

class Gone extends Error {}
/** The song's list was turned off (and nothing else wants it) before its turn for a slot came. */
class Unwanted extends Error {}
class HttpError extends Error {
  status: number;
  constructor(status: number) {
    super(`http ${status}`);
    this.status = status;
  }
}

function errorCode(err: unknown, signal: AbortSignal): string {
  if (signal.aborted || err instanceof Unwanted) return "cancelled";
  if (err instanceof Gone) return "not_found";
  if (err instanceof HttpError) return `http_${err.status}`;
  const code = (err as { code?: unknown })?.code ?? (err as { cause?: { code?: unknown } })?.cause?.code;
  if (code === "ENOSPC" || code === "EDQUOT") return "disk_full";
  return "network";
}

/** A counting semaphore: run(fn) waits for one of `size` slots. */
function limiter(size: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async function run<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= size) await new Promise<void>((r) => waiting.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

export class MusicCache {
  private readonly deps: MusicCacheDeps;
  private readonly slot = limiter(MAX_PARALLEL);
  /** Loaded indexes, by account. */
  private loaded = new Map<string, Promise<Index>>();
  /** Index writes, by account, one after another. */
  private writes = new Map<string, Promise<void>>();
  /** Songs being fetched, by account|fileId, so two lists sharing a song fetch it once. */
  private inflight = new Map<string, Promise<string | null>>();
  /**
   * Who is waiting on each in-flight song (account|fileId): the list ids of
   * the keeps sharing it, null for a keep without a list. A song whose every
   * claimant list was turned off is not fetched when its slot comes up.
   */
  private claims = new Map<string, (string | null)[]>();
  /** Aborted (and replaced) by clear(); every download listens to it. */
  private abort = new AbortController();
  /** Bumped by clear(): work begun before it never writes afterwards. */
  private generation = 0;

  constructor(deps: MusicCacheDeps) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private async account(): Promise<string | null> {
    const id = await this.deps.accountId();
    return validId(id) ? id : null;
  }

  private dir(account: string): string {
    return join(this.deps.root, account);
  }

  private index(account: string): Promise<Index> {
    let p = this.loaded.get(account);
    if (!p) {
      p = this.load(account);
      this.loaded.set(account, p);
    }
    return p;
  }

  /** Read the index, dropping entries whose file is gone and files no entry names (.part leftovers included). */
  private async load(account: string): Promise<Index> {
    const dir = this.dir(account);
    const index: Index = { version: 1, files: {}, lists: {} };
    try {
      const raw = JSON.parse(await readFile(join(dir, "index.json"), "utf8")) as Partial<Index>;
      for (const [id, e] of Object.entries(raw.files ?? {})) {
        // The name on disk is rebuilt from checked parts only: a tampered index.json must not point outside the folder.
        if (!validId(id) || !e || !Number.isInteger(e.v) || e.v < 1) continue;
        if (typeof e.file !== "string" || e.file !== `${id}-v${e.v}.${cleanExt(e.ext)}`) continue;
        if (!existsSync(join(dir, e.file))) continue;
        index.files[id] = {
          v: e.v, ext: cleanExt(e.ext), file: e.file, bytes: Number(e.bytes) || 0,
          lists: Array.isArray(e.lists) ? e.lists.filter(validId) : [],
          checkedAt: Number(e.checkedAt) || 0, keptAt: Number(e.keptAt) || 0,
          name: str(e.name, 500), title: str(e.title, 500), artist: e.artist ? str(e.artist, 500) : null,
          durationMs: typeof e.durationMs === "number" ? e.durationMs : null,
          ws: validId(e.ws) ? e.ws : null,
        };
      }
      for (const [id, l] of Object.entries(raw.lists ?? {})) if (validId(id)) index.lists[id] = { at: Number(l?.at) || 0 };
    } catch {
      // No index yet, or an unreadable one: start empty (the sweep below removes its files).
    }
    try {
      const named = new Set(Object.values(index.files).map((e) => e.file));
      for (const f of await readdir(dir)) {
        if (f === "index.json" || named.has(f)) continue;
        await rm(join(dir, f), { force: true, recursive: true }).catch(() => {});
      }
    } catch {
      // No folder yet.
    }
    return index;
  }

  private persist(account: string, index: Index): Promise<void> {
    const prev = this.writes.get(account) ?? Promise.resolve();
    const gen = this.generation;
    const next = prev.then(async () => {
      if (gen !== this.generation) return;
      const dir = this.dir(account);
      await mkdir(dir, { recursive: true });
      const tmp = join(dir, "index.json.tmp");
      await writeFile(tmp, JSON.stringify(index), { mode: 0o600 });
      if (gen !== this.generation) { await rm(tmp, { force: true }); return; }
      await rename(tmp, join(dir, "index.json"));
    }).catch((err) => {
      console.warn("[music-cache] index write failed:", err);
    });
    this.writes.set(account, next);
    return next;
  }

  /**
   * Keep `items` on this Mac. With `listId`, the list's kept songs become
   * exactly these: songs it no longer has lose its claim (and are deleted when
   * no other list keeps them).
   */
  async keep(items: KeepItem[], listId?: string): Promise<KeepResult> {
    const list = Array.isArray(items) ? items.slice(0, MAX_ITEMS) : [];
    const account = await this.account();
    if (!account) return { kept: 0, failed: list.length, errors: list.length ? ["not_signed_in"] : [] };
    const gen = this.generation;
    const index = await this.index(account);
    const lid = validId(listId) ? listId : null;
    if (lid) index.lists[lid] = { at: this.now() };

    const errors = new Set<string>();
    let kept = 0;
    let failed = 0;
    const wanted = new Set<string>();
    await Promise.all(list.map(async (item) => {
      const fileId = item?.fileId;
      const version = item?.version;
      if (!validId(fileId) || (version !== null && !(Number.isInteger(version) && version >= 1))) {
        failed++;
        errors.add("invalid");
        return;
      }
      wanted.add(fileId);
      const code = await this.keepOne(account, index, item, gen, lid);
      if (gen !== this.generation) { failed++; errors.add("cancelled"); return; }
      if (code === null) {
        kept++;
        const e = index.files[fileId];
        // Not when the list was turned off while this song downloaded (unkeep removed it).
        if (e && lid && index.lists[lid] && !e.lists.includes(lid)) e.lists.push(lid);
      } else {
        failed++;
        errors.add(code);
      }
    }));

    if (gen !== this.generation) return { kept: 0, failed: list.length, errors: ["cancelled"] };
    if (lid && !index.lists[lid]) {
      // Turned off while it ran: what it downloaded for nobody goes again.
      for (const id of wanted) if (index.files[id]?.lists.length === 0) await this.drop(account, index, id);
      await this.persist(account, index);
      return { kept: 0, failed: 0, errors: ["cancelled"] };
    }
    if (lid) {
      for (const [id, e] of Object.entries(index.files)) {
        if (wanted.has(id) || !e.lists.includes(lid)) continue;
        e.lists = e.lists.filter((l) => l !== lid);
        if (e.lists.length === 0) await this.drop(account, index, id);
      }
    }
    await this.persist(account, index);
    return { kept, failed, errors: [...errors] };
  }

  /** One song: null when it is kept (now or already), else the failure code. Shared by concurrent keeps of the same song. */
  private keepOne(account: string, index: Index, item: KeepItem, gen: number, lid: string | null): Promise<string | null> {
    const key = `${account}|${item.fileId}`;
    const claimants = this.claims.get(key) ?? [];
    claimants.push(lid);
    this.claims.set(key, claimants);
    const release = () => {
      const at = claimants.indexOf(lid);
      if (at >= 0) claimants.splice(at, 1);
      if (claimants.length === 0 && this.claims.get(key) === claimants) this.claims.delete(key);
    };
    const running = this.inflight.get(key);
    if (running) return running.finally(release);
    const p = this.fetchOne(account, index, item, gen).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p.finally(release);
  }

  /**
   * Whether anyone still wants `fileId`: a keep without a list, a waiting keep
   * whose list is still on, or a list still on that already keeps the copy on
   * disk. Turning a list off (unkeep) mid-keep makes its queued songs unwanted.
   */
  private wanted(account: string, index: Index, fileId: string): boolean {
    for (const l of this.claims.get(`${account}|${fileId}`) ?? []) if (l === null || index.lists[l]) return true;
    const e = index.files[fileId];
    return !!e && (e.lists.length === 0 || e.lists.some((l) => !!index.lists[l]));
  }

  private async fetchOne(account: string, index: Index, item: KeepItem, gen: number): Promise<string | null> {
    const { fileId } = item;
    const signal = this.abort.signal;
    /** Checked when a slot comes free, before any request: a turned-off list costs no download. */
    const inSlot = <T>(fn: () => Promise<T>) => this.slot(() => {
      if (!this.wanted(account, index, fileId)) throw new Unwanted();
      return fn();
    });
    const existing = index.files[fileId];
    let version = item.version;
    try {
      if (version === null) {
        if (existing && this.now() - existing.checkedAt < REVALIDATE_MS) {
          version = existing.v;
        } else {
          try {
            version = await inSlot(() => this.currentVersion(fileId, signal));
          } catch (err) {
            if (err instanceof Gone && gen === this.generation) {
              await this.drop(account, index, fileId);
              return "not_found";
            }
            // Offline (or the API is down): a copy already here still plays.
            if (existing && !signal.aborted && !(err instanceof HttpError) && !(err instanceof Unwanted)) return null;
            throw err;
          }
        }
      }
      if (gen !== this.generation) return "cancelled";
      const ext = cleanExt(item.ext ?? existing?.ext);
      const current = index.files[fileId];
      if (current && current.v >= version && existsSync(join(this.dir(account), current.file))) {
        // Kept already (a newer copy than asked for is kept too: the caller's version is the stale one).
        Object.assign(current, this.meta(item, current));
        if (item.version === null) current.checkedAt = this.now();
        return null;
      }
      const v = version;
      const { file, bytes } = await inSlot(() => this.download(account, fileId, v, ext, signal, gen));
      const old = index.files[fileId];
      index.files[fileId] = {
        v, ext, file, bytes,
        lists: old?.lists ?? [],
        checkedAt: this.now(),
        keptAt: this.now(),
        ...this.meta(item, old),
      };
      if (old && old.file !== file) await rm(join(this.dir(account), old.file), { force: true }).catch(() => {});
      return null;
    } catch (err) {
      return errorCode(err, signal);
    }
  }

  private meta(item: KeepItem, old: Entry | undefined): Pick<Entry, "name" | "title" | "artist" | "durationMs" | "ws"> {
    return {
      ws: validId(item.workspaceId) ? item.workspaceId : (old?.ws ?? null),
      name: str(item.name, 500) || old?.name || "",
      title: str(item.title, 500) || old?.title || str(item.name, 500) || "",
      artist: item.artist ? str(item.artist, 500) : (old?.artist ?? null),
      durationMs: typeof item.durationMs === "number" && Number.isFinite(item.durationMs) ? item.durationMs : (old?.durationMs ?? null),
    };
  }

  private async currentVersion(fileId: string, signal: AbortSignal): Promise<number> {
    const res = await this.deps.request(`/api/files/${encodeURIComponent(fileId)}`, signal);
    if (res.status === 404 || res.status === 403) {
      await res.body?.cancel().catch(() => {});
      throw new Gone();
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new HttpError(res.status);
    }
    const data = (await res.json()) as { file?: { current_version?: unknown } };
    const v = Number(data?.file?.current_version ?? 1);
    return Number.isInteger(v) && v >= 1 ? v : 1;
  }

  /** Stream one version to <name>.part, then rename. Nothing is left behind on failure. */
  private async download(
    account: string, fileId: string, version: number, ext: string, signal: AbortSignal, gen: number,
  ): Promise<{ file: string; bytes: number }> {
    const dir = this.dir(account);
    const file = `${fileId}-v${version}.${ext}`;
    const final = join(dir, file);
    const part = `${final}.part`;
    try {
      const res = await this.deps.request(`/api/files/${encodeURIComponent(fileId)}/download?version=${version}`, signal);
      if (!res.ok || !res.body) {
        await res.body?.cancel().catch(() => {});
        if (res.status === 404 || res.status === 403) throw new Gone();
        throw new HttpError(res.status);
      }
      await mkdir(dir, { recursive: true });
      await pipeline(
        Readable.fromWeb(res.body as import("node:stream/web").ReadableStream),
        createWriteStream(part, { mode: 0o600 }),
        { signal },
      );
      if (gen !== this.generation) throw new Error("cleared");
      await rename(part, final);
      const { size } = await stat(final);
      if (gen !== this.generation) {
        await rm(final, { force: true });
        throw new Error("cleared");
      }
      return { file, bytes: size };
    } catch (err) {
      await rm(part, { force: true }).catch(() => {});
      throw err;
    }
  }

  private async drop(account: string, index: Index, fileId: string): Promise<void> {
    const e = index.files[fileId];
    if (!e) return;
    delete index.files[fileId];
    await rm(join(this.dir(account), e.file), { force: true }).catch(() => {});
  }

  /**
   * Remove songs. With `listId`, the list is no longer kept and the songs
   * lose its claim; each is deleted only when nothing else keeps it.
   * Without, the songs are deleted outright.
   */
  async unkeep(fileIds: string[], listId?: string): Promise<void> {
    const account = await this.account();
    if (!account) return;
    const index = await this.index(account);
    const ids = (Array.isArray(fileIds) ? fileIds : []).filter(validId);
    if (validId(listId)) {
      delete index.lists[listId];
      for (const [id, e] of Object.entries(index.files)) {
        if (!e.lists.includes(listId)) continue;
        e.lists = e.lists.filter((l) => l !== listId);
        if (e.lists.length === 0) await this.drop(account, index, id);
      }
      for (const id of ids) {
        const e = index.files[id];
        if (e && e.lists.length === 0) await this.drop(account, index, id);
      }
    } else {
      for (const id of ids) await this.drop(account, index, id);
    }
    await this.persist(account, index);
  }

  /** The kept songs among `fileIds`, with the version on disk. */
  async kept(fileIds: string[]): Promise<Record<string, { version: number; bytes: number }>> {
    const out: Record<string, { version: number; bytes: number }> = {};
    const account = await this.account();
    if (!account) return out;
    const index = await this.index(account);
    for (const id of Array.isArray(fileIds) ? fileIds : []) {
      const e = validId(id) ? index.files[id] : undefined;
      if (e) out[id] = { version: e.v, bytes: e.bytes };
    }
    return out;
  }

  /** The lists whose Keep on this Mac is on. */
  async keptLists(): Promise<string[]> {
    const account = await this.account();
    if (!account) return [];
    return Object.keys((await this.index(account)).lists).sort();
  }

  /** Every kept song, newest first, for "On this Mac". */
  async songs(): Promise<KeptSong[]> {
    const account = await this.account();
    if (!account) return [];
    const index = await this.index(account);
    return Object.entries(index.files)
      .map(([fileId, e]) => ({
        fileId, version: e.v, bytes: e.bytes, ext: e.ext, name: e.name, title: e.title || e.name,
        artist: e.artist, durationMs: e.durationMs, keptAt: e.keptAt, workspaceId: e.ws,
      }))
      .sort((a, b) => b.keptAt - a.keptAt || a.title.localeCompare(b.title));
  }

  async usage(): Promise<{ bytes: number; files: number }> {
    const account = await this.account();
    if (!account) return { bytes: 0, files: 0 };
    const files = Object.values((await this.index(account)).files);
    return { bytes: files.reduce((n, e) => n + e.bytes, 0), files: files.length };
  }

  /** The file to serve for `dosya-media://file/<fileId>`, or null when it is not kept. */
  async pathFor(fileId: string): Promise<string | null> {
    if (!validId(fileId)) return null;
    const account = await this.account();
    if (!account) return null;
    const e = (await this.index(account)).files[fileId];
    if (!e) return null;
    const p = join(this.dir(account), e.file);
    return existsSync(p) ? p : null;
  }

  /** Delete everything, every account's folder included, and stop any download in flight. */
  async clear(): Promise<void> {
    this.generation++;
    this.abort.abort(new Error("music cache cleared"));
    this.abort = new AbortController();
    const pending = [...this.inflight.values(), ...this.writes.values()];
    this.loaded = new Map();
    this.writes = new Map();
    await Promise.allSettled(pending);
    await rm(this.deps.root, { recursive: true, force: true });
  }
}
