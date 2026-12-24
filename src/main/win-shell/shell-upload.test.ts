import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, chmodSync, writeFileSync, symlinkSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildShellBatch, queueShellUpload, readShellRange, releaseShellBatch, takeShellBatches } from "./shell-upload.ts";

function tree() {
  const root = mkdtempSync(join(tmpdir(), "dosya-shell-"));
  writeFileSync(join(root, "loose.jpg"), "0123456789");
  mkdirSync(join(root, "Photos", "2024"), { recursive: true });
  mkdirSync(join(root, "Photos", "empty"));
  writeFileSync(join(root, "Photos", "a.txt"), "aaa");
  writeFileSync(join(root, "Photos", "2024", "b.pdf"), "bbbb");
  writeFileSync(join(root, "Photos", "Thumbs.db"), "junk");
  try { symlinkSync(join(root, "loose.jpg"), join(root, "Photos", "link.jpg")); } catch { /* no symlinks here */ }
  return root;
}

test("walks files and folders into the Upload screen's tree shape", async () => {
  const root = tree();
  const b = await buildShellBatch([join(root, "loose.jpg"), join(root, "Photos")]);
  const byName = Object.fromEntries(b.files.map((f) => [f.name, f]));
  assert.deepEqual(Object.keys(byName).sort(), ["a.txt", "b.pdf", "loose.jpg"]);
  assert.equal(byName["loose.jpg"].path, "");
  assert.equal(byName["loose.jpg"].type, "image/jpeg");
  assert.equal(byName["a.txt"].path, "Photos");
  assert.equal(byName["b.pdf"].path, "Photos/2024");
  assert.ok(b.hadDirectory);
  assert.deepEqual([...b.dirs].sort(), ["Photos", "Photos/2024", "Photos/empty"]);
  assert.equal(b.skipped, 0);
});

test("reads only granted tokens, only inside the granted size", async () => {
  const root = tree();
  const b = await buildShellBatch([join(root, "loose.jpg")]);
  const token = b.files[0].token;
  assert.equal(new TextDecoder().decode(await readShellRange(token, 2, 6)), "2345");
  await assert.rejects(readShellRange("nope", 0, 1));
  await assert.rejects(readShellRange(token, 0, 11), /bad range/);
  await assert.rejects(readShellRange(token, -1, 2), /bad range/);
  await assert.rejects(readShellRange(token, 1.5, 2), /bad range/);
  releaseShellBatch(b.id);
  await assert.rejects(readShellRange(token, 0, 1));
});

test("a file that shrank after it was offered fails instead of uploading short", async () => {
  const root = tree();
  const b = await buildShellBatch([join(root, "loose.jpg")]);
  truncateSync(join(root, "loose.jpg"), 3);
  await assert.rejects(readShellRange(b.files[0].token, 0, 10), /changed on disk/);
});

test("batches wait until the renderer takes them, once", async () => {
  const root = tree();
  takeShellBatches();
  await queueShellUpload([join(root, "loose.jpg")]);
  await queueShellUpload([join(root, "Photos", "a.txt")]);
  assert.equal(takeShellBatches().length, 2);
  assert.equal(takeShellBatches().length, 0);
  assert.equal(await queueShellUpload([join(root, "missing")]), null);
});

test("names a folder that cannot be listed and a file that is gone", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const root = tree();
  const shut = join(root, "Photos", "2024");
  chmodSync(shut, 0o000);
  try {
    const b = await buildShellBatch([join(root, "Photos"), join(root, "gone.txt")]);
    assert.deepEqual(b.unreadable, ["Photos/2024", "gone.txt"]);
    assert.deepEqual(b.files.map((f) => f.name), ["a.txt"]);
  } finally {
    chmodSync(shut, 0o700);
  }
});
