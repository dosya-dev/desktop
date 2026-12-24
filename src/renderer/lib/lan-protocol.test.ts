import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CHUNK_BYTES,
  chunkOffsets,
  decodeFrame,
  encodeFrame,
  formatRoomCode,
  normaliseRoomCode,
  safeFileName,
  ReceiveAssembler,
  type Frame,
} from "./lan-protocol.ts";
import { readFileSync } from "node:fs";
import { setTranslator } from "./locale-state.ts";
import { makeT } from "../../i18n/translator.ts";

// The receive errors are catalog messages: translate them in English, as the app does.
const enMessages = JSON.parse(readFileSync(new URL("../../i18n/messages/en.json", import.meta.url), "utf8"));
setTranslator(makeT("en", enMessages, enMessages));

// The wire protocol for LAN transfer. One data channel, one file at a time:
// a JSON frame announces the file, binary frames carry its bytes in order
// (SCTP is ordered and reliable, so no sequence numbers are needed), and a
// closing frame ends it. Keeping the framing this small is what lets the
// receiver be a plain state machine with no buffering of the whole file.

// room codes
test("a room code is understood however a person types it", () => {
  for (const typed of ["K7MPX4QR2B", "k7mpx-4qr2b", " K7MPX 4QR2B ", "k7mpx\u20134qr2b\n", "Ｋ７ＭＰＸ４ＱＲ２Ｂ", "K7MPX-4QR2B-and-more"]) {
    assert.equal(normaliseRoomCode(typed), "K7MPX4QR2B", typed);
  }
});

test("characters no code can hold are dropped", () => {
  assert.equal(normaliseRoomCode("0O1IlLo-_"), "");
  assert.equal(normaliseRoomCode(""), "");
  assert.equal(normaliseRoomCode("\u{1F600}AB"), "AB");
});

test("a code is shown in two groups of five, also while it is typed", () => {
  assert.equal(formatRoomCode("K7MPX4QR2B"), "K7MPX-4QR2B");
  assert.equal(formatRoomCode("K7MPX4"), "K7MPX-4");
  assert.equal(formatRoomCode("K7MPX"), "K7MPX");
  assert.equal(formatRoomCode(""), "");
});

// frames
test("every frame survives the wire", () => {
  const frames: Frame[] = [
    { type: "hello", v: 1 },
    { type: "file-meta", id: "t1", name: "a.txt", size: 12, mimeType: "text/plain" },
    { type: "file-end", id: "t1" },
    { type: "file-cancel", id: "t1" },
    { type: "file-accept", id: "t1" },
    { type: "file-decline", id: "t1" },
    { type: "file-saved", id: "t1" },
    { type: "file-failed", id: "t1" },
    { type: "file-progress", id: "t1", received: 5 },
  ];
  for (const f of frames) assert.deepEqual(decodeFrame(encodeFrame(f)), f);
});

test("reads the frames of a page that sends no ids", () => {
  assert.deepEqual(decodeFrame('{"type":"file-meta","name":"a.txt","size":12,"mimeType":""}'), { type: "file-meta", name: "a.txt", size: 12, mimeType: "" });
  assert.deepEqual(decodeFrame('{"type":"file-end"}'), { type: "file-end" });
});

test("anything that is not a frame is ignored rather than thrown at the peer", () => {
  for (const text of [
    "{not json", "null", "[]", "7", '"file-end"', "{}", '{"type":"rm -rf","id":"t1"}',
    '{"type":"file-meta","name":7,"size":1}', '{"type":"file-meta","name":"a","size":-1}', '{"type":"file-meta","name":"a","size":1.5}',
    '{"type":"file-meta","name":"a","size":"1"}', '{"type":"file-saved"}', '{"type":"file-progress","id":"t1","received":-1}',
    '{"type":"__proto__","id":"t1"}',
  ]) {
    assert.equal(decodeFrame(text), null, text);
  }
});

test("an over-long name keeps its file type", () => {
  const name = safeFileName(`${"x".repeat(900)}.tar.gz`);
  assert.equal(name.length, 200);
  assert.match(name, /\.tar\.gz$/);
  assert.equal(safeFileName(".."), "received-file");
  assert.equal(safeFileName("C:\\Windows\\evil.dll"), "evil.dll");
});

// chunkOffsets
test("splits a file into chunk-sized slices covering every byte exactly once", () => {
  const size = CHUNK_BYTES * 2 + 5;
  const slices = [...chunkOffsets(size)];
  assert.deepEqual(slices, [
    { start: 0, end: CHUNK_BYTES },
    { start: CHUNK_BYTES, end: CHUNK_BYTES * 2 },
    { start: CHUNK_BYTES * 2, end: size },
  ]);
});

test("emits nothing for an empty file, which the control frames still bracket", () => {
  assert.deepEqual([...chunkOffsets(0)], []);
});

test("emits a single short slice for a file smaller than one chunk", () => {
  assert.deepEqual([...chunkOffsets(3)], [{ start: 0, end: 3 }]);
});

// ReceiveAssembler
const end = (id: string) => ({ type: "file-end", id }) as const;
const start = (id: string, name: string, size: number) =>
  ({ type: "file-meta", id, name, size, mimeType: "application/octet-stream" }) as const;

test("reports progress as chunks land and completes on the closing frame", async () => {
  const written: Uint8Array[] = [];
  const progress: number[] = [];
  const asm = new ReceiveAssembler({
    open: async () => ({ ok: true, id: "sink-1" }),
    write: async (_sink, bytes) => { written.push(bytes); },
    close: async () => ({ path: "/tmp/a.txt" }),
    abort: async () => {},
  });
  asm.onProgress = (_id, received) => progress.push(received);

  await asm.handleFrame(start("t1", "a.txt", 6));
  await asm.handleBinary(new Uint8Array([1, 2, 3]));
  await asm.handleBinary(new Uint8Array([4, 5, 6]));
  const done = await asm.handleFrame(end("t1"));

  assert.deepEqual(written.map((b) => [...b]), [[1, 2, 3], [4, 5, 6]]);
  assert.deepEqual(progress, [3, 6]);
  assert.deepEqual(done, { kind: "complete", id: "t1", name: "a.txt", path: "/tmp/a.txt" });
});

test("refuses bytes that arrive with no open file", async () => {
  const asm = new ReceiveAssembler({
    open: async () => ({ ok: true, id: "sink-1" }),
    write: async () => { throw new Error("must not write"); },
    close: async () => ({ path: "/tmp/x" }),
    abort: async () => {},
  });
  await assert.rejects(() => asm.handleBinary(new Uint8Array([1])), /no file is open/i);
});

test("aborts the sink when the sender overruns the size it declared", async () => {
  // A peer that keeps sending past `size` is either broken or hostile, and
  // the receiver is writing to a path the user chose - so it stops at the
  // declared length instead of letting the file grow without bound.
  let aborted = false;
  const asm = new ReceiveAssembler({
    open: async () => ({ ok: true, id: "sink-1" }),
    write: async () => {},
    close: async () => ({ path: "/tmp/a.txt" }),
    abort: async () => { aborted = true; },
  });

  await asm.handleFrame(start("t1", "a.txt", 2));
  await assert.rejects(() => asm.handleBinary(new Uint8Array([1, 2, 3])), /more bytes than declared/i);
  assert.equal(aborted, true);
});

test("abandons the partial file when the user declines the save dialog", async () => {
  const asm = new ReceiveAssembler({
    open: async () => ({ ok: false }),
    write: async () => { throw new Error("must not write"); },
    close: async () => ({ path: "/tmp/x" }),
    abort: async () => {},
  });

  const res = await asm.handleFrame(start("t1", "a.txt", 4));

  assert.deepEqual(res, { kind: "declined", id: "t1", name: "a.txt" });
  // Bytes for a declined transfer are dropped, not written and not fatal:
  // the sender has already started streaming by the time the user clicks.
  await asm.handleBinary(new Uint8Array([1, 2, 3, 4]));
});

test("sanitises a name that tries to escape the chosen directory", async () => {
  const names: string[] = [];
  const asm = new ReceiveAssembler({
    open: async (name) => { names.push(name); return { ok: true, id: "sink-1" }; },
    write: async () => {},
    close: async () => ({ path: "/tmp/evil" }),
    abort: async () => {},
  });

  await asm.handleFrame(start("t1", "../../../etc/passwd", 1));

  assert.deepEqual(names, ["passwd"]);
});

// Strix 2026-12-01 F50: the peer's framing is network input, not the truth.

function recordingSink() {
  const calls = { closed: [] as string[], aborted: [] as string[] };
  const sink = {
    open: async () => ({ ok: true, id: "sink-1" }),
    write: async () => {},
    close: async (id: string) => { calls.closed.push(id); return { path: `/tmp/${id}` }; },
    abort: async (id: string) => { calls.aborted.push(id); },
  };
  return { sink, calls };
}

test("a file that ends short of its declared size is removed and reported, never complete", async () => {
  const { sink, calls } = recordingSink();
  const asm = new ReceiveAssembler(sink);
  await asm.handleFrame(start("f1", "contract.pdf", 1000));
  await asm.handleBinary(new Uint8Array(10));

  await assert.rejects(() => asm.handleFrame(end("f1")), /"contract\.pdf" was not saved/);
  assert.deepEqual(calls.closed, []);
  assert.deepEqual(calls.aborted, ["sink-1"]);
});

test("an end frame for a different file aborts the open one instead of orphaning it", async () => {
  const { sink, calls } = recordingSink();
  const asm = new ReceiveAssembler(sink);
  await asm.handleFrame(start("f1", "a.bin", 100));
  await asm.handleBinary(new Uint8Array(50));

  await assert.rejects(() => asm.handleFrame(end("other-id")), /was not saved/);
  assert.deepEqual(calls.closed, []);
  assert.deepEqual(calls.aborted, ["sink-1"]);
  // Nothing is left open for a later frame to reach.
  await assert.rejects(() => asm.handleBinary(new Uint8Array(1)), /no file is open/i);
});

test("repeated mismatched ends never leave a destination open", async () => {
  const { sink, calls } = recordingSink();
  const asm = new ReceiveAssembler(sink);
  for (let i = 0; i < 4; i++) {
    await asm.handleFrame(start(`f${i}`, `x${i}.bin`, 10));
    await assert.rejects(() => asm.handleFrame(end("nope")));
  }
  assert.equal(calls.aborted.length, 4);
});

test("an empty file is still complete", async () => {
  const { sink, calls } = recordingSink();
  const asm = new ReceiveAssembler(sink);
  await asm.handleFrame(start("f1", "empty.txt", 0));
  assert.deepEqual(await asm.handleFrame(end("f1")), { kind: "complete", id: "f1", name: "empty.txt", path: "/tmp/sink-1" });
  assert.deepEqual(calls.aborted, []);
});

test("a refused destination is reported, and what was on its way is dropped quietly", async () => {
  const asm = new ReceiveAssembler({
    open: async () => { throw new Error("File too large"); },
    write: async () => { throw new Error("must not write"); },
    close: async () => ({ path: "/tmp/x" }),
    abort: async () => {},
  });
  await assert.rejects(() => asm.handleFrame(start("t1", "a.txt", 4)), (e: Error & { fileId?: string; raw?: boolean }) =>
    e.message === "File too large" && e.fileId === "t1" && e.raw === true);
  await asm.handleBinary(new Uint8Array(4));
  assert.deepEqual(await asm.handleFrame(end("t1")), { kind: "none" });
});

test("a failed write removes the file and is said once", async () => {
  const { sink, calls } = recordingSink();
  let writes = 0;
  const asm = new ReceiveAssembler({ ...sink, write: async () => { writes++; throw new Error("disk full"); } });
  await asm.handleFrame(start("f1", "a.bin", 100));
  await assert.rejects(() => asm.handleBinary(new Uint8Array(50)), /disk full/);
  await asm.handleBinary(new Uint8Array(50));
  assert.deepEqual(await asm.handleFrame(end("f1")), { kind: "none" });
  assert.equal(writes, 1);
  assert.deepEqual(calls.aborted, ["sink-1"]);
});

test("a sender that takes a file back leaves nothing behind", async () => {
  const { sink, calls } = recordingSink();
  const asm = new ReceiveAssembler(sink);
  await asm.handleFrame(start("f1", "a.bin", 100));
  assert.deepEqual(await asm.handleFrame({ type: "file-cancel", id: "other" }), { kind: "none" });
  await assert.rejects(() => asm.handleFrame({ type: "file-cancel", id: "f1" }), /"a\.bin" was not saved/);
  assert.deepEqual(calls.aborted, ["sink-1"]);
});

test("a place chosen after the session ended is given back", async () => {
  const { sink, calls } = recordingSink();
  let choose = (_: { ok: boolean; id: string }) => {};
  const asm = new ReceiveAssembler({ ...sink, open: () => new Promise((r) => { choose = r; }) });
  const opening = asm.handleFrame(start("f1", "a.bin", 100));
  await asm.close();
  choose({ ok: true, id: "sink-1" });
  assert.deepEqual(await opening, { kind: "none" });
  assert.deepEqual(calls.aborted, ["sink-1"]);
});
