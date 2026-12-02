import { join } from "path";
import { mkdirSync } from "fs";
import { type SyncPairState } from "./types";
import { SyncIndex } from "./index-db";
import { syncDir } from "./config-file";

// The config file and the data directory live in config-file.ts, which main
// imports directly so its startup graph never reaches index-db.
export { setSyncDataDir, syncDir, loadConfig, saveConfig } from "./config-file";

// ── Per-Pair State (SQLite index) ───────────────────────────────────

/** Directory holding the retired pre-SQLite JSON state files. */
export function syncStateDir(): string {
  return join(syncDir(), "sync-state");
}

let indexSingleton: SyncIndex | null = null;

/**
 * The process-wide sync index. One connection, one writer - which is what
 * SQLite wants and what the engine already is.
 */
export function openSyncIndex(): SyncIndex {
  if (!indexSingleton) {
    // SQLite will not create the directory for us, and this runs before any
    // async path has had a chance to.
    mkdirSync(syncDir(), { recursive: true });
    indexSingleton = SyncIndex.open(join(syncDir(), "index.db"));
  }
  return indexSingleton;
}

/** Close the index (engine teardown / tests). Reopens on next use. */
export function closeSyncIndex(): void {
  indexSingleton?.close();
  indexSingleton = null;
}

/**
 * Hydrate a pair's in-memory working state from the index.
 *
 * Same shape the engine has always consumed - what changed is where it comes
 * from and what it costs: rows stream out of SQLite instead of a whole JSON
 * blob being parsed, and writes no longer rewrite the world (see the
 * write-through helpers in index.ts). Phase 3 removes these maps entirely and
 * reads straight from the index.
 */
export async function loadPairState(pairId: string): Promise<SyncPairState> {
  // Only the pair-level markers are held in memory now. The files, folders
  // and error maps used to be hydrated here - hundreds of thousands of
  // records per pair, held for the life of the process, which is most of what
  // made a large sync fatal. Everything reads through SyncIndex instead, so
  // engine memory is bounded by the work queue rather than by tree size.
  const meta = openSyncIndex().getPairMeta(pairId);
  return {
    pairId,
    lastRemotePollAt: meta.lastRemotePollAt,
    lastFullSyncAt: meta.lastFullSyncAt,
    rootFolderCreated: meta.rootFolderCreated,
    files: {},
    folders: {},
    fileErrors: {},
  };
}

export async function deletePairState(pairId: string): Promise<void> {
  openSyncIndex().deletePair(pairId);
}
