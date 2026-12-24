import type { RemoteFileInfo, RemoteFolderInfo, SyncFileRecord } from "./types";
import { indexPathKey, type RemoteFileRow, type RemoteFolderRow, type SyncIndex } from "./index-db";
import { buildRemotePaths } from "./remote-paths";
import { WithheldFolders } from "./withheld-folders";
import { normalizeRel } from "./paths";
import {
  addEntry,
  emptyFingerprint,
  fileEntryHash,
  fingerprintText,
  folderEntryHash,
  type Fingerprint,
} from "./remote-fingerprint";

/**
 * The remote listing as the reconciler reads it, whichever way it is held.
 *
 * Two holders implement it:
 *  - MapRemoteListing wraps the in-memory snapshot (pull modes, the push-mode
 *    pre-population, tests). It resolves paths the way remote-paths.ts always
 *    has.
 *  - SqliteRemoteStore keeps the files on disk (index-db's remote_files) and
 *    only the folders in memory. A two-way pair at a million files used to
 *    hold the listing (~400 bytes a file) plus about eight maps per reconcile
 *    on top; reads here are row lookups and streamed iteration instead.
 *
 * Folders stay in memory in both: there are an order of magnitude fewer of
 * them than files, every path is built from them, and keeping them as one Map
 * preserves the exact replace-on-full / merge-on-delta semantics the poller
 * has always had.
 */
export interface ListedFile {
  readonly id: string;
  readonly name: string;
  readonly folderId: string | null;
  readonly sizeBytes: number;
  readonly updatedAt: number;
  readonly version: number;
  /** Path from the folder chain (NFC names), or null when a folder in the chain is not listed. */
  readonly relPath: string | null;
  /** The whole server object. For a stored row it is built on first read. */
  readonly info: RemoteFileInfo;
}

function listedFromInfo(info: RemoteFileInfo, relPath: string | null): ListedFile {
  return {
    id: info.id, name: info.name, folderId: info.folder_id, sizeBytes: info.size_bytes,
    updatedAt: info.updated_at, version: info.current_version, relPath, info,
  };
}

export interface RemoteListing {
  readonly listingKind: "map" | "sqlite";
  fileCount(): number;
  getFile(remoteId: string): RemoteFileInfo | undefined;
  hasFile(remoteId: string): boolean;
  /** The folder listing (in memory). Do not mutate. */
  readonly folders: Map<string, RemoteFolderInfo>;
  /** folderId -> relative path, for every folder whose chain resolved. */
  folderPaths(): Map<string, string>;
  /** Every listed file with its resolved path, in listing order. */
  iterFiles(): Iterable<ListedFile>;
  /** One listed file with its resolved path. */
  getListed(remoteId: string): ListedFile | undefined;
  /** Just the resolved path of one listed file (cheaper than getListed). */
  pathFor(remoteId: string): { relPath: string | null } | undefined;
  /** Listed files whose RESOLVED path has this key (pathKey form). */
  filesAtKey(key: string): ListedFile[];
  /** Listed files whose resolved path is strictly under a folder key. */
  filesUnderKey(dirKey: string): ListedFile[];
  /** Listed files whose folder chain did not resolve, in listing order. */
  unresolvedFiles(): Iterable<RemoteFileInfo>;
  /** Resolved path keys held by more than one listed file. */
  collidingKeys(): Iterable<string>;
  /** Optional batched filesAtKey: every listed file at any of these keys (per key in filesAtKey's order). */
  filesAtKeys?(keys: readonly string[]): ListedFile[];
  /** Optional batched getListed: the listed files of these ids (absent ids missing). */
  listedByIds?(ids: readonly string[]): ListedFile[];
  /** Optional: the topmost locked folders this listing leaves out (withheld-folders.ts). */
  withheldIds?(): ReadonlySet<string>;
  /** Optional: whether what is in this folder is left out because of a lock. */
  isWithheld?(folderId: string | null): boolean;
}

export interface RemoteSnapshotMaps {
  files: Map<string, RemoteFileInfo>;
  folders: Map<string, RemoteFolderInfo>;
}

export function isRemoteListing(x: unknown): x is RemoteListing {
  return typeof x === "object" && x !== null && "listingKind" in x;
}

/** Either holder, as a listing. */
export function toListing(x: RemoteSnapshotMaps | RemoteListing, rootFolderId: string | null): RemoteListing {
  return isRemoteListing(x) ? x : new MapRemoteListing(x, rootFolderId);
}

// ── In memory ────────────────────────────────────────────────────────

export class MapRemoteListing implements RemoteListing {
  readonly listingKind = "map" as const;
  readonly folders: Map<string, RemoteFolderInfo>;
  private readonly files: Map<string, RemoteFileInfo>;
  private readonly paths: ReturnType<typeof buildRemotePaths>;
  private byKey: Map<string, string[]> | null = null;

  constructor(snapshot: RemoteSnapshotMaps, rootFolderId: string | null) {
    this.files = snapshot.files;
    this.folders = snapshot.folders;
    this.paths = buildRemotePaths(snapshot.files, snapshot.folders, rootFolderId, normalizeRel);
  }

  fileCount(): number { return this.files.size; }
  getFile(id: string): RemoteFileInfo | undefined { return this.files.get(id); }
  hasFile(id: string): boolean { return this.files.has(id); }
  folderPaths(): Map<string, string> { return this.paths.folderPathMap; }

  *iterFiles(): Iterable<ListedFile> {
    for (const [id, info] of this.files) yield listedFromInfo(info, this.paths.filePathMap.get(id) ?? null);
  }

  getListed(id: string): ListedFile | undefined {
    const info = this.files.get(id);
    return info ? listedFromInfo(info, this.paths.filePathMap.get(id) ?? null) : undefined;
  }

  pathFor(id: string): { relPath: string | null } | undefined {
    return this.files.has(id) ? { relPath: this.paths.filePathMap.get(id) ?? null } : undefined;
  }

  private keyIndex(): Map<string, string[]> {
    if (!this.byKey) {
      this.byKey = new Map();
      for (const [id, relPath] of this.paths.filePathMap) {
        const key = indexPathKey(relPath);
        const list = this.byKey.get(key);
        if (list) list.push(id);
        else this.byKey.set(key, [id]);
      }
    }
    return this.byKey;
  }

  filesAtKey(key: string): ListedFile[] {
    return (this.keyIndex().get(key) ?? []).map((id) => this.getListed(id)!);
  }

  filesUnderKey(dirKey: string): ListedFile[] {
    const out: ListedFile[] = [];
    const prefix = `${dirKey}/`;
    for (const [key, ids] of this.keyIndex()) {
      if (key.startsWith(prefix)) for (const id of ids) out.push(this.getListed(id)!);
    }
    return out;
  }

  unresolvedFiles(): Iterable<RemoteFileInfo> {
    return this.paths.unknownParent;
  }

  *collidingKeys(): Iterable<string> {
    for (const [key, ids] of this.keyIndex()) if (ids.length > 1) yield key;
  }
}

// ── On disk ──────────────────────────────────────────────────────────

const CORE_KEYS = new Set(["id", "name", "folder_id", "size_bytes", "updated_at", "current_version"]);

function fpLanes(h: [number, number]): { a: number; b: number } {
  return { a: h[0] >>> 0, b: h[1] >>> 0 };
}

function mod32(n: number): number {
  const m = n % 0x100000000;
  return m < 0 ? m + 0x100000000 : m;
}

function optNum(v: unknown): number | null {
  return typeof v === "number" ? v : v == null ? null : Number(v);
}

/** A row turned back into the object the server sent. */
function rowToInfo(row: RemoteFileRow): RemoteFileInfo {
  const info: Record<string, unknown> = { id: row.remoteId, name: row.name, folder_id: row.folderId };
  if (row.size !== null) info.size_bytes = row.size;
  if (row.updatedAt !== null) info.updated_at = row.updatedAt;
  if (row.version !== null) info.current_version = row.version;
  if (row.extra !== null) Object.assign(info, JSON.parse(row.extra));
  return info as unknown as RemoteFileInfo;
}

/** A stored row as a ListedFile; the full object is only built if asked for. */
class RowListed implements ListedFile {
  private built: RemoteFileInfo | undefined;
  constructor(private readonly row: RemoteFileRow) {}
  get id(): string { return this.row.remoteId; }
  get name(): string { return this.row.name; }
  get folderId(): string | null { return this.row.folderId; }
  get sizeBytes(): number { return this.row.size as number; }
  get updatedAt(): number { return this.row.updatedAt as number; }
  get version(): number { return this.row.version as number; }
  get relPath(): string | null { return this.row.relPath; }
  get info(): RemoteFileInfo {
    if (!this.built) this.built = rowToInfo(this.row);
    return this.built;
  }
}

function rowToListed(row: RemoteFileRow): ListedFile {
  return new RowListed(row);
}

/**
 * The two-way remote listing on disk, plus what the poller needs to keep it
 * current: a full listing streamed in page by page, deltas merged in one
 * transaction, the running fingerprint, and the set of ids that changed since
 * the last reconcile consumed them.
 *
 * Writes happen only through beginFull/fullFilesPage/endFull and applyDelta.
 * A full listing's file pages land as they arrive (one transaction each), but
 * nothing is REMOVED and no folder moves until endFull: a reader in between
 * sees the previous listing with some rows already updated, never a file
 * missing that is still on the server. A full listing that fails part way
 * leaves exactly that state, which the next full listing completes.
 */
export class SqliteRemoteStore implements RemoteListing {
  readonly listingKind = "sqlite" as const;
  folders = new Map<string, RemoteFolderInfo>();
  private folderPath = new Map<string, string>();
  private fileFp: Fingerprint = emptyFingerprint();
  private folderFp: Fingerprint = emptyFingerprint();
  private files = 0;
  private gen: number;
  private nextSeq: number;
  private pendingFolders: RemoteFolderInfo[] | null = null;
  private inFull = false;
  /** This full listing started from an empty table. */
  private freshFull = false;
  /** What is in the locked folders this listing leaves out. */
  private withheld: WithheldFolders;
  private readonly db: SyncIndex;
  private readonly pairId: string;
  private readonly rootFolderId: string | null;

  constructor(db: SyncIndex, pairId: string, rootFolderId: string | null) {
    this.db = db;
    this.pairId = pairId;
    this.rootFolderId = rootFolderId;
    // A listing taken under another remote root (the pair now syncs a
    // different server folder) is not this pair's listing any more: its
    // rows would resolve to live paths under the new root (files that sat
    // directly in the old root keep their bare names) until a full listing
    // swept them. Start over instead; the next listing is a first one.
    const storedRoot = db.getMeta(this.rootKey());
    const root = rootFolderId ?? "";
    if (storedRoot !== root) {
      db.transaction(() => {
        if (storedRoot !== undefined) {
          db.clearRemoteListing(pairId);
          db.deleteMeta(this.allDirtyKey());
          db.deleteMeta(this.withheldKey());
        }
        db.setMeta(this.rootKey(), root);
      });
    }
    this.withheld = this.savedWithheld();
    this.gen = Number(db.getMeta(this.genKey()) ?? "0");
    this.nextSeq = db.maxRemoteChangeSeq(pairId) + 1;
    for (const row of db.listRemoteFolders(pairId)) {
      this.folders.set(row.remoteId, {
        id: row.remoteId, name: row.name, parent_id: row.parentId, file_count: row.fileCount,
      });
    }
    // Paths are recomputed rather than trusted: the stored ones are only a
    // cache of the same computation, and a root change would invalidate them.
    const stored = new Map(db.listRemoteFolders(pairId).map((r) => [r.remoteId, r.relPath] as const));
    this.db.transaction(() => this.reresolveFolders(stored, false));
    const sums = db.remoteFingerprintSums(pairId);
    this.fileFp = { a: mod32(sums.files.a), b: mod32(sums.files.b) };
    this.files = sums.files.n;
    this.recomputeFolderFp();
  }

  private genKey(): string { return `remote_gen:${this.pairId}`; }
  private allDirtyKey(): string { return `remote_all_dirty:${this.pairId}`; }
  private rootKey(): string { return `remote_root:${this.pairId}`; }
  private withheldKey(): string { return `remote_withheld:${this.pairId}`; }

  // ── RemoteListing ──

  fileCount(): number { return this.files; }
  getFile(id: string): RemoteFileInfo | undefined {
    const row = this.db.getRemoteFile(this.pairId, id);
    return row ? rowToInfo(row) : undefined;
  }
  hasFile(id: string): boolean { return this.db.hasRemoteFile(this.pairId, id); }
  folderPaths(): Map<string, string> { return this.folderPath; }
  *iterFiles(): Iterable<ListedFile> {
    for (const row of this.db.iterRemoteFiles(this.pairId)) yield rowToListed(row);
  }
  getListed(id: string): ListedFile | undefined {
    const row = this.db.getRemoteFile(this.pairId, id);
    return row ? rowToListed(row) : undefined;
  }
  pathFor(id: string): { relPath: string | null } | undefined {
    return this.db.remoteFilePath(this.pairId, id);
  }
  filesAtKey(key: string): ListedFile[] {
    return this.db.remoteFilesAtKey(this.pairId, key).map(rowToListed);
  }
  filesUnderKey(dirKey: string): ListedFile[] {
    return this.db.remoteFilesUnderKey(this.pairId, dirKey).map(rowToListed);
  }
  filesAtKeys(keys: readonly string[]): ListedFile[] {
    return this.db.remoteFilesAtKeys(this.pairId, keys).map(rowToListed);
  }
  listedByIds(ids: readonly string[]): ListedFile[] {
    return this.db.getRemoteFilesByIds(this.pairId, ids).map(rowToListed);
  }
  *unresolvedFiles(): Iterable<RemoteFileInfo> {
    for (const row of this.db.iterUnresolvedRemoteFiles(this.pairId)) yield rowToInfo(row);
  }
  collidingKeys(): Iterable<string> {
    return this.db.collidingRemoteKeys(this.pairId);
  }

  /**
   * Listed files whose base row is missing or out of step, in listing
   * order, read a page at a time (see SyncIndex.remoteFilesOutOfStepPage).
   */
  *filesOutOfStep(pageSize = 1000): Iterable<ListedFile> {
    let after = 0;
    while (true) {
      const page = this.db.remoteFilesOutOfStepPage(this.pairId, after, pageSize);
      for (const { rowid, row } of page) {
        after = rowid;
        yield rowToListed(row);
      }
      if (page.length < pageSize) return;
    }
  }

  /** Base rows of this pair whose remote id is not listed. */
  baseNotListed(): SyncFileRecord[] {
    return this.db.filesNotListed(this.pairId);
  }

  /** How many base rows of this pair are not listed (one anti-join count). */
  baseNotListedCount(): number {
    return this.db.countFilesNotListed(this.pairId);
  }

  /** baseNotListed a page at a time, by base rowid. */
  *baseNotListedPages(pageSize = 1000): Iterable<SyncFileRecord[]> {
    let after = 0;
    while (true) {
      const page = this.db.filesNotListedPage(this.pairId, after, pageSize);
      if (page.length === 0) return;
      after = page[page.length - 1].rowid;
      yield page.map((p) => p.record);
      if (page.length < pageSize) return;
    }
  }

  // ── Locked folders ──

  withheldIds(): ReadonlySet<string> { return this.withheld.ids(); }
  isWithheld(folderId: string | null): boolean { return this.withheld.has(folderId); }

  /** Whether a delta shows a folder open that was locked: what is in it has to be listed anew. */
  hasOpened(withheld: ReadonlySet<string>, folders: Iterable<{ id: string }>): boolean {
    return this.withheld.opened(withheld, folders);
  }

  private savedWithheld(): WithheldFolders {
    return new WithheldFolders(this.rootFolderId, this.db.getMeta(this.withheldKey()));
  }

  private saveWithheld(): void {
    if (this.withheld.ids().size > 0) this.db.setMeta(this.withheldKey(), this.withheld.save());
    else this.db.deleteMeta(this.withheldKey());
  }

  /** Called while the folder set is still the one from before the lock. */
  private noteWithheld(ids: ReadonlySet<string>): boolean {
    const pairId = this.pairId;
    const db = this.db;
    return this.withheld.note(ids, this.folders, function* () {
      for (const r of db.iterFiles(pairId)) yield r.remoteFolderId;
    });
  }

  /** Which full listing this store last began (bumped by beginFull). */
  listingGeneration(): number {
    return this.gen;
  }

  /** Resolved paths of listed files under a folder key ("" = all), streamed. */
  relPathsUnderKey(dirKey: string): Iterable<string> {
    return this.db.iterRemoteRelPathsUnderKey(this.pairId, dirKey);
  }

  /** Remove this listing from disk entirely (a temporary seed listing). */
  discard(): void {
    this.db.clearRemoteListing(this.pairId);
    this.db.deleteMeta(this.genKey());
    this.db.deleteMeta(this.allDirtyKey());
    this.db.deleteMeta(this.rootKey());
    this.db.deleteMeta(this.withheldKey());
    this.withheld = this.savedWithheld();
    this.folders = new Map();
    this.folderPath = new Map();
    this.files = 0;
    this.fileFp = emptyFingerprint();
    this.folderFp = emptyFingerprint();
  }

  /** Whether the server's summary=1 aggregate equals this listing's own. */
  matchesSummary(summary: { fileCount: number; sumUpdatedAt: number; sumVersion: number }): boolean {
    const mine = this.db.remoteAggregates(this.pairId);
    return mine.fileCount === summary.fileCount && mine.sumUpdatedAt === summary.sumUpdatedAt && mine.sumVersion === summary.sumVersion;
  }

  // ── Fingerprint ──

  /** The poller's change fingerprint, same text the in-memory snapshot hashed to. */
  fingerprint(): string {
    const fp = { a: (this.fileFp.a + this.folderFp.a) >>> 0, b: (this.fileFp.b + this.folderFp.b) >>> 0 };
    return fingerprintText(fp, this.files, this.folders.size);
  }

  private recomputeFolderFp(): void {
    const fp = emptyFingerprint();
    for (const d of this.folders.values()) addEntry(fp, folderEntryHash(d), 1);
    this.folderFp = fp;
  }

  // ── Change tracking (for planning only what moved) ──

  /** True when every listed id must be treated as changed (first listing ever). */
  allDirty(): boolean {
    return this.db.getMeta(this.allDirtyKey()) === "1";
  }

  /**
   * Record a change. Only the pair's very first listing skips this (every
   * row is new and the full reconcile it forces reads them all). Everything
   * after it is marked even while all-dirty is still set: a full reconcile
   * captures its sequence point and clears all-dirty when it finishes, so a
   * delta that lands while it runs must survive as a change, or the next
   * (incremental) plan never sees it.
   */
  private mark(kind: "file" | "folder", id: string, oldPath: string | null): void {
    if (this.firstListing) return;
    this.db.markRemoteChange(this.pairId, kind, id, oldPath, this.nextSeq++);
  }
  /** Between beginFull and endFull of the pair's first listing ever. */
  private firstListing = false;

  /** Pending changes, oldest first, at most `limit`. */
  changes(limit: number) {
    return this.db.listRemoteChanges(this.pairId, limit);
  }
  changeCount(): number {
    return this.db.countRemoteChanges(this.pairId);
  }
  /** The newest pending change's sequence number (0 when none). */
  maxChangeSeq(): number {
    return this.db.maxRemoteChangeSeq(this.pairId);
  }

  /**
   * A reconcile planned from these changes and finished: forget them, up to
   * and including `uptoSeq` (changes recorded while it ran stay). With no
   * argument, everything goes. `clearAllDirty` also ends the first-listing
   * state; a full reconcile that started in it passes true.
   */
  consumeChanges(uptoSeq?: number, clearAllDirty = uptoSeq === undefined): void {
    this.db.transaction(() => {
      this.db.clearRemoteChanges(this.pairId, uptoSeq);
      if (clearAllDirty) this.db.deleteMeta(this.allDirtyKey());
    });
  }

  // ── Ingest ──

  private toRow(f: RemoteFileInfo): RemoteFileRow {
    const extraObj: Record<string, unknown> = {};
    let hasExtra = false;
    for (const k of Object.keys(f)) {
      if (CORE_KEYS.has(k)) continue;
      const v = (f as unknown as Record<string, unknown>)[k];
      if (v === undefined) continue;
      extraObj[k] = v;
      hasExtra = true;
    }
    const name = String(f.name);
    const nameNfc = normalizeRel(name);
    const folderId = f.folder_id ?? null;
    let relPath: string | null;
    if (!folderId || folderId === this.rootFolderId) relPath = nameNfc;
    else {
      const dir = this.folderPath.get(folderId);
      relPath = dir === undefined ? null : `${dir}/${nameNfc}`;
    }
    const fp = fpLanes(fileEntryHash(f));
    return {
      remoteId: f.id,
      folderId,
      name,
      nameNfc,
      nameKey: indexPathKey(name),
      relPath,
      pathKey: relPath === null ? null : indexPathKey(relPath),
      size: optNum(f.size_bytes),
      updatedAt: optNum(f.updated_at),
      version: optNum(f.current_version),
      extra: hasExtra ? JSON.stringify(extraObj) : null,
      fpA: fp.a,
      fpB: fp.b,
    };
  }

  /** Write one file row; keeps the fingerprint and change set current. */
  private putFile(f: RemoteFileInfo, gen: number): void {
    const row = this.toRow(f);
    if (this.freshFull) {
      // The pair had no listing at all: nothing to compare against, so one
      // plain insert per row (a repeated id falls through to the full path).
      if (this.db.insertRemoteFileIfAbsent(this.pairId, row, gen)) {
        this.files++;
        addEntry(this.fileFp, [row.fpA, row.fpB], 1);
        return;
      }
    }
    if (this.db.touchRemoteFileIfSame(this.pairId, row, gen)) return;
    const prev = this.db.getRemoteFile(this.pairId, row.remoteId);
    if (prev) addEntry(this.fileFp, [prev.fpA, prev.fpB], -1);
    else this.files++;
    addEntry(this.fileFp, [row.fpA, row.fpB], 1);
    this.db.upsertRemoteFile(this.pairId, row, gen);
    this.mark("file", row.remoteId, null);
  }

  private dropFile(id: string): void {
    const prev = this.db.getRemoteFile(this.pairId, id);
    if (!prev) return;
    addEntry(this.fileFp, [prev.fpA, prev.fpB], -1);
    this.files--;
    this.db.deleteRemoteFile(this.pairId, id);
    this.mark("file", id, null);
  }

  /** Start a full listing. Rows it does not see are swept by endFull. */
  beginFull(): void {
    this.gen += 1;
    this.db.setMeta(this.genKey(), String(this.gen));
    this.pendingFolders = null;
    this.inFull = true;
    // The first listing this pair ever had: every row is new, and marking a
    // million of them one by one buys nothing a full reconcile does not.
    this.freshFull = this.files === 0 && this.folders.size === 0;
    if (this.freshFull) this.db.setMeta(this.allDirtyKey(), "1");
    this.firstListing = this.freshFull;
  }

  /** The full listing's folders (they arrive with the first page). Applied at endFull. */
  fullFolders(folders: RemoteFolderInfo[]): void {
    this.pendingFolders = folders;
  }

  /** One page of the full listing, in one transaction. */
  fullFilesPage(files: RemoteFileInfo[]): void {
    if (!this.inFull) throw new Error("fullFilesPage outside a full listing");
    this.inTransaction(() => {
      for (const f of files) this.putFile(f, this.gen);
    });
  }

  /**
   * The full listing completed: sweep unseen rows and move to its folder set.
   * `withheld` are the locked folders it left out.
   */
  endFull(withheld: ReadonlySet<string> = new Set()): void {
    if (!this.inFull) return;
    this.inFull = false;
    this.freshFull = false;
    const folders = this.pendingFolders ?? [];
    this.pendingFolders = null;
    try {
      this.inTransaction(() => {
        this.noteWithheld(withheld);
        for (const id of this.db.staleRemoteFileIds(this.pairId, this.gen)) this.dropFile(id);
        // Authoritative: the full listing's folder set replaces the map, in its order.
        const before = new Map(this.folderPath);
        this.folders = new Map(folders.map((d) => [d.id, d] as const));
        this.reresolveFolders(before, true);
        this.withheld.settle(withheld, this.folders);
        this.saveWithheld();
      });
      this.recomputeFolderFp();
    } finally {
      this.firstListing = false;
    }
  }

  /** A full listing failed part way: keep what landed (a superset), sweep nothing. */
  abortFull(): void {
    this.inFull = false;
    this.freshFull = false;
    this.firstListing = false;
    this.pendingFolders = null;
  }

  /**
   * Merge a delta, in the order the in-memory merge always used: files, file
   * tombstones, folder tombstones, then folders. Folders merge ADDITIVELY
   * unless `foldersComplete` says the list is the server's full visible
   * folder list, which then replaces the set (as a full listing's does).
   * One transaction.
   */
  applyDelta(delta: {
    files: RemoteFileInfo[];
    deletedFiles: string[];
    deletedFolders: string[];
    folders: RemoteFolderInfo[];
    foldersComplete?: boolean;
    /** The locked folders it left out. */
    withheld?: ReadonlySet<string>;
  }): void {
    this.inTransaction(() => {
      if (delta.withheld && this.noteWithheld(delta.withheld)) this.saveWithheld();
      for (const f of delta.files) this.putFile(f, this.gen);
      for (const id of delta.deletedFiles) this.dropFile(id);
      // A delta's first page often repeats the whole visible folder list, so
      // only an actual difference is worth re-resolving and rewriting.
      const listed = delta.foldersComplete ? new Set(delta.folders.map((d) => d.id)) : null;
      const folderChanged =
        delta.deletedFolders.some((id) => this.folders.has(id)) ||
        delta.folders.some((d) => {
          const prev = this.folders.get(d.id);
          return !prev || prev.name !== d.name || prev.parent_id !== d.parent_id || prev.file_count !== d.file_count;
        }) ||
        (listed !== null && [...this.folders.keys()].some((id) => !listed.has(id)));
      if (folderChanged) {
        const before = new Map(this.folderPath);
        if (listed !== null) {
          this.folders = new Map(delta.folders.map((d) => [d.id, d] as const));
        } else {
          for (const id of delta.deletedFolders) this.folders.delete(id);
          for (const d of delta.folders) this.folders.set(d.id, d);
        }
        this.reresolveFolders(before, true);
      }
    });
    this.recomputeFolderFp();
  }

  /**
   * One transaction whose memory follows the tables. The count, the
   * fingerprints and the folder map are updated as rows are written; when
   * the transaction rolls back (a bad row, SQLITE_FULL, SQLITE_BUSY) they
   * are rebuilt from the tables, so memory never runs ahead of what is
   * stored (a drifted fingerprint reads as "changed" or hides a change).
   */
  private inTransaction(fn: () => void): void {
    try {
      this.db.cacheTransaction(fn);
    } catch (err) {
      this.reloadFromTables();
      throw err;
    }
  }

  /** Memory state from the tables, as the constructor builds it, without writing. */
  private reloadFromTables(): void {
    this.folders = new Map();
    for (const row of this.db.listRemoteFolders(this.pairId)) {
      this.folders.set(row.remoteId, {
        id: row.remoteId, name: row.name, parent_id: row.parentId, file_count: row.fileCount,
      });
    }
    this.withheld = this.savedWithheld();
    this.folderPath = buildRemotePaths(new Map(), this.folders, this.rootFolderId, normalizeRel).folderPathMap;
    const sums = this.db.remoteFingerprintSums(this.pairId);
    this.fileFp = { a: mod32(sums.files.a), b: mod32(sums.files.b) };
    this.files = sums.files.n;
    this.recomputeFolderFp();
    // Sequence numbers only move forward: one handed out and rolled back is
    // simply skipped, and a reconcile's captured point stays meaningful.
    this.nextSeq = Math.max(this.nextSeq, this.db.maxRemoteChangeSeq(this.pairId) + 1);
  }

  /**
   * Recompute every folder path from the folder map, re-point the files of
   * each folder whose path changed, and persist the folder rows. `before`
   * holds the previous paths (folderId -> path or null).
   */
  private reresolveFolders(before: Map<string, string | null>, markChanges: boolean): void {
    const { folderPathMap } = buildRemotePaths(new Map(), this.folders, this.rootFolderId, normalizeRel);
    const ids = new Set<string>([...before.keys(), ...folderPathMap.keys(), ...this.folders.keys()]);
    for (const id of ids) {
      const was = before.get(id) ?? null;
      const now = folderPathMap.get(id) ?? null;
      if (was === now) continue;
      this.db.setRemoteFolderPathForFiles(this.pairId, id, now, now === null ? null : indexPathKey(now));
      if (markChanges) this.mark("folder", id, was);
    }
    this.folderPath = folderPathMap;
    const rows: (RemoteFolderRow & { pathKey: string | null })[] = [];
    for (const d of this.folders.values()) {
      const relPath = folderPathMap.get(d.id) ?? null;
      const fp = fpLanes(folderEntryHash(d));
      rows.push({
        remoteId: d.id, parentId: d.parent_id ?? null, name: String(d.name ?? ""), fileCount: Number(d.file_count ?? 0),
        relPath, pathKey: relPath === null ? null : indexPathKey(relPath), fpA: fp.a, fpB: fp.b,
      });
    }
    this.db.replaceRemoteFolders(this.pairId, rows);
  }
}
