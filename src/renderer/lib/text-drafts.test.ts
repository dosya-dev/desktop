import { test } from "node:test";
import assert from "node:assert/strict";

import {
  clearAllDrafts, createEditorDraft, draftKey, draftToOffer, dropDraftsOfOthers, holdDrafts, removeDraft, saveDraft,
  type DraftStorage,
} from "./text-drafts.ts";

/** A Map-backed Storage, with a switch to make every call throw and a limit like the browser's. */
function memoryStorage(limit = Infinity): DraftStorage & { map: Map<string, string>; broken: boolean } {
  const map = new Map<string, string>();
  const used = () => [...map].reduce((n, [k, v]) => n + k.length + v.length, 0);
  const s = {
    map,
    broken: false,
    get length() { if (s.broken) throw new Error("denied"); return map.size; },
    key(i: number) { if (s.broken) throw new Error("denied"); return [...map.keys()][i] ?? null; },
    getItem(k: string) { if (s.broken) throw new Error("denied"); return map.get(k) ?? null; },
    setItem(k: string, v: string) {
      if (s.broken) throw new Error("denied");
      const old = map.has(k) ? k.length + map.get(k)!.length : 0;
      if (used() - old + k.length + v.length > limit) throw new Error("QuotaExceededError");
      map.set(k, v);
    },
    removeItem(k: string) { if (s.broken) throw new Error("denied"); map.delete(k); },
  };
  return s;
}

const file = { workspaceId: "ws1", fileId: "f1" };
const ref = { ...file, version: 3 };
/** What the file says when it is opened. */
const opened = { text: "original", updatedAtSec: 4 };
const texts = (s: { map: Map<string, string> }) => [...s.map.values()].map((v) => JSON.parse(v).text).sort();

test("the key names the workspace, the file and the version", () => {
  assert.equal(draftKey(ref), "dosya_text_draft:ws1:f1:v3");
  assert.notEqual(draftKey(ref), draftKey({ ...ref, version: 4 }));
  assert.notEqual(draftKey(ref), draftKey({ ...ref, workspaceId: "ws2" }));
});

test("a saved draft is offered with its time and the version it was written against", () => {
  const s = memoryStorage();
  saveDraft(s, ref, "edited", 5_000, "u1");
  const offer = draftToOffer(s, ref, opened, "u1");
  assert.equal(offer?.text, "edited");
  assert.equal(offer?.savedAt, 5_000);
  assert.equal(offer?.version, 3);
});

test("garbage in storage reads as no draft", () => {
  const s = memoryStorage();
  for (const junk of ["{not json", "null", "[]", JSON.stringify({ text: 5 }), JSON.stringify({ text: "x" })]) {
    s.setItem(draftKey(ref), junk);
    assert.equal(draftToOffer(s, ref, opened, "u1"), null, junk);
    assert.doesNotThrow(() => dropDraftsOfOthers(s, "u1"));
  }
  s.map.clear();
  s.setItem("dosya_text_draft:ws1:f1:vlatest", JSON.stringify({ text: "x", savedAt: 5_000 }));
  assert.equal(draftToOffer(s, ref, opened, "u1"), null);
});

test("storage that is missing or throws never breaks the editor", () => {
  const broken = memoryStorage();
  broken.broken = true;
  for (const s of [broken, null]) {
    assert.doesNotThrow(() => { if (s) saveDraft(s, ref, "x", 1, "u1"); });
    assert.equal(draftToOffer(s, ref, opened, "u1"), null);
    assert.doesNotThrow(() => clearAllDrafts(s));
    assert.doesNotThrow(() => dropDraftsOfOthers(s, "u1"));
    assert.doesNotThrow(() => holdDrafts(s, "u1")());
    assert.doesNotThrow(() => {
      const draft = createEditorDraft(s, file);
      draft.keep(3, "x", 1, "u1");
      draft.takenBack();
      draft.keep(3, "x", 1, "u1");
      draft.drop();
    });
  }
});

// ── What is offered ──────────────────────────────────────

test("a draft that says what the file says is not offered: it was saved, so it goes", () => {
  const s = memoryStorage();
  saveDraft(s, { ...ref, version: 2 }, "original", 5_000, "u1");
  assert.equal(draftToOffer(s, ref, opened, "u1"), null);
  assert.equal(s.map.size, 0);
});

test("a draft written against an older version is still offered when the file has moved on", () => {
  const s = memoryStorage();
  saveDraft(s, ref, "edited", 5_000, "u1");
  const offer = draftToOffer(s, { ...ref, version: 5 }, { text: "by a colleague", updatedAtSec: 60 }, "u1");
  assert.equal(offer?.text, "edited");
  assert.equal(offer?.version, 3);
});

test("of several drafts the one with the latest version is offered, then the latest written", () => {
  const s = memoryStorage();
  saveDraft(s, { ...ref, version: 2 }, "v2, written last", 9_000, "u1");
  saveDraft(s, ref, "v3, first", 5_000, "u1");
  saveDraft(s, { ...ref, place: 2 }, "v3, second", 6_000, "u1");
  saveDraft(s, { ...ref, version: 10 }, "v10", 1_000, "u1");
  const order: string[] = [];
  for (let offer = draftToOffer(s, ref, opened, "u1"); offer; offer = draftToOffer(s, ref, opened, "u1")) {
    order.push(offer.text);
    removeDraft(s, offer);
  }
  assert.deepEqual(order, ["v10", "v3, second", "v3, first", "v2, written last"]);
});

test("a clock that was set back, or a rename after the draft was written, hides nothing", () => {
  const s = memoryStorage();
  saveDraft(s, ref, "edited", 1_000, "u1");
  assert.equal(draftToOffer(s, ref, { text: "original", updatedAtSec: 99_999 }, "u1")?.text, "edited");
});

test("without version numbers only the clock tells whether the file has changed since", () => {
  const s = memoryStorage();
  const unknown = { ...file, version: 0 };
  saveDraft(s, unknown, "edited", 5_000, "u1");
  assert.equal(draftToOffer(s, unknown, { text: "original", updatedAtSec: 6 }, "u1"), null);
  assert.equal(draftToOffer(s, unknown, { text: "original", updatedAtSec: 4 }, "u1")?.text, "edited");
});

test("another file's draft is not this one's", () => {
  const s = memoryStorage();
  saveDraft(s, { ...ref, fileId: "f10" }, "f10", 5_000, "u1");
  saveDraft(s, { ...ref, workspaceId: "ws10" }, "ws10", 5_000, "u1");
  assert.equal(draftToOffer(s, ref, opened, "u1"), null);
});

// ── Whose it is ──────────────────────────────────────────

test("only the person who wrote a draft is offered it", () => {
  const s = memoryStorage();
  saveDraft(s, ref, "private", 5_000, "u1");
  assert.equal(draftToOffer(s, ref, opened, "u2"), null);
  // Nor while it is not known who is asking.
  assert.equal(draftToOffer(s, ref, opened, null), null);
  assert.equal(draftToOffer(s, ref, { ...opened, text: "private" }, "u2"), null);
  assert.equal(draftToOffer(s, ref, opened, "u1")?.text, "private");
});

test("a draft from an earlier release names nobody and is offered to whoever opens the file", () => {
  const s = memoryStorage();
  s.setItem("dosya_text_draft:ws1:f1:v3", JSON.stringify({ text: "edited", savedAt: 5_000 }));
  assert.equal(draftToOffer(s, ref, opened, "u1")?.text, "edited");
  assert.equal(draftToOffer(s, ref, opened, null)?.text, "edited");
  dropDraftsOfOthers(s, "u1");
  assert.equal(s.map.size, 1);
});

test("signing in removes what other people left unsaved, and nothing else", () => {
  const s = memoryStorage();
  saveDraft(s, ref, "mine", 1, "u1");
  saveDraft(s, { ...ref, place: 2 }, "theirs", 1, "u2");
  saveDraft(s, { ...ref, fileId: "f2" }, "theirs too", 1, "u3");
  saveDraft(s, { ...ref, fileId: "f3" }, "nobody's", 1);
  s.setItem("unrelated", JSON.stringify({ text: "x", savedAt: 1, by: "u2" }));
  dropDraftsOfOthers(s, "u1");
  assert.deepEqual(texts(s), ["mine", "nobody's", "x"]);
});

test("a sign-out removes every draft, and nothing else", () => {
  const s = memoryStorage();
  saveDraft(s, ref, "a", 1, "u1");
  saveDraft(s, { ...ref, place: 2 }, "b", 1, "u2");
  s.setItem("dosya_text_draft:ws1:f9:v1", "{not json");
  s.setItem("unrelated", "x");
  clearAllDrafts(s);
  assert.deepEqual([...s.map.keys()], ["unrelated"]);
});

// ── One open editor ──────────────────────────────────────

test("an editor keeps its text under the version's key, names the person, and drops it when it is done", () => {
  const s = memoryStorage();
  const draft = createEditorDraft(s, file);
  draft.keep(3, "a", 1_000, "u1");
  draft.keep(3, "ab", 2_000, "u1");
  assert.deepEqual(JSON.parse(s.getItem("dosya_text_draft:ws1:f1:v3")!), { text: "ab", savedAt: 2_000, by: "u1" });
  draft.drop();
  assert.equal(s.map.size, 0);
  // The next text starts from the version that was saved.
  draft.keep(4, "abc", 3_000, "u1");
  assert.deepEqual([...s.map.keys()], ["dosya_text_draft:ws1:f1:v4"]);
});

test("a text keeps its author when their session ends, or another begins, under the open editor", () => {
  const s = memoryStorage();
  const draft = createEditorDraft(s, file);
  const by = () => JSON.parse(s.getItem(draftKey(ref))!).by;
  draft.keep(3, "a", 1_000, null); // not known yet
  assert.equal(by(), undefined);
  draft.keep(3, "ab", 2_000, "u1");
  draft.keep(3, "abc", 3_000, null);
  assert.equal(by(), "u1");
  draft.keep(3, "abcd", 4_000, "u2");
  assert.equal(by(), "u1");
});

test("typing on never writes over a draft that is still on offer", () => {
  const s = memoryStorage();
  saveDraft(s, ref, "from the crash", 1_000, "u1");
  const draft = createEditorDraft(s, file);
  draft.keep(3, "new typing", 2_000, "u1");
  assert.deepEqual(texts(s), ["from the crash", "new typing"]);
  draft.drop(); // saved
  assert.deepEqual(texts(s), ["from the crash"]);
});

test("two tabs keep a text each, and each removes only its own", () => {
  const s = memoryStorage();
  const one = createEditorDraft(s, file);
  const two = createEditorDraft(s, file);
  one.keep(3, "tab one", 1_000, "u1");
  two.keep(3, "tab two", 1_000, "u1");
  one.keep(3, "tab one, more", 2_000, "u1");
  two.drop();
  assert.deepEqual(texts(s), ["tab one, more"]);
});

test("a tab left open by the last person never writes over the next one's text", () => {
  const s = memoryStorage();
  const old = createEditorDraft(s, file);
  old.keep(3, "written by u1", 1_000, "u1");
  clearAllDrafts(s); // u1 signs out in another tab, u2 signs in
  const next = createEditorDraft(s, file);
  next.keep(3, "written by u2", 2_000, "u2");
  old.keep(3, "written by u1, more", 3_000, "u1");
  old.drop();
  assert.deepEqual(texts(s), ["written by u2"]);
  assert.equal(draftToOffer(s, ref, opened, "u2")?.text, "written by u2");
});

test("restoring goes on beside the restored draft, and both go once the work is saved", () => {
  const s = memoryStorage();
  saveDraft(s, ref, "from the crash", 1_000, "u1");
  const offer = draftToOffer(s, ref, opened, "u1") ?? assert.fail();
  const draft = createEditorDraft(s, file);
  draft.keep(3, "x", 2_000, "u1");
  draft.goOnWith(offer, 2_500);
  draft.keep(3, "from the crash", 2_600, "u1");
  assert.deepEqual(texts(s), ["from the crash", "x"]); // no second copy of it
  draft.keep(3, "from the crash, and more", 3_000, "u1");
  assert.deepEqual(texts(s), ["from the crash", "from the crash, and more", "x"]);
  // After another crash the latest is offered.
  assert.equal(draftToOffer(s, ref, opened, "u1")?.text, "from the crash, and more");
  draft.drop();
  assert.equal(s.map.size, 0);
});

test("a restore that is undone gives neither text up, however often it goes back and forth", () => {
  const s = memoryStorage();
  saveDraft(s, ref, "two hours", 1_000, "u1");
  const offer = draftToOffer(s, ref, opened, "u1") ?? assert.fail();
  const draft = createEditorDraft(s, file);
  draft.keep(3, "typed first", 2_000, "u1");
  draft.goOnWith(offer, 2_500);
  for (let i = 0; i < 3; i++) {
    draft.keep(3, "typed first", 3_000 + i, "u1"); // Undo
    assert.deepEqual(texts(s), ["two hours", "typed first"]);
    draft.keep(3, "two hours", 4_000 + i, "u1"); // Redo
    assert.deepEqual(texts(s), ["two hours", "typed first"]);
  }
  draft.keep(3, "typed first", 5_000, "u1");
  draft.keep(3, "typed first, and on", 6_000, "u1");
  assert.deepEqual(texts(s), ["two hours", "typed first, and on"]);
  draft.drop(); // saved without the restored text, which is still unsaved
  assert.deepEqual(texts(s), ["two hours"]);
});

test("restored, undone, redone, edited and saved, it is not offered again", () => {
  const s = memoryStorage();
  saveDraft(s, ref, "old", 1_000, "u1");
  const draft = createEditorDraft(s, file);
  draft.goOnWith(draftToOffer(s, ref, opened, "u1") ?? assert.fail(), 2_000);
  draft.takenBack();
  draft.keep(3, "old", 3_000, "u1");
  draft.keep(3, "old plus", 4_000, "u1");
  draft.drop();
  assert.equal(s.map.size, 0);
});

test("a restored draft belongs to its new tab: the one that wrote it leaves it alone", () => {
  for (const after of ["typed on", "closed"]) {
    const s = memoryStorage();
    const wrote = createEditorDraft(s, file);
    wrote.keep(3, "two hours", 1_000, "u1");
    const took = createEditorDraft(s, file);
    // Within the same millisecond, or with a clock that was set back.
    took.goOnWith(draftToOffer(s, ref, opened, "u1") ?? assert.fail(), 900);
    if (after === "typed on") wrote.keep(3, "two hours, and one more", 2_000, "u1");
    wrote.drop();
    assert.deepEqual(texts(s), ["two hours"], after);
    took.drop();
    assert.equal(s.map.size, 0, after);
  }
});

test("a draft whose tab wrote on before Restore was clicked is kept as its own text", () => {
  const s = memoryStorage();
  const wrote = createEditorDraft(s, file);
  wrote.keep(3, "one", 1_000, "u1");
  const offer = draftToOffer(s, ref, opened, "u1") ?? assert.fail();
  wrote.keep(3, "one, two", 2_000, "u1");
  const took = createEditorDraft(s, file);
  took.goOnWith(offer, 3_000);
  took.keep(3, "one", 3_500, "u1");
  assert.deepEqual(texts(s), ["one", "one, two"]);
  took.drop();
  assert.deepEqual(texts(s), ["one, two"]);
});

test("when all places are taken the oldest text makes room, never the one on offer", () => {
  const s = memoryStorage();
  // Written out of order, so the latest is not the last one in the row.
  [3_000, 1_000, 5_000, 2_000, 4_000].forEach((at, i) => saveDraft(s, { ...ref, place: i + 1 }, `at ${at}`, at, "u1"));
  assert.equal(draftToOffer(s, ref, opened, "u1")?.text, "at 5000");
  createEditorDraft(s, file).keep(3, "new", 6_000, "u1");
  assert.deepEqual(texts(s), ["at 2000", "at 3000", "at 4000", "at 5000", "new"]);
});

test("text typed and taken back leaves no draft, but undoing a restore does not give that draft up", () => {
  const s = memoryStorage();
  const draft = createEditorDraft(s, file);
  draft.keep(3, "x", 1_000, "u1");
  draft.takenBack();
  assert.equal(s.map.size, 0);

  saveDraft(s, ref, "from the crash", 1_000, "u1");
  draft.goOnWith(draftToOffer(s, ref, opened, "u1") ?? assert.fail(), 1_500);
  draft.takenBack();
  assert.deepEqual(texts(s), ["from the crash"]);
  // What is typed from here on is another text again.
  draft.keep(3, "y", 2_000, "u1");
  assert.deepEqual(texts(s), ["from the crash", "y"]);
  draft.takenBack();
  assert.deepEqual(texts(s), ["from the crash"]);
});

test("a discarded offer goes, unless its tab has written on since", () => {
  const s = memoryStorage();
  const live = createEditorDraft(s, file);
  live.keep(3, "first line", 1_000, "u1");
  const offer = draftToOffer(s, ref, opened, "u1") ?? assert.fail();
  live.keep(3, "first line, second line", 2_000, "u1");
  removeDraft(s, offer);
  assert.deepEqual(texts(s), ["first line, second line"]);
  removeDraft(s, draftToOffer(s, ref, opened, "u1") ?? assert.fail());
  assert.equal(s.map.size, 0);
});

test("texts nobody ever answers for do not pile up without end", () => {
  const s = memoryStorage();
  for (let i = 0; i < 40; i++) createEditorDraft(s, file).keep(3, `text ${i}`, i, "u1");
  assert.ok(s.map.size <= 5, `${s.map.size} drafts`);
  assert.equal(draftToOffer(s, ref, opened, "u1")?.text, "text 39");
});

test("a full storage keeps the last text that fitted, and never throws", () => {
  const s = memoryStorage(5_000_000);
  const draft = createEditorDraft(s, file);
  draft.keep(3, "small", 1_000, "u1");
  draft.keep(3, "x".repeat(5_000_000), 2_000, "u1");
  assert.deepEqual(texts(s), ["small"]);
  draft.keep(3, "small again", 3_000, "u1");
  assert.deepEqual(texts(s), ["small again"]);
  draft.drop();
  // Nothing fits at all: still no throw, and a later text goes in once there is room.
  s.map.set("other", "x".repeat(4_999_990));
  draft.keep(3, "text", 4_000, "u1");
  assert.equal(s.map.size, 1);
  s.map.delete("other");
  draft.keep(3, "text", 5_000, "u1");
  assert.deepEqual(texts(s), ["text"]);
});

test("any text survives the round trip", () => {
  const s = memoryStorage();
  for (const text of ["", "\n", "İstanbul, 東京, עברית", "👩‍👩‍👧", "\ud83d", "\u0000\u2028", '"quotes" and \\ and :v9:']) {
    saveDraft(s, ref, text, 5_000, "u1");
    assert.equal(draftToOffer(s, ref, opened, "u1")?.text, text);
  }
});

// ── A wipe of the whole storage ──────────────────────────

test("drafts come through a wipe of the storage and stay with whoever wrote them", () => {
  const s = memoryStorage();
  saveDraft(s, ref, "mine", 1_000, "u1");
  saveDraft(s, { ...ref, fileId: "f2" }, "theirs", 1_000, "u2");
  s.setItem("dosya_text_draft:ws1:f3:v1", JSON.stringify({ text: "from an earlier release", savedAt: 2_000 }));
  s.setItem("unrelated", "x");
  const putBack = holdDrafts(s, "u1");
  s.map.clear();
  putBack();
  // The window that wipes may belong to the last person: the next one's text is
  // not given up for it, and it is still offered to nobody else.
  assert.deepEqual(texts(s), ["from an earlier release", "mine", "theirs"]);
  assert.equal(draftToOffer(s, { ...ref, fileId: "f2" }, opened, "u1"), null);
  assert.equal(draftToOffer(s, { ...ref, fileId: "f2" }, opened, "u2")?.text, "theirs");
  // The one that named nobody is this person's from now on, not the next one's.
  assert.equal(draftToOffer(s, { workspaceId: "ws1", fileId: "f3", version: 1 }, opened, "u2"), null);
  assert.equal(draftToOffer(s, { workspaceId: "ws1", fileId: "f3", version: 1 }, opened, "u1")?.savedAt, 2_000);
});

test("the open editor goes on in its own draft after the wipe", () => {
  const s = memoryStorage();
  const draft = createEditorDraft(s, file);
  draft.keep(3, "before", 1_000, "u1");
  const putBack = holdDrafts(s, "u1");
  s.map.clear();
  putBack();
  draft.keep(3, "before and after", 2_000, "u1");
  assert.deepEqual(texts(s), ["before and after"]);
});

test("what was typed during the wipe is newer and stays", () => {
  const s = memoryStorage();
  const draft = createEditorDraft(s, file);
  draft.keep(3, "before", 1_000, "u1");
  const putBack = holdDrafts(s, "u1");
  s.map.clear();
  draft.keep(3, "typed meanwhile", 900, "u1"); // whatever the clock says
  putBack();
  assert.deepEqual(texts(s), ["typed meanwhile"]);
  draft.keep(3, "and more", 1_100, "u1");
  assert.deepEqual(texts(s), ["and more"]);
});

test("one draft that does not fit any more does not take the others with it", () => {
  const s = memoryStorage(2_000);
  saveDraft(s, { ...ref, fileId: "big" }, "x".repeat(1_500), 1_000, "u1");
  saveDraft(s, ref, "small", 1_000, "u1");
  const putBack = holdDrafts(s, "u1");
  s.map.clear();
  s.setItem("other", "x".repeat(1_000));
  putBack();
  assert.equal(draftToOffer(s, ref, opened, "u1")?.text, "small");
});
