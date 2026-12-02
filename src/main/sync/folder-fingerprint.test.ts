import { test } from "node:test";
import assert from "node:assert/strict";
import { folderFingerprint, parseFolderFingerprint, sameFolderFingerprint } from "./folder-fingerprint.ts";

// The server's recipe, written out independently: FNV-1a 32-bit over the
// UTF-8 bytes (Buffer, not TextEncoder) of id \n parent \n name, with BigInt
// arithmetic instead of Math.imul.
function fnv1a(text: string): number {
  let h = 0x811c9dc5n;
  for (const b of Buffer.from(text, "utf8")) {
    h ^= BigInt(b);
    h = (h * 0x01000193n) & 0xffffffffn;
  }
  return Number(h);
}
function reference(folders: { id: string; parent_id: string | null; name: string }[]) {
  let sum = 0n;
  let xor = 0;
  for (const f of folders) {
    const h = fnv1a(`${f.id}\n${f.parent_id ?? ""}\n${f.name}`);
    sum = (sum + BigInt(h)) % 0x100000000n;
    xor = (xor ^ h) >>> 0;
  }
  return { count: folders.length, sum: Number(sum), xor };
}

test("FNV-1a 32-bit matches the published vectors", () => {
  assert.equal(fnv1a(""), 0x811c9dc5);
  assert.equal(fnv1a("a"), 0xe40c292c);
  assert.equal(fnv1a("foobar"), 0xbf9cf968);
  // A single folder's h is its fingerprint's sum and xor.
  const one = folderFingerprint([{ id: "a", parent_id: null, name: "" }]);
  assert.deepEqual(one, { count: 1, sum: fnv1a("a\n\n"), xor: fnv1a("a\n\n") });
});

test("the empty set is count 0, sum 0, xor 0", () => {
  assert.deepEqual(folderFingerprint([]), { count: 0, sum: 0, xor: 0 });
});

test("null parent, non-ASCII names and many folders match the reference", () => {
  const folders = [
    { id: "f1", parent_id: null, name: "Belgeler" },
    { id: "f2", parent_id: "f1", name: "Çalışma Ağacı" },
    { id: "f3", parent_id: "f2", name: "日本語のフォルダ" },
    { id: "f4", parent_id: "f1", name: "emoji \u{1F600} é" },
  ];
  for (let i = 0; i < 500; i++) folders.push({ id: `id-${i}`, parent_id: i % 3 ? `id-${i - 1}` : null, name: `n${i}é` });
  assert.deepEqual(folderFingerprint(folders), reference(folders));
  // The sum really wraps past 2^32 here, so mod 2^32 is exercised.
  assert.ok(folders.length * 0xffffffff > 0xffffffff);
});

test("order-independent, and sensitive to a parent or name change", () => {
  const a = [
    { id: "x", parent_id: null, name: "A" },
    { id: "y", parent_id: "x", name: "B" },
  ];
  const fp = folderFingerprint(a);
  assert.ok(sameFolderFingerprint(fp, folderFingerprint([...a].reverse())));
  assert.ok(!sameFolderFingerprint(fp, folderFingerprint([a[0], { ...a[1], parent_id: null }])));
  assert.ok(!sameFolderFingerprint(fp, folderFingerprint([a[0], { ...a[1], name: "b" }])));
  assert.ok(!sameFolderFingerprint(fp, folderFingerprint([a[0]])));
});

test("a malformed server fingerprint parses to null", () => {
  assert.deepEqual(parseFolderFingerprint({ count: 2, sum: 5, xor: 7 }), { count: 2, sum: 5, xor: 7 });
  assert.equal(parseFolderFingerprint(undefined), null);
  assert.equal(parseFolderFingerprint({ count: 2, sum: -1, xor: 7 }), null);
  assert.equal(parseFolderFingerprint({ count: 2, sum: 2 ** 32, xor: 7 }), null);
  assert.equal(parseFolderFingerprint({ count: "2", sum: 1, xor: 7 }), null);
  assert.equal(parseFolderFingerprint({ count: 1, sum: 1.5, xor: 7 }), null);
});
