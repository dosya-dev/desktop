import { test } from "node:test";
import assert from "node:assert/strict";
import { WithheldFolders } from "./withheld-folders.ts";

type Folder = { id: string; parent_id: string | null };

/** "a>b" is folder b in folder a; a plain "a" is in the pair's own folder. */
const tree = (...folders: string[]): Map<string, Folder> => new Map(folders.map((f) => {
  const [id, parent = "root"] = f.split(">").reverse();
  return [id, { id, parent_id: parent }];
}));
const none = new Set<string>();
const ALL = tree("work", "work>deep", "deep>deeper", "other");
const OPEN = tree("other");
/** Folders of the files a pair has here. */
const synced = (...folders: (string | null)[]) => () => folders;
const unused = (): never => { throw new Error("the synced files are read only for a folder that was never listed"); };

const seen = (w: WithheldFolders): string[] => ["work", "deep", "deeper", "other"].filter((id) => w.has(id));

const fresh = (): WithheldFolders => new WithheldFolders("root", undefined);

test("everything in a locked folder is withheld, at every depth, until a listing has shown it open", () => {
  const w = fresh();
  assert.deepEqual(seen(w), []);
  w.note(new Set(["work"]), ALL, unused);
  assert.deepEqual(seen(w), ["work", "deep", "deeper"]);
  w.settle(new Set(["work"]), OPEN);
  assert.deepEqual(seen(w), ["work", "deep", "deeper"]);

  // Open again: the changes since the last poll name the folders, not the files.
  assert.equal(w.opened(new Set(["work"]), [...OPEN.values()]), false);
  assert.equal(w.opened(none, [...ALL.values()]), true);
  w.note(none, ALL, unused);
  assert.deepEqual(seen(w), ["work", "deep", "deeper"]);
  w.settle(none, ALL);
  assert.deepEqual(seen(w), []);
  assert.equal(w.opened(none, [...ALL.values()]), false);
});

test("a folder that is locked with the full listing itself is known from the listing before", () => {
  const w = fresh();
  w.note(new Set(["deep"]), ALL, unused);
  w.settle(new Set(["deep"]), tree("work", "other"));
  assert.deepEqual(seen(w), ["deep", "deeper"]);
});

test("the outer one is open, the inner one stays locked", () => {
  const w = fresh();
  w.note(new Set(["work"]), ALL, unused);
  w.settle(new Set(["work"]), OPEN);
  assert.equal(w.opened(new Set(["deep"]), []), true);
  w.note(new Set(["deep"]), OPEN, unused);
  assert.deepEqual(seen(w), ["work", "deep", "deeper"]);
  w.settle(new Set(["deep"]), tree("work", "other"));
  assert.deepEqual(seen(w), ["deep", "deeper"]);
});

test("a folder that was deleted while the outer one was locked is no longer withheld when that is open", () => {
  const w = fresh();
  w.note(new Set(["work"]), tree("work", "work>gone", "work>deep"), unused);
  w.settle(new Set(["work"]), new Map());
  w.note(new Set(["deep"]), new Map(), unused);
  w.settle(new Set(["deep"]), tree("work"));
  assert.equal(w.has("deep"), true);
  assert.equal(w.has("gone"), false);
});

test("a folder that is moved out of a locked one asks for a listing, and is open after it", () => {
  const w = fresh();
  w.note(new Set(["work"]), ALL, unused);
  w.settle(new Set(["work"]), OPEN);
  assert.equal(w.opened(new Set(["work"]), [{ id: "deep" }]), true);
  w.settle(new Set(["work"]), tree("other", "other>deep", "deep>deeper"));
  assert.deepEqual(seen(w), ["work"]);
});

test("the pair's own folder: everything is withheld, and what stays locked in it later", () => {
  const w = fresh();
  w.note(new Set(["root"]), ALL, synced("work", "deep", "deeper", "other"));
  w.settle(new Set(["root"]), new Map());
  assert.deepEqual(seen(w), ["work", "deep", "deeper", "other"]);
  assert.equal(w.has("root"), true);
  assert.equal(w.has(null), true);

  assert.equal(w.opened(new Set(["work"]), [...OPEN.values()]), true);
  w.note(new Set(["work"]), new Map(), unused);
  w.settle(new Set(["work"]), OPEN);
  assert.deepEqual(seen(w), ["work", "deep", "deeper"]);
  assert.equal(w.has("root"), false);
  assert.equal(w.has(null), false);
});

test("a pair of a whole workspace has no folder of its own that could be locked", () => {
  const w = new WithheldFolders(null, undefined);
  const all = new Map([["work", { id: "work", parent_id: null }], ["deep", { id: "deep", parent_id: "work" }]]);
  w.settle(none, all);
  w.note(new Set(["work"]), all, unused);
  assert.equal(w.has("deep"), true);
  assert.equal(w.has(null), false);
});

test("what is remembered outlives the app", () => {
  const w = fresh();
  w.note(new Set(["work"]), ALL, unused);
  w.settle(new Set(["work"]), OPEN);
  const again = new WithheldFolders("root", w.save());
  assert.deepEqual(seen(again), ["work", "deep", "deeper"]);
  assert.equal(again.save(), w.save());
  assert.equal(again.note(new Set(["work"]), OPEN, unused), false);
});

test("a folder that was made and locked before the next look has nothing here", () => {
  const w = fresh();
  w.note(new Set(["work"]), ALL, unused);
  w.settle(new Set(["work"]), OPEN);
  assert.equal(w.note(new Set(["work", "new"]), OPEN, synced("work", "deep", "other", null)), true);
  w.settle(new Set(["work", "new"]), OPEN);
  assert.equal(w.note(new Set(["work", "new"]), OPEN, unused), false);
  // The other one opens, without a folder that was deleted meanwhile.
  w.note(new Set(["new"]), OPEN, unused);
  w.settle(new Set(["new"]), tree("work", "other"));
  assert.deepEqual(seen(w), []);
  assert.equal(w.has("new"), true);
});

test("nothing written down: files whose folder is not listed may be in the locked one", () => {
  for (const saved of [undefined, "", "{", "null", "[]", '{"top":["work"]}', '{"top":["work"],"inside":[1],"unsure":[]}']) {
    const w = new WithheldFolders("root", saved);
    w.note(new Set(["work"]), OPEN, synced("deep", "other", "root", null, "deep"));
    w.settle(new Set(["work"]), OPEN);
    assert.deepEqual(seen(w), ["work", "deep"], String(saved));
    assert.equal(w.has(null), false);
    // Not in it after all, or open again.
    assert.equal(w.opened(new Set(["work"]), [{ id: "deep" }]), true);
    w.settle(new Set(["work"]), tree("other", "other>deep"));
    assert.deepEqual(seen(w), ["work"]);
  }
});

test("with nothing locked there is no doubt", () => {
  const w = fresh();
  assert.equal(w.note(none, OPEN, unused), false);
  w.settle(none, OPEN);
  assert.deepEqual(seen(w), []);
});

test("a doubt ends when nothing is locked any more", () => {
  const w = fresh();
  w.note(new Set(["root"]), new Map(), synced("work", "deep"));
  w.settle(new Set(["root"]), new Map());
  // The pair's own folder is open, one in it is not.
  w.note(new Set(["work"]), new Map(), synced("work", "deep"));
  w.settle(new Set(["work"]), OPEN);
  assert.deepEqual(seen(w), ["work", "deep"]);
  w.settle(none, OPEN);
  assert.deepEqual(seen(w), []);
});

test("folders that name each other as parent do not hang it", () => {
  const loop = new Map([["a", { id: "a", parent_id: "b" }], ["b", { id: "b", parent_id: "a" }], ["work", { id: "work", parent_id: "work" }]]);
  const w = fresh();
  w.note(new Set(["work"]), loop, unused);
  w.settle(new Set(["work"]), new Map());
  assert.equal(w.has("work"), true);
  assert.equal(w.has("a"), false);
});
