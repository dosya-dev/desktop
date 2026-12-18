import { test } from "node:test";
import assert from "node:assert/strict";
import {
  alignedRange,
  decodeIdentity,
  encodeIdentity,
  parentFolderOf,
  planChildren,
  planRefresh,
  planWorkspaces,
} from "./model.ts";

test("identities round-trip; the root has none; junk is rejected", () => {
  const file = { kind: "file", w: "ws1", f: "f1", v: 3, s: 10 } as const;
  assert.deepEqual(decodeIdentity(encodeIdentity(file)), file);
  assert.deepEqual(decodeIdentity(encodeIdentity({ kind: "folder", w: "ws1", d: "d1" })), { kind: "folder", w: "ws1", d: "d1" });
  assert.deepEqual(decodeIdentity(""), { kind: "root" });
  assert.equal(decodeIdentity("{not json"), null);
  assert.equal(decodeIdentity('{"d":"x"}'), null, "no workspace: not ours");
  assert.deepEqual(parentFolderOf({ kind: "workspace", w: "w" }), { w: "w", folderId: null });
  assert.equal(parentFolderOf({ kind: "root" }), null);
});

test("workspaces: encrypted ones are left out, duplicate and unsafe names get a safe unique name", () => {
  const p = planWorkspaces([
    { id: "a", name: "Team" },
    { id: "b", name: "team" },
    { id: "c", name: "Vault", e2ee_mode: 1 },
    { id: "d", name: "Q1: plans?" },
  ]);
  assert.deepEqual(p.entries.map((e) => e.name), ["Team", "team (2)", "Q1_ plans_"]);
  assert.deepEqual(p.skipped.map((s) => s.name), ["Vault"]);
  assert.ok(p.entries.every((e) => e.isDirectory));
});

test("children: folders first, unsafe and case-colliding names skipped with a reason", () => {
  const p = planChildren(
    "ws",
    [{ id: "d1", name: "Photos" }, { id: "d2", name: "CON" }],
    [
      { id: "f1", name: "a.txt", size_bytes: 5, current_version: 2, updated_at: 100 },
      { id: "f2", name: "A.TXT", size_bytes: 6, current_version: 1, updated_at: 100 },
      { id: "f3", name: "photos", size_bytes: 1, current_version: 1, updated_at: 100 },
      { id: "f4", name: "b.txt", size_bytes: 7, current_version: 1, updated_at: 100, source_modified_at: 50 },
    ],
  );
  assert.deepEqual(p.entries.map((e) => e.name), ["Photos", "a.txt", "b.txt"]);
  assert.equal(p.skipped.length, 3);
  const b = p.entries.find((e) => e.name === "b.txt")!;
  assert.equal(b.mtimeMs, 50_000, "the file's own date wins over the upload date");
  assert.deepEqual(decodeIdentity(b.identity), { kind: "file", w: "ws", f: "f4", v: 1, s: 7 });
});

test("refresh: creates new, updates changed versions, replaces swapped items, removes gone ones, never touches local edits", () => {
  const remote = planChildren(
    "ws",
    [{ id: "d1", name: "Kept" }],
    [
      { id: "f1", name: "same.txt", size_bytes: 1, current_version: 1, updated_at: 1 },
      { id: "f2", name: "newer.txt", size_bytes: 2, current_version: 5, updated_at: 1 },
      { id: "f9", name: "swapped.txt", size_bytes: 3, current_version: 1, updated_at: 1 },
      { id: "f4", name: "brand-new.txt", size_bytes: 4, current_version: 1, updated_at: 1 },
      { id: "f5", name: "edited.txt", size_bytes: 9, current_version: 9, updated_at: 1 },
    ],
  );
  const id = (name: string) => remote.entries.find((e) => e.name === name)!.identity;
  const plan = planRefresh(remote, [
    { name: "Kept", identity: id("Kept"), dirty: false },
    { name: "same.txt", identity: id("same.txt"), dirty: false },
    { name: "newer.txt", identity: encodeIdentity({ kind: "file", w: "ws", f: "f2", v: 4, s: 2 }), dirty: false },
    { name: "swapped.txt", identity: encodeIdentity({ kind: "file", w: "ws", f: "f3", v: 1, s: 3 }), dirty: false },
    { name: "edited.txt", identity: encodeIdentity({ kind: "file", w: "ws", f: "f5", v: 1, s: 1 }), dirty: true },
    { name: "gone.txt", identity: encodeIdentity({ kind: "file", w: "ws", f: "f6", v: 1, s: 1 }), dirty: false },
    { name: "local-only.txt", identity: null, dirty: false },
  ]);
  assert.deepEqual(plan.create.map((e) => e.name).sort(), ["brand-new.txt", "swapped.txt"]);
  assert.deepEqual(plan.update.map((u) => u.name), ["newer.txt"]);
  assert.deepEqual(plan.remove.sort(), ["gone.txt", "swapped.txt"]);
});

test("transfer ranges are 4 KiB aligned and stop at the end of the file", () => {
  assert.deepEqual(alignedRange(0, 10, 10), { start: 0, end: 10 });
  assert.deepEqual(alignedRange(5000, 100, 1_000_000), { start: 4096, end: 8192 });
  assert.deepEqual(alignedRange(8192, 4096, 9000), { start: 8192, end: 9000 });
});
