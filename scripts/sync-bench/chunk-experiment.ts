// Phase 6: how much would changed-block upload save on typical photo/video edits? Synthetic files, honest about it.
import { chunkFile } from "../../src/main/sync/chunker";
import { writeFile, readFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
const dir = "/private/tmp/claude-501/s/617863507560/scratchpad/chunk-exp"; await mkdir(dir, { recursive: true });
function pattern(bytes: number, seed: number): Buffer { const b = Buffer.allocUnsafe(bytes); let x = seed >>> 0 || 1; for (let i = 0; i < bytes; i += 4) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; b.writeUInt32LE(x, i); } return b; }
async function sent(aPath: string, bPath: string) { const a = await chunkFile(aPath); const b = await chunkFile(bPath); const have = new Set(a.map((c) => c.hash)); let miss = 0, total = 0; for (const c of b) { total += c.size; if (!have.has(c.hash)) miss += c.size; } return { chunks: b.length, missPct: Math.round((miss / total) * 1000) / 10, missMb: Math.round(miss / 1048576 * 10) / 10 }; }
const cases: Record<string, (buf: Buffer) => Buffer> = {
  "RAW 50 MB, 4 KB rating/XMP block rewritten in place at 1 MB": (b) => { const c = Buffer.from(b); pattern(4096, 77).copy(c, 1 << 20); return c; },
  "RAW 50 MB, 64 KB metadata block grows by 300 bytes (everything after shifts)": (b) => Buffer.concat([b.subarray(0, 1 << 20), pattern(300, 5), b.subarray(1 << 20)]),
  "Catalogue 50 MB (SQLite-like), 200 random 4 KB pages rewritten": (b) => { const c = Buffer.from(b); let x = 12345; for (let i = 0; i < 200; i++) { x = (x * 1103515245 + 12345) >>> 0; const page = (x % (c.length / 4096 - 1)) * 4096; pattern(4096, i + 9).copy(c, page); } return c; },
  "Catalogue 50 MB, 2,000 random 4 KB pages rewritten (busy session)": (b) => { const c = Buffer.from(b); let x = 999; for (let i = 0; i < 2000; i++) { x = (x * 1103515245 + 12345) >>> 0; const page = (x % (c.length / 4096 - 1)) * 4096; pattern(4096, i + 9).copy(c, page); } return c; },
  "Video 50 MB, re-exported (all bytes differ)": (b) => pattern(b.length, 4242),
  "Video 50 MB, 30 s appended to the end (+5 MB)": (b) => Buffer.concat([b, pattern(5 << 20, 31)]),
  "Sidecar-sized 12 KB file (below the 8 MB delta window): any edit": (b) => b,
};
const base = pattern(50 << 20, 1); const aPath = join(dir, "a.bin"); await writeFile(aPath, base);
console.log("case | chunks | bytes the delta door would send");
for (const [name, edit] of Object.entries(cases)) { if (name.startsWith("Sidecar")) { console.log(`${name} | – | whole file (window is 8–64 MB)`); continue; } const bPath = join(dir, "b.bin"); await writeFile(bPath, edit(base)); const r = await sent(aPath, bPath); console.log(`${name} | ${r.chunks} | ${r.missPct} % (${r.missMb} MB)`); }
