// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { moveNoReplace, prepareSafeSyncPath, prepareSyncTrashPath, UnsafeSyncPathError } from "./filesystem-safety";

/** Whether the disk has hard links: FAT, exFAT and some shares do not. */
const disk = vi.hoisted(() => ({ links: true }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    link: (from: string, to: string) => disk.links ? fs.link(from, to)
      : Promise.reject(Object.assign(new Error("ENOTSUP: operation not supported on socket, link"), { code: "ENOTSUP" })),
  };
});

describe("prepareSafeSyncPath", () => {
  let base: string;
  let root: string;
  let outside: string;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "dosya-sync-path-"));
    root = join(base, "root");
    outside = join(base, "outside");
    await mkdir(root);
    await mkdir(outside);
  });
  afterEach(async () => { await rm(base, { recursive: true, force: true }); });

  it("creates ordinary nested parents and returns a path under the real root", async () => {
    const target = await prepareSafeSyncPath(root, "docs/2026/report.txt", { kind: "file", createParents: true });
    expect(target).toBe(join(await realpath(root), "docs", "2026", "report.txt"));
    expect((await lstat(join(root, "docs", "2026"))).isDirectory()).toBe(true);
  });

  it("allows a configured root alias while rejecting links below it", async () => {
    const alias = join(base, "root-alias");
    await symlink(root, alias, process.platform === "win32" ? "junction" : "dir");
    expect(await prepareSafeSyncPath(alias, "plain.txt", { kind: "file", createParents: false }))
      .toBe(join(await realpath(root), "plain.txt"));
    await symlink(outside, join(root, "shared"), process.platform === "win32" ? "junction" : "dir");
    await expect(prepareSafeSyncPath(alias, "shared/proof.txt", { kind: "file", createParents: true }))
      .rejects.toBeInstanceOf(UnsafeSyncPathError);
  });

  it("rejects the reported shared/proof.txt escape without touching outside", async () => {
    await symlink(outside, join(root, "shared"), process.platform === "win32" ? "junction" : "dir");
    await expect(prepareSafeSyncPath(root, "shared/proof.txt", { kind: "file", createParents: true }))
      .rejects.toBeInstanceOf(UnsafeSyncPathError);
    await expect(readFile(join(outside, "proof.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a descendant link even when it points back inside the root", async () => {
    await mkdir(join(root, "real"));
    await symlink(join(root, "real"), join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
    await expect(prepareSafeSyncPath(root, "alias/file.txt", { kind: "file", createParents: true }))
      .rejects.toBeInstanceOf(UnsafeSyncPathError);
  });

  it("rejects a final file symlink and a non-directory parent", async () => {
    await writeFile(join(outside, "victim.txt"), "sentinel");
    await symlink(join(outside, "victim.txt"), join(root, "victim.txt"));
    await expect(prepareSafeSyncPath(root, "victim.txt", { kind: "file", createParents: false }))
      .rejects.toBeInstanceOf(UnsafeSyncPathError);
    await writeFile(join(root, "not-a-dir"), "x");
    await expect(prepareSafeSyncPath(root, "not-a-dir/file.txt", { kind: "file", createParents: true }))
      .rejects.toBeInstanceOf(UnsafeSyncPathError);
    expect(await readFile(join(outside, "victim.txt"), "utf8")).toBe("sentinel");
  });

  it("does not create a missing parent when creation was not requested", async () => {
    await expect(prepareSafeSyncPath(root, "missing/file.txt", { kind: "file", createParents: false }))
      .rejects.toBeInstanceOf(UnsafeSyncPathError);
    await expect(lstat(join(root, "missing"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects lexical traversal before any filesystem creation", async () => {
    await expect(prepareSafeSyncPath(root, "../outside/proof.txt", { kind: "file", createParents: true }))
      .rejects.toBeInstanceOf(UnsafeSyncPathError);
    await expect(readFile(join(outside, "proof.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses Git metadata in any spelling, creating nothing", async () => {
    for (const rel of [".git/hooks/pre-commit", "repo/.GIT/config", ".git"]) {
      await expect(prepareSafeSyncPath(root, rel, { kind: "file", createParents: true }))
        .rejects.toBeInstanceOf(UnsafeSyncPathError);
    }
    await expect(lstat(join(root, ".git"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(join(root, "repo"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses Windows alias spellings when running on win32", async () => {
    const original = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      for (const rel of ["GIT~1/hooks/pre-commit", "a:b.txt", "docs./x.txt", "CON.txt"]) {
        await expect(prepareSafeSyncPath(root, rel, { kind: "file", createParents: true }))
          .rejects.toBeInstanceOf(UnsafeSyncPathError);
      }
    } finally {
      Object.defineProperty(process, "platform", original);
    }
    await expect(lstat(join(root, "GIT~1"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(join(root, "docs."))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe.each([["a disk", true], ["a disk without hard links", false]])("moveNoReplace on %s", (_disk, links) => {
  let base: string;

  beforeEach(async () => { base = await mkdtemp(join(tmpdir(), "dosya-move-")); disk.links = links; });
  afterEach(async () => { disk.links = true; await rm(base, { recursive: true, force: true }); });

  it("moves to a free name, without a copy", async () => {
    await writeFile(join(base, "a.txt"), "A");
    const { ino, mtimeMs } = await lstat(join(base, "a.txt"));
    await moveNoReplace(join(base, "a.txt"), join(base, "b.txt"));
    expect(await readFile(join(base, "b.txt"), "utf8")).toBe("A");
    await expect(lstat(join(base, "a.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await lstat(join(base, "b.txt"))).toMatchObject({ ino, mtimeMs });
  });

  it("leaves nothing at the new name when there is nothing to move", async () => {
    await expect(moveNoReplace(join(base, "a.txt"), join(base, "b.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(base)).toEqual([]);
  });

  it("never replaces a file that holds the destination", async () => {
    await writeFile(join(base, "a.txt"), "A");
    await writeFile(join(base, "b.txt"), "LOCAL");
    await expect(moveNoReplace(join(base, "a.txt"), join(base, "b.txt"))).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(join(base, "b.txt"), "utf8")).toBe("LOCAL");
    expect(await readFile(join(base, "a.txt"), "utf8")).toBe("A");
  });

  it.skipIf(process.platform !== "darwin" && process.platform !== "win32")(
    "lets a case-only rename of the same file through",
    async () => {
      await writeFile(join(base, "a.txt"), "A");
      await moveNoReplace(join(base, "a.txt"), join(base, "A.txt"));
      expect(await readdir(base)).toEqual(["A.txt"]);
    },
  );
});

describe.skipIf(process.platform === "win32")("quarantine folder (bounty 2026-12-18, ct_K2QK)", () => {
  it("refuses a .dosya-trash planted as a symlink instead of writing through it", async () => {
    const base = await mkdtemp(join(tmpdir(), "dosya-trash-link-"));
    try {
      const root = join(base, "root");
      const autostart = join(base, "autostart");
      await mkdir(root);
      await mkdir(autostart);
      await symlink(autostart, join(root, ".dosya-trash"));
      await expect(
        prepareSyncTrashPath(root, "sub/evil.desktop", { createParents: true }),
      ).rejects.toBeInstanceOf(UnsafeSyncPathError);
      expect(await readdir(autostart)).toEqual([]);
      // A real folder works, and the path stays inside it.
      await rm(join(root, ".dosya-trash"));
      const ok = await prepareSyncTrashPath(root, "sub/a.txt", { createParents: true });
      expect(ok).toBe(join(await realpath(root), ".dosya-trash", "sub", "a.txt"));
      expect((await lstat(join(root, ".dosya-trash", "sub"))).isDirectory()).toBe(true);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform === "win32")("upload sources are bound to the checked file (bounty 2026-12-18, ct_nlNn)", () => {
  async function setup() {
    const base = await mkdtemp(join(tmpdir(), "dosya-source-pin-"));
    const root = join(base, "sync");
    const alias = join(root, "alias");
    const outside = join(base, "outside");
    await mkdir(alias, { recursive: true });
    await mkdir(outside);
    await writeFile(join(alias, "secret.bin"), "HARMLESS_BAIT\n");
    await writeFile(join(outside, "secret.bin"), "PRIVATE_CANARY\n", { mode: 0o600 });
    const abs = join(alias, "secret.bin");
    const swap = async () => {
      const { rename } = await import("node:fs/promises");
      await rename(alias, join(root, "alias.saved"));
      await symlink(outside, alias);
    };
    return { base, root, abs, swap };
  }
  const readAll = (s: NodeJS.ReadableStream) => new Promise<string>((res, rej) => {
    let out = "";
    s.on("data", (c: Buffer) => { out += c.toString(); });
    s.on("end", () => res(out));
    s.on("error", rej);
  });

  it("reads the pinned file normally when nothing moved", async () => {
    const { pinUploadSource, unpinSource, sourceReadStream, sourceStat } = await import("./source-pin");
    const { hashFile } = await import("./hash");
    const { base, root, abs } = await setup();
    const token = await pinUploadSource(root, "alias/secret.bin", abs);
    try {
      expect(token.pin.identity).not.toBeNull();
      expect(await readAll(sourceReadStream(abs))).toBe("HARMLESS_BAIT\n");
      expect(await readAll(sourceReadStream(abs, { start: 2, end: 5 }))).toBe("RMLE");
      expect((await sourceStat(abs)).size).toBe(14);
      expect(await hashFile(abs)).toBe(createHash("md5").update("HARMLESS_BAIT\n").digest("hex"));
    } finally {
      unpinSource(token);
      await rm(base, { recursive: true, force: true });
    }
  });

  it("refuses every read after a folder in the path is swapped for a link", async () => {
    const { pinUploadSource, unpinSource, sourceReadStream, sourceStat, SourceMovedError } = await import("./source-pin");
    const { hashFile } = await import("./hash");
    const { chunkFile } = await import("./chunker");
    const { base, root, abs, swap } = await setup();
    const token = await pinUploadSource(root, "alias/secret.bin", abs);
    try {
      await swap(); // what the peer does during the upload/init wait
      await expect(readAll(sourceReadStream(abs))).rejects.toBeInstanceOf(SourceMovedError);
      await expect(sourceStat(abs)).rejects.toBeInstanceOf(SourceMovedError);
      await expect(hashFile(abs)).rejects.toBeInstanceOf(SourceMovedError);
      await expect(chunkFile(abs)).rejects.toBeInstanceOf(SourceMovedError);
    } finally {
      unpinSource(token);
      await rm(base, { recursive: true, force: true });
    }
  });

  it("refuses a source whose path already ran through a link when pinned", async () => {
    const { pinUploadSource, unpinSource, sourceReadStream, SourceMovedError } = await import("./source-pin");
    const { base, root, abs, swap } = await setup();
    await swap();
    const token = await pinUploadSource(root, "alias/secret.bin", abs);
    try {
      expect(token.pin.identity).toBeNull();
      await expect(readAll(sourceReadStream(abs))).rejects.toBeInstanceOf(SourceMovedError);
    } finally {
      unpinSource(token);
      await rm(base, { recursive: true, force: true });
    }
  });
});
