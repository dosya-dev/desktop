import { expect, test } from "vitest";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { createHash } from "crypto";
import { chunkFile, hashAndChunkFile } from "./chunker";
import { hashFile } from "./hash";

/** Pseudo-random bytes (xorshift32) so the chunker finds boundaries. */
function noise(n: number, seed = 7): Buffer {
  const out = Buffer.alloc(n);
  let s = seed >>> 0;
  for (let i = 0; i < n; i++) {
    s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
    out[i] = s & 0xff;
  }
  return out;
}

test("hashAndChunkFile gives the file's MD5 and the same chunks as chunkFile, from one read", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-chunk-"));
  try {
    const bytes = noise(9 * 1024 * 1024 + 123);
    const path = join(dir, "nine.bin");
    await writeFile(path, bytes);
    const both = await hashAndChunkFile(path);
    expect(both.md5).toBe(createHash("md5").update(bytes).digest("hex"));
    expect(both.md5).toBe(await hashFile(path));
    expect(both.chunks).toEqual(await chunkFile(path));
    expect(both.chunks.length).toBeGreaterThan(1);
    expect(both.chunks.reduce((n, c) => n + c.size, 0)).toBe(bytes.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("hashAndChunkFile of an empty file is the empty MD5 and no chunks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dosya-chunk-"));
  try {
    const path = join(dir, "empty.bin");
    await writeFile(path, "");
    expect(await hashAndChunkFile(path)).toEqual({ md5: "d41d8cd98f00b204e9800998ecf8427e", chunks: [] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
