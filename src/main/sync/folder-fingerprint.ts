/**
 * The folder fingerprint a `folders_delta` snapshot response carries, computed
 * the server's way (apps/api/src/pages/api/sync/snapshot.ts, folderFingerprint)
 * so the client can check a merged folder delta against it.
 *
 * Per folder: h = FNV-1a 32-bit over the UTF-8 bytes of
 * `id + "\n" + (parent_id ?? "") + "\n" + name`. count = number of folders,
 * sum = (sum of h) mod 2^32, xor = XOR of every h, both unsigned 32-bit.
 * Order-independent, so it is computed over a set.
 *
 * Why it matters: a lock, an unlock, a hide or a role change stamps no
 * folder's updated_at, so a folder delta cannot list it. Only the fingerprint
 * shows the merged set went stale; on any mismatch the caller fetches the
 * full folder list.
 */
export interface FolderFingerprint {
  count: number;
  sum: number;
  xor: number;
}

const encoder = new TextEncoder();

export function folderFingerprint(
  folders: Iterable<{ id: string; parent_id: string | null; name: string }>,
): FolderFingerprint {
  let count = 0;
  let sum = 0;
  let xor = 0;
  for (const f of folders) {
    let h = 0x811c9dc5;
    for (const b of encoder.encode(`${f.id}\n${f.parent_id ?? ""}\n${f.name}`)) {
      h ^= b;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    sum = (sum + h) >>> 0;
    xor = (xor ^ h) >>> 0;
    count++;
  }
  return { count, sum, xor };
}

/** The server's fingerprint read off a response, or null when absent or malformed. */
export function parseFolderFingerprint(raw: unknown): FolderFingerprint | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const u32 = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0xffffffff;
  const count = r.count;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return null;
  if (!u32(r.sum) || !u32(r.xor)) return null;
  return { count, sum: r.sum, xor: r.xor };
}

export function sameFolderFingerprint(a: FolderFingerprint, b: FolderFingerprint): boolean {
  return a.count === b.count && a.sum === b.sum && a.xor === b.xor;
}
