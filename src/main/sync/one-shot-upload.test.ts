// apps/desktop/src/main/sync/one-shot-upload.test.ts
//
// The rules of the one-request upload, which the sync client and the window
// both follow: how the address is built, what each answer means, and which
// tries repeat the same key. node --test resolves imports literally, so the
// ".ts" extension is required.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ONE_SHOT_MAX_BYTES,
  judgeOneShot,
  oneShotPath,
  sendOneShot,
  type OneShotAnswer,
} from "./one-shot-upload.ts";

const MARKER = "one-shot";

describe("oneShotPath", () => {
  it("carries every name exactly, whatever is in it", () => {
    const names = [
      "a&b=c.txt",
      "1+1 = 2.txt",
      "#1 100%.txt",
      "100%25.txt",
      "caf\u00e9.txt",
      "cafe\u0301.txt", // the same word with a combining accent: another name
      "\u{1F469}\u200d\u{1F469}\u200d\u{1F467} family.jpg",
      "\u65e5\u672c\u8a9e.pdf",
      " spaces around .txt ",
      "null",
    ];
    for (const name of names) {
      const url = new URL(`https://api.test${oneShotPath({ workspaceId: "ws", fileName: name })}`);
      assert.equal(url.pathname, "/api/upload/file");
      assert.equal(url.searchParams.get("file_name"), name);
      assert.equal(url.hash, "", name);
      assert.deepEqual([...url.searchParams.keys()], ["workspace_id", "file_name"], name);
    }
  });

  it("leaves out what is not known instead of sending null", () => {
    const path = oneShotPath({ workspaceId: "ws", fileName: "a.txt", folderId: null, fileId: undefined, expectedVersion: null });
    assert.equal(path, "/api/upload/file?workspace_id=ws&file_name=a.txt");
  });

  it("names the folder, the replaced file and the version it replaces", () => {
    const q = new URL(`https://api.test${oneShotPath({
      workspaceId: "ws", fileName: "a.txt", folderId: "fold", fileId: "f1", expectedVersion: 7,
    })}`).searchParams;
    assert.equal(q.get("folder_id"), "fold");
    assert.equal(q.get("file_id"), "f1");
    assert.equal(q.get("expected_version"), "7");
  });

  it("sends version 0, which means that the name must be free", () => {
    const q = new URL(`https://api.test${oneShotPath({ workspaceId: "ws", fileName: "a.txt", expectedVersion: 0 })}`).searchParams;
    assert.equal(q.get("expected_version"), "0");
  });
});

describe("judgeOneShot", () => {
  const file = { id: "f1", version: 1 };
  const cases: [string, OneShotAnswer, string][] = [
    ["201 with the file", { status: 201, data: { ok: true, file }, marker: MARKER }, "stored"],
    ["200 of an earlier try", { status: 200, data: { ok: true, file }, marker: MARKER }, "stored"],
    ["a success nobody can read", { status: 200, data: {}, marker: null }, "repeat"],
    ["a success without a file id", { status: 201, data: { ok: true, file: {} }, marker: MARKER }, "repeat"],
    ["ok:false under a 200", { status: 200, data: { ok: false, error: "no" }, marker: MARKER }, "refused"],

    ["the first try is still running", { status: 409, data: { ok: false, error: "in progress" }, marker: MARKER, retryAfter: "5" }, "busy"],
    ["the key belongs to another file", { status: 409, data: { ok: false, error: "x", code: "idempotency_key_reused" }, marker: MARKER }, "new-key"],
    ["the same, with a wait beside it", { status: 409, data: { ok: false, error: "x", code: "idempotency_key_reused" }, marker: MARKER, retryAfter: "5" }, "new-key"],
    ["a version conflict", { status: 409, data: { ok: false, error: "version_conflict", current_version: 4 }, marker: MARKER }, "refused"],
    ["a version conflict with a wait beside it", { status: 409, data: { ok: false, error: "version_conflict", current_version: 4 }, marker: MARKER, retryAfter: "5" }, "refused"],
    ["another upload of the file won", { status: 409, data: { ok: false, error: "Another upload of this file finished first; upload it again" }, marker: MARKER }, "refused"],
    ["a 409 with a code of its own and a wait", { status: 409, data: { ok: false, error: "x", code: "backup_locked" }, marker: MARKER, retryAfter: "60" }, "refused"],

    ["413 of this route", { status: 413, data: { ok: false, error: "x", code: "upload_one_shot_too_large" }, marker: MARKER }, "two-step"],
    ["413 for the storage", { status: 413, data: { ok: false, error: "Storage is full", code: "quota_exceeded" }, marker: MARKER }, "refused"],
    ["404 from a server without the route", { status: 404, data: { ok: false, error: "Not found" }, marker: null }, "two-step"],
    ["405 from a server without the route", { status: 405, data: {}, marker: null }, "two-step"],
    ["404 for a folder that is gone", { status: 404, data: { ok: false, error: "Folder not found" }, marker: MARKER }, "refused"],
    ["405 with the marker", { status: 405, data: {}, marker: MARKER }, "refused"],

    ["400", { status: 400, data: { ok: false, error: "x" }, marker: MARKER }, "refused"],
    ["too many uploads at once", { status: 400, data: { ok: false, error: "x", error_code: "concurrent_upload_limit" }, marker: MARKER }, "refused"],
    ["401", { status: 401, data: { ok: false }, marker: null }, "refused"],
    ["403", { status: 403, data: { ok: false }, marker: MARKER }, "refused"],
    ["429", { status: 429, data: { ok: false }, marker: null, retryAfter: "7" }, "refused"],

    ["500", { status: 500, data: { ok: false, error: "x" }, marker: MARKER }, "repeat"],
    ["502 in front of the server", { status: 502, data: {}, marker: null }, "repeat"],
    ["503 while a workspace moves", { status: 503, data: { ok: false }, marker: null, retryAfter: "5" }, "repeat"],
    ["503 of a paused app", { status: 503, data: { code: "surface_disabled" }, marker: null }, "refused"],
    ["a redirect", { status: 302, data: {}, marker: null }, "repeat"],
  ];
  for (const [name, answer, verdict] of cases) {
    it(`${name}: ${verdict}`, () => assert.equal(judgeOneShot(answer), verdict));
  }
});

describe("sendOneShot", () => {
  const stored = (status = 201): OneShotAnswer => ({ status, data: { ok: true, file: { id: "f1" } }, marker: MARKER });
  const busy: OneShotAnswer = { status: 409, data: { ok: false, error: "in progress" }, marker: MARKER, retryAfter: "5" };
  const reused: OneShotAnswer = { status: 409, data: { ok: false, code: "idempotency_key_reused" }, marker: MARKER };
  const broken: OneShotAnswer = { status: 500, data: { ok: false, error: "boom" }, marker: MARKER };
  const conflict: OneShotAnswer = { status: 409, data: { ok: false, error: "version_conflict", current_version: 2 }, marker: MARKER };

  /** Plays the answers in order (the last one for ever) and notes each key and wait. */
  function play(...answers: (OneShotAnswer | Error)[]) {
    const keys: string[] = [];
    const waits: number[] = [];
    let made = 0;
    const result = sendOneShot({
      async send(key) {
        const next = answers[Math.min(keys.length, answers.length - 1)];
        keys.push(key);
        if (next instanceof Error) throw next;
        return next;
      },
      newKey: () => `key-${++made}`,
      wait: (failures) => [10, 20][failures - 1] ?? null,
      sleep: async (ms) => { waits.push(ms); },
      isFinal: (err) => (err as Error).message === "stop",
    });
    return { result, keys, waits };
  }

  it("asks once when the file is stored at once", async () => {
    const { result, keys, waits } = play(stored());
    assert.deepEqual(await result, { stored: true, answer: stored(), unsure: false });
    assert.deepEqual([keys, waits], [["key-1"], []]);
  });

  it("repeats a lost connection and a server error under the same key", async () => {
    const { result, keys, waits } = play(new Error("socket hang up"), broken, stored(200));
    assert.equal((await result)?.stored, true);
    assert.deepEqual([keys, waits], [["key-1", "key-1", "key-1"], [10, 20]]);
  });

  it("gives up when the waits are used up: the last answer, or the last error", async () => {
    const answered = play(broken);
    assert.deepEqual(await answered.result, { stored: false, answer: broken, unsure: true });
    assert.equal(answered.keys.length, 3);

    const lost = play(new Error("ETIMEDOUT"));
    await assert.rejects(lost.result, /ETIMEDOUT/);
    assert.equal(lost.keys.length, 3);
  });

  it("never repeats what no repeat can help", async () => {
    const { result, keys } = play(new Error("stop"));
    await assert.rejects(result, /stop/);
    assert.equal(keys.length, 1);
  });

  it("waits for a first try that is still running, as long as the server says, with the same key", async () => {
    const { result, keys, waits } = play(busy, stored(200));
    assert.equal((await result)?.stored, true);
    assert.deepEqual([keys, waits], [["key-1", "key-1"], [5000]]);
  });

  it("takes a new key after two such waits, without a third one", async () => {
    const { result, keys, waits } = play(busy, busy, busy, stored());
    assert.equal((await result)?.stored, true);
    assert.deepEqual([keys, waits], [["key-1", "key-1", "key-1", "key-2"], [5000, 5000]]);
  });

  it("still takes a new key when every wait for a failed try is used up", async () => {
    // The line drops for a few seconds: two tries fail, and the server still
    // counts the first one as running, longer than anybody waits for it.
    const { result, keys, waits } = play(new Error("socket hang up"), new Error("ENETDOWN"), busy, busy, busy, stored());
    assert.equal((await result)?.stored, true);
    assert.deepEqual([keys, waits], [["key-1", "key-1", "key-1", "key-1", "key-1", "key-2"], [10, 20, 5000, 5000]]);
  });

  it("takes a new key at once when the key belongs to another file", async () => {
    const { result, keys, waits } = play(reused, stored());
    assert.equal((await result)?.stored, true);
    assert.deepEqual([keys, waits], [["key-1", "key-2"], []]);
  });

  it("ends even when every key is refused or every try is still running", async () => {
    const keysRefused = play(reused);
    assert.equal((await keysRefused.result)?.stored, false);
    assert.deepEqual(keysRefused.keys, ["key-1", "key-2", "key-3"]);

    const alwaysBusy = play(busy);
    assert.equal((await alwaysBusy.result)?.stored, false);
    assert.equal(alwaysBusy.keys.length, 9);
    assert.equal(new Set(alwaysBusy.keys).size, 3);
  });

  it("understands a wait given as a date", async () => {
    const { result, waits } = play({ ...busy, retryAfter: new Date(Date.now() + 30_000).toUTCString() }, stored(200));
    await result;
    assert.ok(waits[0] > 25_000 && waits[0] <= 30_000, `waited ${waits[0]}`);
  });

  it("answers null for a server that wants the two steps, and does not repeat", async () => {
    const { result, keys } = play({ status: 404, data: {}, marker: null });
    assert.equal(await result, null);
    assert.equal(keys.length, 1);
  });

  it("hands a refusal back at once", async () => {
    const full: OneShotAnswer = { status: 400, data: { ok: false, error: "Storage limit reached" }, marker: MARKER };
    const { result, keys } = play(full);
    assert.deepEqual(await result, { stored: false, answer: full, unsure: false });
    assert.equal(keys.length, 1);
  });

  it("says when an earlier try may have stored the file after all", async () => {
    for (const before of [new Error("socket hang up"), broken, busy]) {
      const { result } = play(before, conflict);
      assert.deepEqual(await result, { stored: false, answer: conflict, unsure: true });
    }
    // A key that belongs to another file stored nothing of ours.
    assert.equal((await play(reused, conflict).result)?.unsure, false);
  });
});

describe("the size limit", () => {
  it("is 8 MB", () => assert.equal(ONE_SHOT_MAX_BYTES, 8 * 1024 * 1024));
});
