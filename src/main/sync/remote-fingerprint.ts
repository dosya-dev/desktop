import type { RemoteFileInfo, RemoteFolderInfo } from "./types";

/** The maps a snapshot is made of; structurally RemoteSnapshot. */
interface SnapshotMaps {
  files: Map<string, RemoteFileInfo>;
  folders: Map<string, RemoteFolderInfo>;
}

// ── Snapshot fingerprint ─────────────────────────────────────────────
//
// Two independent 32-bit FNV-1a hashes per entry (a 64-bit entry hash; one
// 32-bit hash collides at ~30% odds across 50K entries), summed mod 2^32 per
// lane. A sum does not depend on order and can take an entry out again,
// which is what lets a delta update it in place.

export interface Fingerprint { a: number; b: number }

export function emptyFingerprint(): Fingerprint {
  return { a: 0, b: 0 };
}

function mixString(h: [number, number], str: string): void {
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h[0] = Math.imul(h[0] ^ c, 16777619);
    h[1] = Math.imul(h[1] ^ c, 16777259);
  }
}

function mixNumber(h: [number, number], n: number): void {
  // Both halves of a value that may exceed 32 bits (timestamps, sizes).
  const lo = n % 0x100000000;
  const hi = Math.floor(n / 0x100000000);
  h[0] = Math.imul(Math.imul(h[0] ^ lo, 16777619) ^ hi, 16777619);
  h[1] = Math.imul(Math.imul(h[1] ^ lo, 16777259) ^ hi, 16777259);
}

export function fileEntryHash(f: RemoteFileInfo): [number, number] {
  const h: [number, number] = [2166136261 | 0, (2166136261 ^ 0x811c9dc5) | 0];
  mixString(h, "f");
  mixString(h, f.id);
  mixNumber(h, f.updated_at ?? 0);
  mixNumber(h, f.size_bytes ?? 0);
  // The date is in whole seconds: a rename right after another change leaves
  // it as it was, and nothing but the name or the folder tells.
  mixString(h, f.name ?? "");
  mixString(h, f.folder_id ?? "");
  return h;
}

export function folderEntryHash(d: RemoteFolderInfo): [number, number] {
  const h: [number, number] = [2166136261 | 0, (2166136261 ^ 0x811c9dc5) | 0];
  mixString(h, "d");
  mixString(h, d.id);
  mixString(h, d.name ?? "");
  mixString(h, d.parent_id ?? "");
  return h;
}

export function addEntry(fp: Fingerprint, h: [number, number], sign: 1 | -1): void {
  fp.a = (fp.a + sign * (h[0] >>> 0)) >>> 0;
  fp.b = (fp.b + sign * (h[1] >>> 0)) >>> 0;
}

export function fingerprintOf(snapshot: SnapshotMaps): Fingerprint {
  const fp = emptyFingerprint();
  for (const f of snapshot.files.values()) addEntry(fp, fileEntryHash(f), 1);
  for (const d of snapshot.folders.values()) addEntry(fp, folderEntryHash(d), 1);
  return fp;
}

export function fingerprintString(fp: Fingerprint, snapshot: SnapshotMaps): string {
  return `${fp.a}:${fp.b}:${snapshot.files.size}:${snapshot.folders.size}`;
}

/** The same text as fingerprintString, from counts the caller already has. */
export function fingerprintText(fp: Fingerprint, files: number, folders: number): string {
  return `${fp.a}:${fp.b}:${files}:${folders}`;
}
