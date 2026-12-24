// node --test resolves imports literally: the ".ts" extension is required.
import { test } from "node:test";
import assert from "node:assert/strict";
import { batchesToTree, batchFileCount, ShellFileSource } from "./shell-upload.ts";
import { uploadFileInParts, type Transport } from "./upload-in-parts.ts";

const file = (token: string, path = "", size = 5) => ({ token, name: `${token}.txt`, size, lastModified: 1.7, type: "text/plain", path });

test("batches merge into one tree with every folder once", () => {
  const { tree, ids } = batchesToTree(
    [
      { id: "b1", files: [file("a"), file("b", "Photos")], dirs: ["Photos"], hadDirectory: true, skipped: 1, unreadable: ["Photos/x.txt"] },
      { id: "b2", files: [file("c", "Photos/2024")], dirs: ["Photos", "Photos/2024"], hadDirectory: true, skipped: 2, unreadable: ["y.txt"] },
    ],
    async () => new Uint8Array(),
  );
  assert.deepEqual(ids, ["b1", "b2"]);
  assert.deepEqual(tree.entries.map((e) => [e.path, e.file.name]), [["", "a.txt"], ["Photos", "b.txt"], ["Photos/2024", "c.txt"]]);
  assert.deepEqual(tree.dirs.sort(), ["Photos", "Photos/2024"]);
  assert.equal(tree.skipped, 3);
  assert.deepEqual(tree.unreadable, ["Photos/x.txt", "y.txt"]);
  assert.equal(batchFileCount([{ id: "x", files: [file("a"), file("b")], dirs: [], hadDirectory: false, skipped: 0, unreadable: [] }]), 2);
});

test("a shell file uploads through the normal uploader, reading ranges by token", async () => {
  const bytes = new TextEncoder().encode("hello");
  const reads: Array<[string, number, number]> = [];
  const src = new ShellFileSource(file("tok"), async (t, s, e) => {
    reads.push([t, s, e]);
    return bytes.slice(s, e);
  });
  let sent = "";
  const transport: Transport = {
    init: async () => ({ ok: true, session_id: "s1" }),
    put: async (o) => {
      sent = await o.body.text();
      return { status: 200, data: { file: { id: "f1" } } };
    },
    post: async () => ({ status: 200, data: {} }),
  } as unknown as Transport;
  const out = await uploadFileInParts(
    { file: src, fileName: src.name, mimeType: src.type, workspaceId: "w" },
    transport,
  );
  assert.equal(out.fileId, "f1");
  assert.equal(sent, "hello");
  assert.deepEqual(reads, [["tok", 0, 5]]);
});

test("a failed read surfaces as an upload failure, not a raw IPC error", async () => {
  const src = new ShellFileSource(file("tok"), async () => { throw new Error("Error invoking remote method"); });
  await assert.rejects(src.slice(0, 5), (err: Error) => !err.message.includes("remote method"));
});
