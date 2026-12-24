// @vitest-environment node
//
// lan-receive.ts imports longPath from ./sync/paths with an extensionless
// relative specifier (the "moduleResolution": "bundler" style electron-vite
// bundles it with) - Node's own strip-only type stripping cannot resolve
// that (see the same limitation documented in remote-client.maintenance.
// test.ts). Vitest's esbuild transform handles it, so this one file runs
// there instead of the node:test convention every other src/main/*.test.ts
// file uses - see vitest.config.ts's include list and package.json's
// test:unit glob exclusion.
import { describe, expect, it } from "vitest";
import { mkdtempSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSink, writeSink, closeSink, abortAllSinks, openSinkCount } from "./lan-receive";

const scratch = () => mkdtempSync(join(tmpdir(), "lan-sink-test-"));

describe("lan-receive sink cleanup", () => {
  it("abortAllSinks closes every sink and removes its partial file", async () => {
    const dir = scratch();
    try {
      const deps = {
        showSaveDialog: async () => ({ canceled: false, filePath: join(dir, "partial.bin") }),
        downloadsDir: () => dir,
      };
      const opened = await openSink("partial.bin", 1024, deps);
      expect(opened.ok && opened.id).toBeTruthy();
      await writeSink(opened.id!, new Uint8Array(16));
      expect(openSinkCount()).toBe(1);
      // Half a file is on disk, but not under the name the user chose.
      expect(existsSync(join(dir, "partial.bin"))).toBe(false);
      expect(readdirSync(dir).length).toBe(1);

      await abortAllSinks();

      expect(openSinkCount()).toBe(0); // no sink may survive abortAllSinks
      expect(readdirSync(dir)).toEqual([]); // the partial file must be removed
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a sink id that no longer exists is rejected, not an unhandled throw", async () => {
    // Review Focus #1: after a renderer death cleaned up, the old id must error cleanly.
    await expect(writeSink("nope", new Uint8Array(1))).rejects.toThrow(/No such transfer/);
    await expect(closeSink("nope")).rejects.toThrow(/No such transfer/);
  });

  // Strix 2026-12-01 F50: the main process does not take the renderer's (or
  // the peer's) word that a file is complete.
  it("refuses to close a sink short of its declared size and removes the file", async () => {
    const dir = scratch();
    try {
      const deps = {
        showSaveDialog: async () => ({ canceled: false, filePath: join(dir, "short.bin") }),
        downloadsDir: () => dir,
      };
      const opened = await openSink("short.bin", 1000, deps);
      await writeSink(opened.id!, new Uint8Array(10));
      await expect(closeSink(opened.id!)).rejects.toThrow(/closed mid-transfer/);
      expect(openSinkCount()).toBe(0);
      expect(existsSync(join(dir, "short.bin"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the older copy until the new file is complete", async () => {
    const dir = scratch();
    try {
      const path = join(dir, "report.pdf");
      writeFileSync(path, "older copy");
      const deps = { showSaveDialog: async () => ({ canceled: false, filePath: path }), downloadsDir: () => dir };

      const cut = await openSink("report.pdf", 10, deps);
      await writeSink(cut.id!, new Uint8Array(4));
      await expect(closeSink(cut.id!)).rejects.toThrow(/closed mid-transfer/);
      expect(readFileSync(path, "utf8")).toBe("older copy");

      const whole = await openSink("report.pdf", 3, deps);
      await writeSink(whole.id!, new Uint8Array([1, 2, 3]));
      expect(readFileSync(path, "utf8")).toBe("older copy");
      await closeSink(whole.id!);
      expect([...readFileSync(path)]).toEqual([1, 2, 3]);
      expect(readdirSync(dir)).toEqual(["report.pdf"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("suggests a plain file name whatever the sender calls the file", async () => {
    const suggested: string[] = [];
    const deps = {
      showSaveDialog: async (o: { defaultPath: string }) => { suggested.push(o.defaultPath); return { canceled: true }; },
      downloadsDir: () => join("/", "downloads"),
    };
    for (const name of ["../../.ssh/authorized_keys", "..\\..\\evil.dll", "photo\u202Egnp.exe", "..", ".bashrc", "\u06a9\u062a\u0627\u0628\u200c\u0647\u0627.pdf", "Müller 2026.pdf"]) {
      await openSink(name, 1, deps);
    }
    expect(suggested).toEqual(["authorized_keys", "evil.dll", "photognp.exe", "received-file", "bashrc", "\u06a9\u062a\u0627\u0628\u200c\u0647\u0627.pdf", "Müller 2026.pdf"].map((n) => join("/", "downloads", n)));
  });

  it("closes a sink that received exactly its declared size", async () => {
    const dir = scratch();
    try {
      const deps = {
        showSaveDialog: async () => ({ canceled: false, filePath: join(dir, "whole.bin") }),
        downloadsDir: () => dir,
      };
      const opened = await openSink("whole.bin", 10, deps);
      await writeSink(opened.id!, new Uint8Array(10));
      await expect(closeSink(opened.id!)).resolves.toEqual({ path: join(dir, "whole.bin") });
      expect(existsSync(join(dir, "whole.bin"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counts opens still waiting on the save dialog against the limit", async () => {
    const dir = scratch();
    const releases: Array<() => void> = [];
    const deps = {
      showSaveDialog: () =>
        new Promise<{ canceled: boolean; filePath?: string }>((resolve) => {
          releases.push(() => resolve({ canceled: true }));
        }),
      downloadsDir: () => dir,
    };
    try {
      const waiting = [0, 1, 2, 3].map((i) => openSink(`f${i}.bin`, 1, deps));
      await expect(openSink("f4.bin", 1, deps)).rejects.toThrow(/Too many transfers/);
      for (const r of releases) r();
      await Promise.all(waiting);
      // Every reservation is released once its dialog settles.
      const ok = await openSink("f5.bin", 1, {
        showSaveDialog: async () => ({ canceled: true }),
        downloadsDir: () => dir,
      });
      expect(ok).toEqual({ ok: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
