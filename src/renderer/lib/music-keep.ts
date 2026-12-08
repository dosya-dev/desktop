/**
 * The renderer's side of "Keep on this Mac": thin calls over the
 * window.electronAPI music bridge (src/main/music-cache.ts holds the files),
 * plus one change signal so the sidebar size, the list switches, the On this
 * Mac page and the player's source lookup all refresh after a keep, an
 * unkeep or a clear.
 *
 * Every call degrades to "nothing kept" when the bridge is missing (tests, a
 * build without it), so nothing here can stop a song from streaming.
 */

import type { KeepItem, KeepResult, KeptSong } from "../../main/music-cache-types";
export type { KeepResult, KeptSong };
export type KeepItemIn = KeepItem;
export type KeptMap = Record<string, { version: number; bytes: number }>;

interface Bridge {
  musicKeep?: (items: KeepItemIn[], listId?: string) => Promise<KeepResult>;
  musicUnkeep?: (fileIds: string[], listId?: string) => Promise<void>;
  musicKept?: (fileIds: string[]) => Promise<KeptMap>;
  musicKeptLists?: () => Promise<string[]>;
  musicKeptSongs?: () => Promise<KeptSong[]>;
  musicUsage?: () => Promise<{ bytes: number; files: number }>;
  musicClear?: () => Promise<void>;
}

/** The URL a kept song plays from (served by src/main/media-protocol.ts). */
export const keptSrc = (fileId: string): string => `dosya-media://file/${fileId}`;

const bridge = (): Bridge => ((typeof window !== "undefined" ? window.electronAPI : undefined) ?? {}) as Bridge;

const listeners = new Set<() => void>();
/** Hear every change to what is kept. Returns the unsubscribe. */
export function onKeptChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
function changed() {
  keptCache.clear();
  for (const cb of [...listeners]) {
    try { cb(); } catch { /* one listener must not stop the rest */ }
  }
}

/** Whether each song is kept, as the player last asked: one IPC per song until something changes. */
const keptCache = new Map<string, boolean>();

/** True when `fileId` is kept on this Mac. Never rejects. */
export async function isKept(fileId: string): Promise<boolean> {
  const hit = keptCache.get(fileId);
  if (hit !== undefined) return hit;
  const fn = bridge().musicKept;
  if (typeof fn !== "function") return false;
  try {
    const map = await fn([fileId]);
    const yes = !!map?.[fileId];
    keptCache.set(fileId, yes);
    return yes;
  } catch {
    return false;
  }
}

export async function keepSongs(items: KeepItemIn[], listId?: string): Promise<KeepResult> {
  const fn = bridge().musicKeep;
  if (typeof fn !== "function") return { kept: 0, failed: items.length, errors: ["unavailable"] };
  try {
    return await fn(items, listId);
  } finally {
    changed();
  }
}

export async function unkeepSongs(fileIds: string[], listId?: string): Promise<void> {
  const fn = bridge().musicUnkeep;
  if (typeof fn !== "function") return;
  try {
    await fn(fileIds, listId);
  } finally {
    changed();
  }
}

export async function clearKept(): Promise<void> {
  const fn = bridge().musicClear;
  if (typeof fn !== "function") return;
  try {
    await fn();
  } finally {
    changed();
  }
}

export async function keptStatus(fileIds: string[]): Promise<KeptMap> {
  const fn = bridge().musicKept;
  return typeof fn === "function" ? (await fn(fileIds)) ?? {} : {};
}

export async function keptLists(): Promise<string[]> {
  const fn = bridge().musicKeptLists;
  return typeof fn === "function" ? (await fn()) ?? [] : [];
}

export async function keptSongs(): Promise<KeptSong[]> {
  const fn = bridge().musicKeptSongs;
  return typeof fn === "function" ? (await fn()) ?? [] : [];
}

/** True when this build can keep songs at all. */
export function canKeep(): boolean {
  return typeof bridge().musicKeep === "function";
}

/**
 * Something outside this module deleted kept songs (Settings → Clear cache,
 * signing out): forget every cached lookup and tell every listener, so the
 * player streams instead of asking for a file that is gone and the switches,
 * counts and sidebar size read again.
 */
export function notifyKeptCleared(): void {
  changed();
}

/**
 * The kept copy of `fileId` failed to load (it was deleted under the player):
 * what is kept has changed, and this song streams from now on.
 */
export function keptCopyMissing(fileId: string): void {
  changed();
  keptCache.set(fileId, false);
}

/** For tests: forget the cached lookups. */
export function resetKeptCache(): void {
  keptCache.clear();
}
