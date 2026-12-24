/**
 * The LAN Transfer wire protocol.
 *
 * One WebRTC data channel carries one file at a time in each direction: a JSON
 * frame announces it, binary frames carry the bytes, a closing frame ends it.
 * SCTP data channels are ordered and reliable by default, so the binary
 * frames need no sequence numbers and the receiver needs no reassembly
 * buffer - it can write straight through to disk as frames arrive.
 *
 * This is the language of the website's /lan-transfer page, whose half is
 * src/lib/lan-transfer.ts: `file-meta`, bytes, `file-end`. Everything else is
 * on top of it and is only sent to a peer that said `hello` first, so a page
 * from before the answers existed still works: it never sees a frame it would
 * have to understand. The website's unit test runs the two halves against each
 * other; change a frame here and it has to change there.
 *
 * This module is deliberately free of WebRTC, React and Electron: it is the
 * part that decides what the bytes mean, so it stays testable without any of
 * them. `lan-peer.ts` owns the connection that carries it.
 */

import { tl } from "./locale-state.ts";

export const PROTOCOL_VERSION = 1;

/**
 * 16 KiB per binary frame. SCTP fragments larger messages, and while modern
 * browsers handle up to 256 KiB, 16 KiB is the size every implementation
 * agrees on and it keeps the progress bar smooth on small files.
 */
export const CHUNK_BYTES = 16 * 1024;

/**
 * IPC round-trips to the main process have a fixed per-call cost that
 * swamps a 16 KiB payload: measuring the real renderer -> main -> disk path
 * showed ~109 MB/s at the wire chunk size (CHUNK_BYTES, one invoke per
 * chunk) versus ~650 MB/s once invokes carry 256 KiB
 * (desktop-audit/evidence/09-ipc-throughput.md). This is NOT the wire size -
 * CHUNK_BYTES above stays 16 KiB on the network - it is only how many wire
 * chunks `createWriteBatcher` below holds before handing them to IPC in one
 * call.
 */
export const IPC_WRITE_BYTES = 256 * 1024;

// ── Room codes ───────────────────────────────────────────────────────

/** What the server draws room codes from: no I, L, O, 0 or 1. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const ROOM_CODE_LENGTH = 10;

/**
 * The code in the form the server knows, whatever a person typed or pasted:
 * lower case, spaces, a dash of any kind, full-width letters. Characters no
 * code can hold are dropped.
 */
export function normaliseRoomCode(raw: string): string {
  return [...raw.normalize("NFKC").toUpperCase()]
    .filter((c) => CODE_ALPHABET.includes(c))
    .slice(0, ROOM_CODE_LENGTH)
    .join("");
}

/** The code as both devices show it: two groups of five. */
export function formatRoomCode(code: string): string {
  return code.length > 5 ? `${code.slice(0, 5)}-${code.slice(5)}` : code;
}

// ── Frames ───────────────────────────────────────────────────────────

/** What a receiver says about one file, by the id it was announced with. */
export type AnswerType = "file-accept" | "file-decline" | "file-saved" | "file-failed";

export type Frame =
  /** "I answer": sent by each side when the channel opens. */
  | { type: "hello"; v: number }
  | { type: "file-meta"; name: string; size: number; mimeType: string; id?: string }
  | { type: "file-end"; id?: string }
  /** The sender cannot go on with this file. */
  | { type: "file-cancel"; id: string }
  | { type: AnswerType; id: string }
  /** How many bytes of the file are written. The sender paces itself by it. */
  | { type: "file-progress"; id: string; received: number };

const WITH_ID = new Set<string>(["file-cancel", "file-accept", "file-decline", "file-saved", "file-failed"]);

export function encodeFrame(frame: Frame): string {
  return JSON.stringify(frame);
}

const isCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/**
 * Parse a frame from the peer. Returns null for anything that is not a
 * well-formed frame - the peer is another copy of this app or the website, but
 * it is still the network, so nothing here throws and nothing is trusted
 * beyond its declared shape. A file that is too large is NOT refused here:
 * the sink does that, so the sender gets an answer instead of silence.
 */
export function decodeFrame(text: string): Frame | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const f = parsed as Record<string, unknown>;
  const id = typeof f.id === "string" && f.id.length > 0 && f.id.length <= 64 ? f.id : undefined;

  if (f.type === "hello") return { type: "hello", v: isCount(f.v) ? f.v : PROTOCOL_VERSION };
  if (f.type === "file-meta") {
    if (typeof f.name !== "string" || !isCount(f.size)) return null;
    return { type: "file-meta", name: f.name, size: f.size, mimeType: typeof f.mimeType === "string" ? f.mimeType : "", ...(id && { id }) };
  }
  if (f.type === "file-end") return { type: "file-end", ...(id && { id }) };
  if (!id || typeof f.type !== "string") return null;
  if (f.type === "file-progress") return isCount(f.received) ? { type: "file-progress", id, received: f.received } : null;
  if (WITH_ID.has(f.type)) return { type: f.type as AnswerType | "file-cancel", id };
  return null;
}

/** The byte ranges a file of `size` is sent in, in order. */
export function* chunkOffsets(size: number): Generator<{ start: number; end: number }> {
  for (let start = 0; start < size; start += CHUNK_BYTES) {
    yield { start, end: Math.min(start + CHUNK_BYTES, size) };
  }
}

/** What `createWriteBatcher` hands back to its caller. */
export interface WriteBatcher {
  /** Queue bytes; flushes to `write` once the buffered total reaches `flushAt`. */
  push(bytes: Uint8Array): Promise<void>;
  /** Flush whatever is left under the threshold. MUST be called when the
   * caller is done pushing - skipping it silently drops the tail of every
   * file whose size is not a multiple of `flushAt`. */
  close(): Promise<void>;
  /** Drop whatever is buffered without writing it - for a transfer that is
   * being thrown away (abort), where the destination may already be gone. */
  discard(): void;
}

/**
 * Buffers writes until `flushAt` bytes have accumulated, then hands them to
 * `write` as one concatenated call. This is what lets a wire protocol keep a
 * small, network-appropriate chunk size (see CHUNK_BYTES above) while the
 * hand-off to IPC - which has its own fixed per-call cost - amortises that
 * cost over a much bigger buffer.
 *
 * Kept free of WebRTC/Electron, same as the rest of this module: it only
 * knows "accumulate, then call `write` with one buffer." `lan-transport.ts`
 * wires the real `write` to `window.electronAPI.lanRecvChunk`.
 */
export function createWriteBatcher(
  flushAt: number,
  write: (bytes: Uint8Array) => Promise<void>,
): WriteBatcher {
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  /**
   * Set once a flush has failed. The batch it was carrying is gone - the
   * buffer is cleared before the await, because holding bytes whose file is
   * being abandoned buys nothing - so this batcher can no longer produce a
   * correct file and must never again behave as though it had.
   *
   * Without it, `close()` after a failed flush found an EMPTY buffer, had
   * nothing to do, and resolved: the receive path then reported the file as
   * received, with the failed batch missing from the middle of it. (The main
   * process destroys the sink on a write error too, so either layer alone
   * closes that hole; both do, because the consequence is a file the user is
   * told is complete.)
   */
  let failed: Error | null = null;

  function concat(): Uint8Array {
    if (pending.length === 1) return pending[0];
    const out = new Uint8Array(pendingBytes);
    let offset = 0;
    for (const chunk of pending) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }

  async function flushPending(): Promise<void> {
    if (failed) throw failed;
    if (pendingBytes === 0) return;
    const batch = concat();
    pending = [];
    pendingBytes = 0;
    try {
      await write(batch);
    } catch (err) {
      failed = err instanceof Error ? err : new Error(String(err));
      throw failed;
    }
  }

  return {
    async push(bytes: Uint8Array): Promise<void> {
      if (failed) throw failed;
      pending.push(bytes);
      pendingBytes += bytes.byteLength;
      if (pendingBytes >= flushAt) await flushPending();
    },
    async close(): Promise<void> {
      // Rejects rather than resolving on an empty buffer if a flush has
      // already failed - that silent resolve is what let a truncated file be
      // reported as received.
      await flushPending();
    },
    discard(): void {
      pending = [];
      pendingBytes = 0;
    },
  };
}

/**
 * Strip every directory component a peer might have put in the name. The
 * receiving side hands this to a save dialog, so "../../../etc/passwd" must
 * arrive as "passwd" - the user picks the directory, the sender never does.
 * An over-long name keeps its end, where the file type is.
 */
export function safeFileName(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? "";
  const cleaned = base.replace(/^\.+$/, "").trim();
  return [...cleaned].slice(-200).join("") || "received-file";
}

/** Where received bytes go. The renderer implements this over IPC. */
export interface ReceiveSink {
  /** Ask the user where to put `name`. `ok:false` means they declined. */
  open(name: string, size: number): Promise<{ ok: boolean; id?: string }>;
  write(sinkId: string, bytes: Uint8Array): Promise<void>;
  close(sinkId: string): Promise<{ path: string }>;
  abort(sinkId: string): Promise<void>;
}

export type ReceiveOutcome =
  /** The user chose a place: the sender may start. */
  | { kind: "accepted"; id?: string }
  | { kind: "declined"; id?: string; name: string }
  | { kind: "complete"; id?: string; name: string; path: string }
  | { kind: "none" };

/**
 * A file that will not arrive. `raw` is true when the message is an error's
 * own words (the disk's, the main process's), false for a translation.
 */
export class ReceiveFailure extends Error {
  readonly fileId: string | undefined;
  readonly raw: boolean;
  constructor(message: string, fileId: string | undefined, raw = false) {
    super(message);
    this.name = "ReceiveFailure";
    this.fileId = fileId;
    this.raw = raw;
  }
}

const notSaved = (file: { id?: string; name: string }): ReceiveFailure =>
  new ReceiveFailure(tl("lan-transfer.error.outcomenameWasNotSaved", { outcomeName: file.name }), file.id);

interface OpenFile {
  id?: string;
  name: string;
  size: number;
  received: number;
  sinkId: string | null; // null once declined or failed - bytes are dropped
}

/**
 * The receiving half: a state machine over the frames above, writing through
 * to a sink instead of holding the file in memory. Its calls must not overlap:
 * the caller waits for one before it makes the next (`lan-peer.ts` queues them).
 */
export class ReceiveAssembler {
  private current: OpenFile | null = null;
  /** Files whose bytes cannot be told apart, counted down by their ends. */
  private tangled = 0;
  private strayReported = false;
  private closed = false;
  onProgress?: (id: string | undefined, received: number, size: number, name: string) => void;
  /** A file lost to something other than the frame being handled. */
  onLost?: (failure: ReceiveFailure) => void;

  // Declared explicitly rather than as a constructor parameter property:
  // these tests run on node:test, which strips types without transforming
  // and rejects that syntax (see the note in vitest.config.ts).
  private readonly sink: ReceiveSink;

  constructor(sink: ReceiveSink) {
    this.sink = sink;
  }

  async handleFrame(frame: Frame): Promise<ReceiveOutcome> {
    if (this.closed) return { kind: "none" };
    if (frame.type === "file-meta") return this.start(frame);
    if (frame.type === "file-end") return this.finish(frame.id);
    if (frame.type === "file-cancel" && this.current?.id === frame.id) {
      const open = this.current;
      this.current = null;
      if (open && (await this.drop(open))) throw notSaved(open);
    }
    return { kind: "none" };
  }

  private async start(frame: Extract<Frame, { type: "file-meta" }>): Promise<ReceiveOutcome> {
    const file: OpenFile = { id: frame.id, name: safeFileName(frame.name), size: frame.size, received: 0, sinkId: null };
    const before = this.current;
    this.current = null;
    if (before && (await this.drop(before))) this.onLost?.(notSaved(before));
    // The website once announced every chosen file first and streamed them
    // afterwards, all at once. Nothing then says which file a byte belongs to,
    // and two of the same size pass every size check with their contents
    // swapped. So none of them is taken until all of them have ended.
    if (this.tangled > 0 || (before && !frame.id)) {
      this.tangled = Math.max(this.tangled, 1) + 1;
      throw notSaved(file);
    }

    // Set before the dialog: from here on this file's bytes are expected, and
    // are dropped until there is somewhere to put them.
    this.current = file;
    let opened: { ok: boolean; id?: string };
    try {
      opened = await this.sink.open(file.name, file.size);
    } catch (err) {
      throw this.failure(file, err);
    }
    const sinkId = opened.ok ? opened.id ?? null : null;
    if (this.closed && sinkId) {
      // The session ended while the dialog was open. The answer came all the
      // same, and with it an open file nobody is going to fill.
      await this.sink.abort(sinkId).catch(() => {});
      return { kind: "none" };
    }
    file.sinkId = sinkId;
    return sinkId ? { kind: "accepted", id: file.id } : { kind: "declined", id: file.id, name: file.name };
  }

  private async finish(id: string | undefined): Promise<ReceiveOutcome> {
    if (this.tangled > 0) {
      this.tangled--;
      return { kind: "none" };
    }
    const open = this.current;
    this.current = null;
    // Nothing open, or a file already reported as declined or failed.
    if (!open?.sinkId) return { kind: "none" };
    // The peer's frames are network input, not the truth (Strix 2026-12-01,
    // F50). An end for a different file must not orphan this one's
    // destination: forgetting it without an abort left the handle open in
    // the main process, and four of those refused every later transfer.
    // And a file is "received" only when every declared byte arrived: a
    // short one is removed and reported, never closed as complete.
    if ((id !== undefined && open.id !== id) || open.received !== open.size) {
      await this.drop(open);
      throw notSaved(open);
    }
    try {
      const { path } = await this.sink.close(open.sinkId);
      return { kind: "complete", id: open.id, name: open.name, path };
    } catch (err) {
      await this.drop(open);
      throw this.failure(open, err);
    }
  }

  async handleBinary(bytes: Uint8Array): Promise<void> {
    if (this.closed || this.tangled > 0) return;
    const open = this.current;
    if (!open) {
      // Bytes nobody announced: a peer that speaks some other language. Said
      // once, not once for each of a few thousand chunks.
      if (this.strayReported) return;
      this.strayReported = true;
      throw new ReceiveFailure(tl("lan-transfer.error.lanTransferBytesArrivedWhenNoFileIsOpen"), undefined);
    }
    // Declined or failed: what was already on its way keeps arriving for a
    // moment. Dropping it is the whole handling.
    if (!open.sinkId) return;

    if (open.received + bytes.byteLength > open.size) {
      await this.drop(open);
      throw new ReceiveFailure(tl("lan-transfer.error.lanTransferPeerSentMoreBytesThanDeclared"), open.id);
    }
    try {
      await this.sink.write(open.sinkId, bytes);
    } catch (err) {
      await this.drop(open);
      throw this.failure(open, err);
    }
    open.received += bytes.byteLength;
    this.onProgress?.(open.id, open.received, open.size, open.name);
  }

  /** Give the open file up; the rest of its bytes is dropped as it arrives. */
  async giveUp(): Promise<void> {
    const open = this.current;
    if (open && (await this.drop(open))) throw notSaved(open);
  }

  /** The session is over: drop what is open and take nothing more. */
  async close(): Promise<void> {
    this.closed = true;
    const open = this.current;
    this.current = null;
    if (open) await this.drop(open);
  }

  /** Remove what is on disk so far. False when there was nothing to remove. */
  private async drop(open: OpenFile): Promise<boolean> {
    const sinkId = open.sinkId;
    if (!sinkId) return false;
    open.sinkId = null;
    await this.sink.abort(sinkId).catch(() => {});
    return true;
  }

  private failure(open: OpenFile, err: unknown): ReceiveFailure {
    return err instanceof Error ? new ReceiveFailure(err.message, open.id, true) : notSaved(open);
  }
}
