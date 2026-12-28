import { EventEmitter } from "events";
import type { RemoteClient } from "./remote-client";
import { RateLimitError } from "./remote-client";
import type { RemoteFileInfo, RemoteFolderInfo, SyncPair } from "./types";
import {
  addEntry,
  emptyFingerprint,
  fileEntryHash,
  fingerprintOf,
  fingerprintString,
  folderEntryHash,
} from "./remote-fingerprint";
import type { SqliteRemoteStore } from "./remote-store";
import { folderFingerprint, sameFolderFingerprint, type FolderFingerprint } from "./folder-fingerprint";

/** A full listing came back truncated: a partial tree must never be reconciled. */
export class TruncatedListingError extends Error {
  constructor() {
    super("Server listing was incomplete - skipping this sync cycle rather than treating missing files as deleted");
  }
}

/** The snapshot endpoint answered with something other than a listing. */
export class SnapshotUnavailableError extends Error {
  constructor() {
    super("The server did not send the list of files");
  }
}

export interface RemoteSnapshot {
  files: Map<string, RemoteFileInfo>; // keyed by remoteId
  folders: Map<string, RemoteFolderInfo>; // keyed by remoteId
}

const MAX_FOLDER_DEPTH = 50;
const MAX_BACKOFF_MS = 5 * 60 * 1000; // 5 minutes
/** Pause briefly every N API requests to avoid exhausting rate budget in a single poll cycle. */
const PACE_REQUEST_INTERVAL = 40;
const PACE_DELAY_MS = 3000;
/** Seconds of overlap subtracted from the delta `since` boundary (avoids missing same-second edits). */
const DELTA_OVERLAP_SEC = 2;

/** Adaptive poll intervals - slow down when idle, speed up when active. */
const IDLE_THRESHOLDS = [
  { afterMs: 60 * 60 * 1000, intervalMs: 300_000 },  // idle >1h → poll every 5 min
  { afterMs: 5 * 60 * 1000,  intervalMs: 120_000 },  // idle >5 min → poll every 2 min
] as const;

export class RemotePoller extends EventEmitter {
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  /** Set when a poll is requested while one is already running; re-runs once after. */
  private pollRequested = false;
  /** User/watcher requests need reconciliation even without cloud changes. */
  private snapshotRequested = false;
  private consecutiveErrors = 0;
  private lastSnapshotHash = "";
  private backedOff = false;
  private pollRequestCount = 0;
  private lastPollTimestamp = 0;
  /**
   * Seconds the server's clock is ahead of this computer's (negative:
   * behind), from the last listing's Date header; 0 until one was read. The
   * engine hands it to the planner so last-write-wins compares two server
   * times instead of a server time with a local mtime (audit S2).
   */
  clockSkewS = 0;
  private lastFullSnapshotAt = 0;
  private cachedSnapshot: RemoteSnapshot | null = null;
  /**
   * How often to discard the delta cache and re-fetch a full snapshot.
   * Delta polls carry tombstones (and a truncated tombstone list already
   * forces a full fetch, see fetchSnapshot), so this is a safety net for a
   * server that misses one, not the way deletions normally arrive. A full
   * listing of a large tree is the most expensive request the app makes, so
   * the net is hourly while the window is visible and the folder is active,
   * and every six hours while the app is hidden or the folder has been idle
   * for an hour.
   */
  static readonly FULL_SNAPSHOT_VISIBLE_MS = 60 * 60 * 1000;
  static readonly FULL_SNAPSHOT_HIDDEN_MS = 6 * 60 * 60 * 1000;
  /** A real full listing at least this often, whatever the summary says. */
  static readonly FULL_SNAPSHOT_FORCE_MS = 24 * 60 * 60 * 1000;
  /** When the last real (not summary-skipped) full listing completed. */
  private lastRealFullAt = 0;
  /** The running fingerprint of cachedSnapshot, kept up to date per entry. */
  private fingerprint = emptyFingerprint();
  /** When the last actual change was detected (for adaptive interval). */
  private lastChangeAt = Date.now();
  /** Current effective poll interval (may differ from pair.pollIntervalMs when idle). */
  private currentIntervalMs: number;
  /** Whether the app window is visible (affects poll speed). */
  private appVisible = true;

  constructor(
    private client: RemoteClient,
    private pair: SyncPair,
    /**
     * Two-way pairs keep the listing on disk (remote-store.ts) instead of in
     * `cachedSnapshot`; what the poller emits is then the store itself, a
     * live view. Without one (pull modes) the listing stays in memory.
     */
    private store: SqliteRemoteStore | null = null,
  ) {
    super();
    this.currentIntervalMs = pair.pollIntervalMs;
  }

  /** True once the store holds a completed full listing from this poller. */
  private storeReady = false;

  /** Whether this poller keeps its listing in a remote store (two-way). */
  isStoreBacked(): boolean {
    return this.store !== null;
  }

  /** The store, when store-backed. */
  remoteStore(): SqliteRemoteStore | null {
    return this.store;
  }

  start(): void {
    if (this.timer) return;
    this.consecutiveErrors = 0;
    this.backedOff = false;
    this.lastChangeAt = Date.now();
    this.currentIntervalMs = this.pair.pollIntervalMs;
    this.poll();
    this.timer = setInterval(() => this.poll(), this.currentIntervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.backedOff = false;
  }

  triggerNow(): void {
    this.snapshotRequested = true;
    // User/watcher triggered - reset to active interval
    this.lastChangeAt = Date.now();
    if (this.currentIntervalMs !== this.pair.pollIntervalMs && !this.backedOff) {
      this.setInterval(this.pair.pollIntervalMs);
    }
    this.poll();
  }

  /**
   * Make the next scheduled poll deliver its snapshot even if nothing changed
   * on the server. For a consumer whose last run failed: an idle poller
   * would otherwise suppress the identical snapshot and that state would
   * never be applied until something else changed.
   */
  redeliverNext(): void {
    this.snapshotRequested = true;
  }

  /** Notify poller that the app window visibility changed. */
  setAppVisible(visible: boolean): void {
    this.appVisible = visible;
    if (visible) {
      // App became visible - speed up polling
      this.lastChangeAt = Date.now();
      if (this.currentIntervalMs !== this.pair.pollIntervalMs && !this.backedOff) {
        this.setInterval(this.pair.pollIntervalMs);
      }
      this.poll(); // immediate check
    }
  }

  private setInterval(ms: number): void {
    this.currentIntervalMs = ms;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = setInterval(() => this.poll(), ms);
    }
  }

  /** Several polls in a row went wrong: not a hiccup any more. */
  get keepsFailing(): boolean {
    return this.consecutiveErrors >= 3;
  }

  /**
   * Hand a poll failure to the engine, if anyone is still listening.
   *
   * The engine's stop paths call removeAllListeners() and then stop(), but a
   * poll already in flight keeps running. When it then fails - typically
   * SESSION_EXPIRED, because the stop was the session cookie expiring - a bare
   * emit("error") with no listener makes EventEmitter THROW the error, from
   * inside poll()'s catch block. Every caller fires poll() without awaiting
   * it, so that became an unhandled rejection that killed the sync-engine
   * utility process ("'Utility' process exited with 'abnormal-exit'", Sentry
   * 168783970) and reported SESSION_EXPIRED as a crash (Sentry 165388967), both
   * on 3.2.1 right after "Session cookie removed (expired) - stopping sync
   * engine". A stopped poller's failure has nobody to tell, so it is dropped.
   */
  private emitError(err: unknown): void {
    if (this.listenerCount("error") > 0) this.emit("error", err);
  }

  private async poll(): Promise<void> {
    // A poll requested while one is in flight isn't dropped - record it and
    // re-run once in finally, so a watcher/user trigger during a long poll
    // still observes the newest remote state.
    if (this.polling) { this.pollRequested = true; return; }
    this.polling = true;
    this.pollRequested = false;
    this.pollRequestCount = 0;

    try {
      const snapshot = await this.fetchSnapshot();

      // Ordinary idle polls can skip unchanged snapshots. An explicit local
      // retry/change must still reach the reconciler; remote equality says
      // nothing about the local version or a corrected access error.
      const hash = this.hashSnapshot(snapshot);
      // After failures that were shown the listing goes out as well, unchanged
      // or not: the run it starts is what takes the message away.
      if (hash !== this.lastSnapshotHash || this.snapshotRequested || this.keepsFailing) {
        this.snapshotRequested = false;
        this.lastSnapshotHash = hash;
        this.lastChangeAt = Date.now(); // reset idle timer
        this.emit("snapshot", snapshot);
      }

      this.consecutiveErrors = 0;

      // Restore from error backoff
      if (this.backedOff && this.timer) {
        this.backedOff = false;
        this.setInterval(this.pair.pollIntervalMs);
      }

      // ── Adaptive interval: slow down when idle ──
      // If no changes detected for a while and app is in tray, increase interval.
      if (!this.backedOff) {
        const idleMs = Date.now() - this.lastChangeAt;
        let targetInterval = this.pair.pollIntervalMs;

        // If app is hidden (tray), use longer idle intervals
        if (!this.appVisible) {
          targetInterval = Math.max(targetInterval, 120_000); // min 2 min when hidden
        }

        // Apply idle thresholds
        for (const t of IDLE_THRESHOLDS) {
          if (idleMs > t.afterMs) {
            targetInterval = Math.max(targetInterval, t.intervalMs);
            break; // thresholds sorted longest-first
          }
        }

        if (targetInterval !== this.currentIntervalMs) {
          this.setInterval(targetInterval);
        }
      }
    } catch (err: any) {
      this.consecutiveErrors++;

      // Rate limit errors: use the Retry-After value as backoff instead of generic exponential.
      // Also propagate the error so the sync engine can pause the pair.
      if (err instanceof RateLimitError) {
        this.emitError(err);
        if (this.timer) {
          clearInterval(this.timer);
          const backoffMs = Math.max(err.retryAfterMs, this.pair.pollIntervalMs);
          console.log(`[sync] Poller rate-limited. Backing off to ${Math.round(backoffMs / 1000)}s (Retry-After)`);
          this.timer = setInterval(() => this.poll(), backoffMs);
          this.backedOff = true;
        }
      } else {
        this.emitError(err);

        // Generic exponential backoff with jitter after repeated failures
        if (this.consecutiveErrors >= 3 && this.timer) {
          clearInterval(this.timer);
          const baseMs = this.pair.pollIntervalMs * Math.pow(2, this.consecutiveErrors - 2);
          // Add jitter (0.5x – 1.5x) to prevent thundering herd
          const jitteredMs = baseMs * (0.5 + Math.random());
          const backoffMs = Math.min(jitteredMs, MAX_BACKOFF_MS);
          console.log(`[sync] Poller backing off to ${Math.round(backoffMs / 1000)}s after ${this.consecutiveErrors} errors`);
          this.timer = setInterval(() => this.poll(), backoffMs);
          this.backedOff = true;
        }
      }
    } finally {
      this.polling = false;
      // Honor a single poll that was requested while this one was running.
      if (this.pollRequested) {
        this.pollRequested = false;
        void this.poll();
      }
    }
  }

  fullSnapshotIntervalMs(now = Date.now()): number {
    const idle = now - this.lastChangeAt > IDLE_THRESHOLDS[0].afterMs;
    return this.appVisible && !idle ? RemotePoller.FULL_SNAPSHOT_VISIBLE_MS : RemotePoller.FULL_SNAPSHOT_HIDDEN_MS;
  }

  /**
   * The snapshot's fingerprint. For the cached snapshot this is O(1): the
   * fingerprint is an order-independent sum of per-entry hashes, updated as
   * each delta entry is merged, instead of re-hashing every file in the
   * workspace on every poll. Any other map is hashed in full.
   */
  private hashSnapshot(snapshot: RemoteSnapshot | SqliteRemoteStore): string {
    if (this.store && snapshot === this.store) return this.store.fingerprint();
    snapshot = snapshot as RemoteSnapshot;
    if (snapshot === this.cachedSnapshot) return fingerprintString(this.fingerprint, snapshot);
    return fingerprintString(fingerprintOf(snapshot), snapshot);
  }

  /** The store-backed listing (two-way) or the in-memory snapshot. */
  async fetchSnapshot(onProgress?: (filesSoFar: number) => void): Promise<RemoteSnapshot | SqliteRemoteStore> {
    if (this.store) return this.fetchIntoStore(this.store, onProgress);
    return this.fetchInMemory(onProgress);
  }

  /**
   * fetchSnapshot for a store-backed poller: the same full/delta schedule as
   * the in-memory path, with full listings streamed to disk page by page.
   */
  /**
   * A listing was taken: the next delta starts where the SERVER's clock
   * stood, not this computer's. A client ahead of the server by more than
   * the overlap used to miss every change made in the gap until the next
   * full listing; one behind re-read the gap every poll.
   */
  private tookListing(answer: { serverNow?: number } | null | undefined, beforePoll: number): void {
    const serverNow = answer?.serverNow;
    if (serverNow !== undefined) {
      this.clockSkewS = serverNow - beforePoll;
      this.lastPollTimestamp = serverNow;
    } else {
      this.lastPollTimestamp = beforePoll;
    }
  }

  private async fetchIntoStore(store: SqliteRemoteStore, onProgress?: (filesSoFar: number) => void): Promise<SqliteRemoteStore> {
    const now = Date.now();
    const fullDue = now - this.lastFullSnapshotAt >= this.fullSnapshotIntervalMs(now);
    // A due full listing may be skipped when the server's aggregate already
    // equals the store's (after this poll's delta): the full listing would
    // find nothing. Never past FULL_SNAPSHOT_FORCE_MS since the last real one.
    const mayGate = fullDue && this.storeReady && this.lastPollTimestamp > 0
      && now - this.lastRealFullAt < RemotePoller.FULL_SNAPSHOT_FORCE_MS;
    const forceFull = fullDue && !mayGate;
    const useDelta = this.storeReady && this.lastPollTimestamp > 0 && !forceFull;
    const beforePoll = Math.floor(Date.now() / 1000);

    if (useDelta) {
      const since = Math.max(0, this.lastPollTimestamp - DELTA_OVERLAP_SEC);
      const fast = await this.client.fetchSnapshotFast(this.pair.workspaceId, this.pair.remoteFolderId, since, onProgress);
      if (!fast) throw new SnapshotUnavailableError();
      // A truncated delta withholds every tombstone (see fetchInMemory):
      // take a full listing now instead. The same when a locked folder is
      // open again: its files did not change, so no delta names them.
      let deltaOk = !fast.truncated && !store.hasOpened(fast.withheld ?? new Set(), fast.folders);
      if (deltaOk) {
        store.applyDelta({
          files: fast.files,
          deletedFiles: fast.deleted.files,
          deletedFolders: fast.deleted.folders,
          folders: fast.folders,
          foldersComplete: fast.foldersComplete === true,
          withheld: fast.withheld,
        });
        // A folder delta must match the server's fingerprint over its full
        // visible list once merged (see fetchInMemory); otherwise the full
        // folder list replaces the set, or failing that a full listing runs.
        if (fast.foldersDelta && !this.folderSetMatches(store.folders.values(), fast.foldersFingerprint ?? null)) {
          const again = await this.client.fetchSnapshotFast(
            this.pair.workspaceId, this.pair.remoteFolderId, since, onProgress, undefined, { folderDelta: false },
          );
          if (!again) throw new SnapshotUnavailableError();
          if (!again.truncated && again.foldersComplete) {
            store.applyDelta({
              files: again.files,
              deletedFiles: again.deleted.files,
              deletedFolders: again.deleted.folders,
              folders: again.folders,
              foldersComplete: true,
              withheld: again.withheld,
            });
          } else {
            deltaOk = false;
          }
        }
      }
      if (deltaOk) {
        this.tookListing(fast, beforePoll);
        if (!mayGate) return store;
        let summary: Awaited<ReturnType<RemoteClient["fetchSnapshotSummary"]>> = null;
        try {
          summary = await this.client.fetchSnapshotSummary(this.pair.workspaceId, this.pair.remoteFolderId);
        } catch (err: any) {
          if (err?.message === "SESSION_EXPIRED" || err instanceof RateLimitError) throw err;
          summary = null; // unanswerable: take the full listing
        }
        if (summary && store.matchesSummary(summary)) {
          this.lastFullSnapshotAt = now; // counts as the due listing
          return store;
        }
        // No summary (an older server) or a difference: the full listing.
      }
    }

    store.beginFull();
    let firstPage = true;
    let fast: Awaited<ReturnType<RemoteClient["fetchSnapshotFast"]>>;
    try {
      fast = await this.client.fetchSnapshotFast(
        this.pair.workspaceId,
        this.pair.remoteFolderId,
        undefined,
        onProgress,
        (page) => {
          if (firstPage) {
            store.fullFolders(page.folders);
            firstPage = false;
          }
          store.fullFilesPage(page.files);
        },
      );
    } catch (err) {
      store.abortFull();
      throw err;
    }
    if (!fast) {
      store.abortFull();
      throw new SnapshotUnavailableError();
    }
    // A client that ignored the page callback handed the listing back whole
    // instead (test fakes do). Same data, so it lands the same way.
    if (firstPage && !fast.truncated) store.fullFolders(fast.folders);
    if (fast.files.length > 0 && !fast.truncated) store.fullFilesPage(fast.files);
    // A truncated FULL listing is a partial tree: nothing is swept and the
    // poll fails, exactly as the in-memory path throws before caching it.
    if (fast.truncated) {
      store.abortFull();
      throw new TruncatedListingError();
    }
    store.endFull(fast.withheld);
    this.storeReady = true;
    this.tookListing(fast, beforePoll);
    this.lastFullSnapshotAt = now;
    this.lastRealFullAt = now;
    return store;
  }

  private async fetchInMemory(onProgress?: (filesSoFar: number) => void): Promise<RemoteSnapshot> {
    // First poll: full snapshot. Subsequent polls: delta (only changes since last poll).
    // Delta polls are typically 1 HTTP request with 0-100 changed files,
    // vs full snapshot which could be thousands of files across many pages.
    //
    // Periodically we force a full snapshot even when a delta is available, so
    // remote deletions converge on servers that don't emit tombstones.
    const now = Date.now();
    const forceFull = now - this.lastFullSnapshotAt >= this.fullSnapshotIntervalMs(now);
    const useDelta = this.cachedSnapshot && this.lastPollTimestamp > 0 && !forceFull;
    // The `since` boundary is second-granularity; a change made in the same
    // second as the previous poll's timestamp could be skipped. Overlap by a
    // couple of seconds (the periodic full snapshot would otherwise be the only
    // thing to catch it). Re-seeing a few already-known files is idempotent.
    const since = useDelta ? Math.max(0, this.lastPollTimestamp - DELTA_OVERLAP_SEC) : undefined;
    const beforePoll = Math.floor(Date.now() / 1000);

    let fast = await this.client.fetchSnapshotFast(
      this.pair.workspaceId,
      this.pair.remoteFolderId,
      since,
      onProgress,
    );

    // A delta poll whose tombstone query overflowed its page cap withholds
    // ALL deletion ids, not a partial list of them (see the docblock on
    // GET /api/sync/snapshot). Merging this delta as-is would silently stall
    // those deletions until the next periodic full snapshot, up to
    // FULL_SNAPSHOT_INTERVAL_MS later. Discard the delta and take a full
    // snapshot now instead - the contract already requires this authority
    // for hard-purged rows, so this just applies it promptly instead of on
    // the next timer tick.
    let useDeltaThisPoll = !!useDelta;
    if (fast?.truncated && useDeltaThisPoll) {
      fast = await this.client.fetchSnapshotFast(this.pair.workspaceId, this.pair.remoteFolderId, undefined, onProgress);
      useDeltaThisPoll = false;
    }

    // A FULL snapshot that is itself truncated is a partial tree, and a
    // partial tree reconciled as authoritative deletes whatever it is
    // missing. Nothing downstream can repair that, so this poll fails
    // outright and the pair waits for the next one.
    if (fast?.truncated && !useDeltaThisPoll) {
      throw new TruncatedListingError();
    }

    if (fast && useDeltaThisPoll && this.cachedSnapshot) {
      this.mergeDeltaInMemory(this.cachedSnapshot, fast);
      // A folder delta is complete only when the merged folder set matches
      // the server's fingerprint over its full visible list: a lock, a hide
      // or a role change stamps no timestamp, so the delta cannot list it.
      // On any mismatch, or no usable fingerprint, ask again for the full
      // folder list and let it replace the set.
      if (fast.foldersDelta && !this.folderSetMatches(this.cachedSnapshot.folders.values(), fast.foldersFingerprint ?? null)) {
        const again = await this.client.fetchSnapshotFast(
          this.pair.workspaceId, this.pair.remoteFolderId, since, onProgress, undefined, { folderDelta: false },
        );
        if (!again) throw new SnapshotUnavailableError();
        if (!again.truncated && again.foldersComplete) {
          this.mergeDeltaInMemory(this.cachedSnapshot, again);
          this.tookListing(again, beforePoll);
          return this.cachedSnapshot;
        }
        // Truncated, or no full folder list after all: a full snapshot.
        fast = await this.client.fetchSnapshotFast(this.pair.workspaceId, this.pair.remoteFolderId, undefined, onProgress);
        useDeltaThisPoll = false;
        if (fast?.truncated) throw new TruncatedListingError();
      } else {
        this.tookListing(fast, beforePoll);
        return this.cachedSnapshot;
      }
    }

    if (fast) {
      // Full snapshot - build and cache (authoritative; catches deletions)
      const files = new Map<string, RemoteFileInfo>();
      const folders = new Map<string, RemoteFolderInfo>();
      for (const f of fast.files) files.set(f.id, f);
      for (const d of fast.folders) folders.set(d.id, d);
      this.cachedSnapshot = { files, folders };
      this.fingerprint = fingerprintOf(this.cachedSnapshot);
      this.tookListing(fast, beforePoll);
      this.lastFullSnapshotAt = now;
      return this.cachedSnapshot;
    }

    // Fast endpoint not available - throw so the caller knows.
    // Do NOT fall back to recursive per-folder fetching (30K requests for 30K folders).
    // The /api/sync/snapshot endpoint must be deployed for sync to work efficiently.
    throw new SnapshotUnavailableError();
  }

  /** Whether a folder set matches the server's fingerprint (null never matches). */
  private folderSetMatches(folders: Iterable<RemoteFolderInfo>, expected: FolderFingerprint | null): boolean {
    if (!expected) return false;
    return sameFolderFingerprint(folderFingerprint(folders), expected);
  }

  /**
   * Merge a delta response into the cached snapshot, keeping the O(1)
   * fingerprint in step.
   */
  private mergeDeltaInMemory(snap: RemoteSnapshot, fast: NonNullable<Awaited<ReturnType<RemoteClient["fetchSnapshotFast"]>>>): void {
    const fp = this.fingerprint;
    for (const f of fast.files) {
      const prev = snap.files.get(f.id);
      if (prev) addEntry(fp, fileEntryHash(prev), -1);
      addEntry(fp, fileEntryHash(f), 1);
      snap.files.set(f.id, f);
    }
    // Apply tombstones so deletions propagate without waiting for a full snapshot
    for (const id of fast.deleted.files) {
      const prev = snap.files.get(id);
      if (prev) addEntry(fp, fileEntryHash(prev), -1);
      snap.files.delete(id);
    }
    // Folder tombstones: an explicit id-based delete is safe to apply
    // immediately. There is no folder-DELETION consumer (handleRemoteChanges
    // and reconcile only ever CREATE local folders from a remote snapshot),
    // but the map is read for path building: a file left pointing at a
    // folder dropped here has an UNKNOWN parent, which remote-paths.ts leaves
    // out of the plan (a previously synced one keeps its last known path) and
    // the engine records as a retryable "parent folder not yet known" row.
    for (const id of fast.deleted.folders) {
      const prev = snap.folders.get(id);
      if (prev) addEntry(fp, folderEntryHash(prev), -1);
      snap.folders.delete(id);
    }
    if (fast.foldersComplete) {
      // The first page's folder array of a response that is not a folder
      // delta is the server's full visible list: it replaces the set, as a
      // full snapshot's does.
      for (const prev of snap.folders.values()) addEntry(fp, folderEntryHash(prev), -1);
      snap.folders.clear();
      for (const d of fast.folders) {
        snap.folders.set(d.id, d);
      }
      for (const d of snap.folders.values()) addEntry(fp, folderEntryHash(d), 1);
      return;
    }
    // A folder delta (or a shape that is not known to be complete) merges
    // ADDITIVELY; whatever it cannot express is caught by the fingerprint
    // check or by the next periodic FULL snapshot.
    for (const d of fast.folders) {
      const prev = snap.folders.get(d.id);
      if (prev) addEntry(fp, folderEntryHash(prev), -1);
      addEntry(fp, folderEntryHash(d), 1);
      snap.folders.set(d.id, d);
    }
  }

  /**
   * Paced API call: pauses briefly every PACE_REQUEST_INTERVAL requests
   * to avoid exhausting the rate limit budget in a single poll cycle.
   */
  private async pacedListFiles(
    workspaceId: string,
    folderId: string | null,
    page: number,
    perPage: number,
  ) {
    this.pollRequestCount++;
    if (this.pollRequestCount > 1 && this.pollRequestCount % PACE_REQUEST_INTERVAL === 0) {
      // Check client's rate budget - if low, pause longer
      const budget = this.client.rateBudget;
      if (budget.remaining < 50 && budget.remaining < Infinity) {
        const waitMs = Math.max(0, budget.resetAt * 1000 - Date.now());
        if (waitMs > 0 && waitMs < 120_000) {
          console.log(`[sync] Poller pacing: budget low (${budget.remaining}), waiting ${Math.round(waitMs / 1000)}s`);
          await new Promise(r => setTimeout(r, waitMs + 500));
        }
      } else {
        await new Promise(r => setTimeout(r, PACE_DELAY_MS));
      }
    }
    return this.client.listFiles(workspaceId, folderId, page, perPage);
  }

  private async fetchFolder(
    folderId: string | null,
    files: Map<string, RemoteFileInfo>,
    folders: Map<string, RemoteFolderInfo>,
    depth: number,
  ): Promise<void> {
    // Depth limit to prevent infinite recursion from circular folder trees
    if (depth > MAX_FOLDER_DEPTH) {
      console.warn("[sync] Skipping folder at depth", depth, "- exceeded max depth");
      return;
    }

    // Check selective sync: if this folder is excluded, skip it
    if (folderId && this.pair.selectiveFolders.length > 0) {
      const entry = this.pair.selectiveFolders.find(
        (sf) => sf.folderId === folderId,
      );
      if (entry && !entry.included) return;
    }

    let page = 1;
    let totalPages = 1;

    while (page <= totalPages) {
      const result = await this.pacedListFiles(
        this.pair.workspaceId,
        folderId,
        page,
        500,
      );
      totalPages = result.totalPages;

      for (const f of result.files) {
        files.set(f.id, f);
      }

      for (const dir of result.folders) {
        // Guard against cycles: skip if we've already seen this folder
        if (folders.has(dir.id)) continue;
        folders.set(dir.id, dir);
        await this.fetchFolder(dir.id, files, folders, depth + 1);
      }

      page++;
    }
  }
}

