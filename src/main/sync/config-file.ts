import { app } from "electron";
import { join } from "path";
import { constants } from "fs";
import { copyFile, open, readFile, mkdir, rename, unlink } from "fs/promises";
import { type SyncConfig, type SyncPair, DEFAULT_SYNC_CONFIG } from "./types";
import { absKey } from "./paths";

/**
 * The sync config file (sync-config.json) and the data directory, on their
 * own so the main process can read the config without loading the SQLite
 * index: config.ts re-exports all of this next to openSyncIndex(), and
 * importing it from main put index-db and node:sqlite in main's startup
 * graph for the tray and the engine host, which only ever read this JSON.
 */

/**
 * Everything the sync engine persists lives here: the config, the per-pair
 * state, and the installation's device id (device-id.ts). Exported because
 * that module takes the directory as an argument rather than importing
 * `electron` itself, which is what keeps it testable outside an Electron
 * process.
 */
/**
 * Where the engine's data lives. Normally Electron's userData directory, but
 * settable so the engine can run somewhere Electron's `app` does not exist -
 * a utilityProcess, or a test. The Electron fallback stays until the engine
 * actually moves, so no call site has to be initialised in a particular order
 * today; removing it is the last step of that move.
 */
let dataDirOverride: string | null = null;

export function setSyncDataDir(dir: string): void {
  dataDirOverride = dir || null;
}

export function syncDir(): string {
  return join(dataDirOverride ?? app.getPath("userData"), "sync");
}

function configPath(): string {
  return join(syncDir(), "sync-config.json");
}

async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
}

/**
 * Atomic write: write to a UNIQUE temp file, fsync, then rename.
 * fsync ensures data is flushed to disk before rename, preventing
 * 0-byte files on crash (ext4 data=ordered without fsync can lose data).
 *
 * The temp name is made unique (pid + counter) so two concurrent writers
 * to the same destination never share a temp file and corrupt each other.
 */
let tmpCounter = 0;
async function atomicWriteFile(filePath: string, data: string): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.${tmpCounter++}.tmp`;
  const fh = await open(tmpPath, "w");
  try {
    await fh.writeFile(data, "utf-8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  try {
    await rename(tmpPath, filePath);
  } catch (err) {
    // Clean up the orphaned temp file if the rename failed
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

// ── Config ──────────────────────────────────────────────────────────

/**
 * The pair list is there but cannot be read right now: no permission, held by
 * another program, a failing disk. That is not "no pairs". Whoever took it for
 * an empty list would write over every pair in it.
 */
export class SyncConfigUnreadableError extends Error {
  constructor(path: string, reason: string) {
    super(
      "We could not read the list of your sync folders, so nothing was changed. " +
      `Try again in a moment. If this stays, check the permissions of ${path} (${reason}).`,
    );
    this.name = "SyncConfigUnreadableError";
  }
}

/** A virus scanner or a backup often holds a file for a moment. */
const READ_AGAIN_AFTER_MS = [100, 300, 600];

/** The last thing said about a bad list, so every reader of it does not say it again. */
let saidAboutList = "";
function sayAboutList(message: string): void {
  if (message && message !== saidAboutList) console.error(message);
  saidAboutList = message;
}

/** What the file holds, or null when it is not there. Throws when it is there and cannot be read. */
async function readListFile(): Promise<string | null> {
  const path = configPath();
  for (let attempt = 0; ; attempt++) {
    try {
      return await readFile(path, "utf-8");
    } catch (err) {
      const { code, message } = err as NodeJS.ErrnoException;
      if (code === "ENOENT") return null;
      if (attempt < READ_AGAIN_AFTER_MS.length) {
        await new Promise((r) => setTimeout(r, READ_AGAIN_AFTER_MS[attempt]));
        continue;
      }
      sayAboutList(
        `[sync] Cannot read the list of sync folders at ${path}: ${message} (${code}). ` +
        "Nothing is written over it; the folders are back when it can be read again.",
      );
      throw new SyncConfigUnreadableError(path, code ?? message);
    }
  }
}

/**
 * The config in the text of the file, and what is wrong with that text, if
 * anything. No file or an empty one is a list without pairs, nothing more.
 */
function parseList(text: string | null): { config: SyncConfig; damage: string | null } {
  const none = (damage: string | null) => ({ config: { ...DEFAULT_SYNC_CONFIG, pairs: [] }, damage });
  if (text === null || text.trim() === "") return none(null);
  let parsed: any;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, "")); // some editors mark UTF-8 that way
  } catch (err) {
    return none(err instanceof Error ? err.message : String(err));
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return none("it holds no settings");
  if (!Array.isArray(parsed.pairs ?? [])) return none("it holds no list of pairs");

  // Self-heal: drop exact-duplicate local paths. A check-then-act race in
  // addPair used to let the same folder be added twice, which then synced
  // that folder twice over (two watchers, double uploads). Keep the first.
  const seen = new Set<string>();
  const pairs: SyncPair[] = [];
  let broken = 0;
  for (const p of parsed.pairs ?? []) {
    const key = absKey(String(p?.localPath ?? ""));
    if (!key) {
      broken++;
      continue;
    }
    if (seen.has(key)) {
      console.warn(`[sync] Dropping duplicate sync pair for "${p.localPath}" (same folder listed twice)`);
      continue;
    }
    seen.add(key);
    // Backfill missing fields on pairs saved before new fields were added
    pairs.push({
      ...p,
      excludedPatterns: Array.isArray(p.excludedPatterns) ? p.excludedPatterns : [],
      // Pairs saved before the field existed. Every reader used to pick
      // its own fallback (two said last-write-wins, the rest keep-both),
      // so one pair could overwrite in one code path and keep both in
      // another. keep-both is the one that never discards a version.
      conflictStrategy: p.conflictStrategy === "last-write-wins" || p.conflictStrategy === "keep-both"
        ? p.conflictStrategy
        : "keep-both",
    });
  }
  return {
    config: { ...DEFAULT_SYNC_CONFIG, ...parsed, pairs },
    damage: broken > 0 ? `${broken} of its entries cannot be used` : null,
  };
}

/**
 * The stored config. A list that is there but cannot be read throws
 * SyncConfigUnreadableError; a damaged one gives the pairs that are still
 * whole, and saveConfig keeps a copy of it.
 */
export async function loadConfig(): Promise<SyncConfig> {
  const { config, damage } = parseList(await readListFile());
  sayAboutList(damage === null ? "" : `[sync] The list of sync folders at ${configPath()} is damaged: ${damage}. A copy is kept before anything new is saved.`);
  return config;
}

/** Before the list is written over: a damaged one is copied beside it, one that cannot be read stops the save. */
async function keepDamagedList(): Promise<void> {
  if (parseList(await readListFile()).damage === null) return;
  const copy = join(syncDir(), `sync-config.damaged-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  await copyFile(configPath(), copy, constants.COPYFILE_EXCL);
  console.error(`[sync] The damaged list of sync folders is kept as ${copy}`);
}

// Serialize config writes so overlapping callers (addPair, updatePair,
// region refresh, account switch) can't interleave and lose an update.
let configWriteChain: Promise<void> = Promise.resolve();
export function saveConfig(config: SyncConfig): Promise<void> {
  // Snapshot now so a later in-place mutation of `config` doesn't change
  // what this particular write persists.
  const json = JSON.stringify(config, null, 2);
  const run = configWriteChain.then(async () => {
    await ensureDir(syncDir());
    await keepDamagedList();
    await atomicWriteFile(configPath(), json);
  });
  // Keep the chain alive even if this write rejects.
  configWriteChain = run.catch(() => {});
  return run;
}
