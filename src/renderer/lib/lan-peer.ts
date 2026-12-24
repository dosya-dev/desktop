import {
  CHUNK_BYTES,
  PROTOCOL_VERSION,
  ReceiveAssembler,
  ReceiveFailure,
  chunkOffsets,
  decodeFrame,
  encodeFrame,
  type AnswerType,
  type Frame,
  type ReceiveSink,
} from "./lan-protocol";
import { tl } from "./locale-state";

/**
 * LAN Transfer: the peer connection and the signalling that sets it up.
 *
 * The server is only a letterbox. It holds a room for ten minutes so the two
 * machines can swap an SDP offer/answer and their ICE candidates; the file
 * itself never touches it - the bytes go straight between the two peers over
 * a WebRTC data channel.
 *
 * NO ICE SERVERS ARE CONFIGURED, deliberately. With none, Chromium offers
 * only host candidates, which on this network are mDNS names (`<uuid>.local`)
 * that resolve on the local segment and nowhere else. That is exactly the
 * promise the feature makes - "directly between devices on the same network"
 * - and it means no STUN/TURN infrastructure, no relay bills, and no path for
 * the bytes to leave the LAN. Two machines on different networks simply fail
 * to connect, which is the honest outcome rather than a silent relay.
 *
 * WebRTC is injected (`createPeerConnection`) so the handshake, the framing
 * and the routing can be tested without a browser.
 */

/** The room API in apps/api/src/pages/api/lan-transfer/. */
export interface SignalTransport {
  create(): Promise<{ roomCode: string; secret: string }>;
  join(roomCode: string): Promise<{ secret: string }>;
  post(roomCode: string, secret: string, type: SignalType, data: unknown): Promise<void>;
  poll(
    roomCode: string,
    secret: string,
    role: Role,
    iceCount: number,
  ): Promise<{ offer?: unknown; answer?: unknown; iceCandidates?: unknown[]; iceCount: number }>;
  cleanup(roomCode: string, secret: string): Promise<void>;
}

export type Role = "host" | "guest";
export type SignalType = "offer" | "answer" | "host-ice" | "guest-ice";
export type LanState = "waiting" | "connecting" | "connected" | "closed" | "failed";

/**
 * What a finished send means. "saved": the other side said the file is
 * complete and saved. "unconfirmed": every byte left this device, but the
 * other side is a page that cannot answer, so nobody knows more than that.
 */
export type SendOutcome = "saved" | "unconfirmed";

/** "refused": the other side could not take it; "declined": a person said no. */
export type SendProblem = "declined" | "refused" | "closed" | "unreadable";

export class LanSendError extends Error {
  readonly kind: SendProblem;
  constructor(kind: SendProblem, message: string) {
    super(message);
    this.name = "LanSendError";
    this.kind = kind;
  }
}

export interface LanSessionOptions {
  transport: SignalTransport;
  sink: ReceiveSink;
  createPeerConnection?: () => RTCPeerConnection;
  pollIntervalMs?: number;
  /** How long a connected peer has to say hello before it counts as one that cannot answer. */
  helloWaitMs?: number;
}

/** Stop pushing once this much is queued; resume when it drains. */
const HIGH_WATER_BYTES = 8 * 1024 * 1024;
const LOW_WATER_BYTES = 1 * 1024 * 1024;
/**
 * A data channel has no brake at the receiving end: what the page has not
 * written yet piles up in its memory, however slow its disk is. So no more
 * than this much is ever on the way without the other side having said that
 * the part before it is written.
 */
const WINDOW_BYTES = 8 * 1024 * 1024;
/** How often a receiver says how far it is. */
const ACK_BYTES = 256 * 1024;
/** Files are read in blocks, not in chunks: one disk read per 16 KiB is slow. */
const READ_BYTES = 1024 * 1024;
/**
 * A page that knows nothing of the window sends as fast as the network goes,
 * also while the save dialog waits for its answer. Past this much waiting the
 * file is given up rather than let it take all the memory there is.
 */
const MAX_WAITING_BYTES = 256 * 1024 * 1024;
/** From the room being gone to giving up on a connection that is being made. */
const CONNECT_GRACE_MS = 30_000;
const CHANNEL_LABEL = "dosya-lan";

const defaultPeerFactory = (): RTCPeerConnection =>
  new RTCPeerConnection({ iceServers: [] });

/** A file on its way out, as far as the other side has spoken about it. */
interface Outgoing {
  id: string;
  accepted: boolean;
  acked: number;
  /** Its last byte and its end are sent: only now can it have been saved. */
  complete: boolean;
  answer: Exclude<AnswerType, "file-accept"> | null;
}

export class LanSession {
  readonly roomCode: string;
  readonly role: Role;

  onState?: (state: LanState) => void;
  onFileReceived?: (file: { name: string; path: string }) => void;
  onReceiveProgress?: (name: string, received: number, size: number) => void;
  /** `raw` is true for an error's own words (engine or server), false for a translation. */
  onError?: (message: string, raw: boolean) => void;

  private readonly transport: SignalTransport;
  private readonly secret: string;
  private readonly peer: RTCPeerConnection;
  private readonly assembler: ReceiveAssembler;
  private readonly pollIntervalMs: number;
  private readonly helloWaitMs: number;
  private channel: RTCDataChannel | null = null;
  private polling = true;
  private remoteDescriptionSet = false;
  private pendingIce: unknown[] = [];
  private iceCount = 0;
  private signals: Promise<void> = Promise.resolve();
  private cleaned: Promise<void> | null = null;
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  private helloTimer: ReturnType<typeof setTimeout> | null = null;

  /** The channel is up. Never goes back; `over` says when it is gone. */
  private open = false;
  /** Nothing moves any more, whoever ended it. */
  private over = false;
  /** Ended from this side: nothing is reported any more. */
  private left = false;
  private peerAnswers = false;
  private helloOverdue = false;

  private waiters = new Set<() => void>();
  private outbox: Promise<unknown> = Promise.resolve();
  private outgoing: Outgoing | null = null;
  private inbox: Promise<void> = Promise.resolve();
  /** Bytes that arrived and are not written yet, one entry per message. */
  private waiting = new Set<{ bytes: Uint8Array | null }>();
  private waitingBytes = 0;
  private flooded = false;
  private ackedAt = 0;

  private constructor(opts: LanSessionOptions, role: Role, roomCode: string, secret: string) {
    this.transport = opts.transport;
    this.role = role;
    this.roomCode = roomCode;
    this.secret = secret;
    this.pollIntervalMs = opts.pollIntervalMs ?? 1000;
    this.helloWaitMs = opts.helloWaitMs ?? 2000;
    this.peer = (opts.createPeerConnection ?? defaultPeerFactory)();
    this.assembler = new ReceiveAssembler(opts.sink);
    this.assembler.onProgress = (id, received, size, name) => {
      this.onReceiveProgress?.(name, received, size);
      if (id && received - this.ackedAt >= ACK_BYTES) {
        this.ackedAt = received;
        this.answer({ type: "file-progress", id, received });
      }
    };
    this.assembler.onLost = (failure) => this.reportFailure(failure);

    this.peer.onicecandidate = (e: { candidate: unknown }) => {
      if (!e.candidate) return; // null marks the end of gathering
      // One after the other: the room keeps its candidates in one list, and
      // two that arrive together can overwrite each other there.
      this.signals = this.signals.then(async () => {
        if (this.open || this.over) return;
        await this.transport
          .post(this.roomCode, this.secret, role === "host" ? "host-ice" : "guest-ice", e.candidate)
          .catch(() => { /* a lost candidate is survivable; others still arrive */ });
      });
    };
    this.peer.onconnectionstatechange = () => {
      // "disconnected" is not the end: a phone that changes its access point
      // comes back a moment later. "failed" is what it turns into when not.
      const state = this.peer.connectionState;
      if (state === "failed") this.end("failed", tl("lan-transfer.error.theTransferConnectionFailed"));
      else if (state === "closed") this.end("closed");
    };
  }

  /** Whether the connection is gone for good. */
  get ended(): boolean {
    return this.over;
  }

  static async host(opts: LanSessionOptions): Promise<LanSession> {
    const { roomCode, secret } = await opts.transport.create();
    const session = new LanSession(opts, "host", roomCode, secret);
    try {
      // The host owns the channel: it is created before the offer so the
      // channel is part of the SDP the guest answers.
      session.attachChannel(session.peer.createDataChannel(CHANNEL_LABEL));
      const offer = await session.peer.createOffer();
      await session.peer.setLocalDescription(offer);
      await opts.transport.post(roomCode, secret, "offer", offer);
    } catch (err) {
      await session.close();
      throw err;
    }
    session.onState?.("waiting");
    void session.pollLoop();
    return session;
  }

  static async join(opts: LanSessionOptions, roomCode: string): Promise<LanSession> {
    const { secret } = await opts.transport.join(roomCode);
    const session = new LanSession(opts, "guest", roomCode, secret);
    // The guest does not create a channel - it takes the host's.
    session.peer.ondatachannel = (e: { channel: RTCDataChannel }) => session.attachChannel(e.channel);
    session.onState?.("connecting");
    void session.pollLoop();
    return session;
  }

  // ── Signalling ────────────────────────────────────────────────────

  private async pollLoop(): Promise<void> {
    let failures = 0;
    while (this.polling) {
      try {
        const res = await this.transport.poll(this.roomCode, this.secret, this.role, this.iceCount);
        failures = 0;
        if (!this.polling) break;

        if (this.role === "host" && res.answer && !this.remoteDescriptionSet) {
          await this.peer.setRemoteDescription(res.answer as RTCSessionDescriptionInit);
          this.remoteDescriptionSet = true;
          await this.flushPendingIce();
          if (!this.open && !this.over) this.onState?.("connecting");
        }

        if (this.role === "guest" && res.offer && !this.remoteDescriptionSet) {
          await this.peer.setRemoteDescription(res.offer as RTCSessionDescriptionInit);
          this.remoteDescriptionSet = true;
          const answer = await this.peer.createAnswer();
          await this.peer.setLocalDescription(answer);
          await this.transport.post(this.roomCode, this.secret, "answer", answer);
          await this.flushPendingIce();
        }

        if (res.iceCandidates?.length) {
          this.iceCount = res.iceCount;
          for (const candidate of res.iceCandidates) {
            // A candidate that arrives before the remote description cannot
            // be added yet; hold it rather than dropping it.
            if (!this.remoteDescriptionSet) this.pendingIce.push(candidate);
            else await this.peer.addIceCandidate(candidate as RTCIceCandidateInit).catch(() => {});
          }
        } else if (typeof res.iceCount === "number") {
          this.iceCount = res.iceCount;
        }
      } catch (err) {
        if (!this.polling) break;
        const status = (err as { status?: unknown } | null)?.status;
        const message = err instanceof Error ? err.message : tl("lan-transfer.error.signallingFailed");
        if (status === 404 || status === 403) {
          this.polling = false;
          // The room lives ten minutes, and the side that connects first
          // deletes it. With the other side's description in hand the
          // connection can still come up; without it, nobody can join any more.
          if (!this.remoteDescriptionSet) this.end("failed", message, err instanceof Error);
          else this.graceTimer = setTimeout(() => this.end("failed", tl("lan-transfer.error.theTransferConnectionFailed")), CONNECT_GRACE_MS);
          break;
        }
        // Anything else may pass. Said once, not once a second.
        if (++failures === 3) this.onError?.(message, err instanceof Error);
      }
      if (!this.polling) break;
      await new Promise((r) => setTimeout(r, this.pollIntervalMs));
    }
  }

  private async flushPendingIce(): Promise<void> {
    const queued = this.pendingIce;
    this.pendingIce = [];
    for (const c of queued) {
      await this.peer.addIceCandidate(c as RTCIceCandidateInit).catch(() => {});
    }
  }

  /**
   * Drop the room so its SDP/ICE (which name this machine on the LAN) does
   * not sit in the table for the rest of its ten minutes. Once per session.
   */
  private cleanUpRoom(): Promise<void> {
    this.cleaned ??= this.transport.cleanup(this.roomCode, this.secret).catch(() => {});
    return this.cleaned;
  }

  // ── Channel ───────────────────────────────────────────────────────

  private attachChannel(channel: RTCDataChannel): void {
    this.channel = channel;
    channel.binaryType = "arraybuffer";
    channel.bufferedAmountLowThreshold = LOW_WATER_BYTES;
    channel.addEventListener("bufferedamountlow", () => this.wake());
    channel.onopen = () => this.channelOpened();
    channel.onclose = () => this.end("closed");
    channel.onmessage = (e: MessageEvent) => this.take(e.data);
  }

  private channelOpened(): void {
    if (this.open || this.over) return;
    this.open = true;
    this.polling = false;
    if (this.graceTimer) clearTimeout(this.graceTimer);
    this.send({ type: "hello", v: PROTOCOL_VERSION });
    this.helloTimer = setTimeout(() => { this.helloOverdue = true; this.wake(); }, this.helloWaitMs);
    this.onState?.("connected");
    this.wake();
    void this.cleanUpRoom();
  }

  /** One frame out. False when the channel is no longer there to take it. */
  private send(data: Frame | ArrayBuffer): boolean {
    if (this.channel?.readyState !== "open") return false;
    try {
      if (data instanceof ArrayBuffer) this.channel.send(data);
      else this.channel.send(encodeFrame(data));
      return true;
    } catch {
      return false; // closing under us; onclose follows
    }
  }

  /** Something for the sender of a file: only said to a peer that listens. */
  private answer(frame: Frame): void {
    if (this.peerAnswers) this.send(frame);
  }

  /**
   * A message from the peer. Its answers about our files count at once; the
   * frames of its own files wait in line, because one of them can take as long
   * as a person needs for a save dialog and the bytes behind it must not
   * overtake it.
   */
  private take(data: unknown): void {
    if (typeof data === "string") {
      const frame = decodeFrame(data);
      if (!frame) return;
      this.flooded = false;
      if (frame.type === "hello") {
        this.peerAnswers = true;
        this.wake();
      } else if (frame.type === "file-meta" || frame.type === "file-end" || frame.type === "file-cancel") {
        this.queue(async () => {
          const outcome = await this.assembler.handleFrame(frame);
          if (this.left) return;
          if (outcome.kind === "accepted") {
            this.ackedAt = 0;
            if (outcome.id) this.answer({ type: "file-accept", id: outcome.id });
          } else if (outcome.kind === "declined") {
            if (outcome.id) this.answer({ type: "file-decline", id: outcome.id });
            this.onError?.(tl("lan-transfer.error.outcomenameWasNotSaved", { outcomeName: outcome.name }), false);
          } else if (outcome.kind === "complete") {
            if (outcome.id) this.answer({ type: "file-saved", id: outcome.id });
            this.onFileReceived?.({ name: outcome.name, path: outcome.path });
          }
        });
      } else {
        this.hear(frame);
      }
      return;
    }

    const bytes =
      data instanceof ArrayBuffer ? new Uint8Array(data)
      : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : null;
    if (!bytes || this.flooded) return;
    if (this.waitingBytes + bytes.byteLength > MAX_WAITING_BYTES) {
      this.flooded = true; // until the next frame: the rest of this file is dropped
      // Let go of it now, not when somebody answers the dialog. A file that
      // misses bytes because of this ends short and is reported.
      for (const held of this.waiting) held.bytes = null;
      this.waiting.clear();
      this.waitingBytes = 0;
      this.queue(() => this.assembler.giveUp());
      return;
    }
    // The job knows the bytes only through `held`, or it would keep them alive
    // after they were let go.
    const held: { bytes: Uint8Array | null } = { bytes };
    const size = bytes.byteLength;
    this.waiting.add(held);
    this.waitingBytes += size;
    this.queue(async () => {
      if (!held.bytes) return;
      try {
        await this.assembler.handleBinary(held.bytes);
      } finally {
        if (this.waiting.delete(held)) this.waitingBytes -= size;
        held.bytes = null;
      }
    });
  }

  private queue(job: () => Promise<void>): void {
    this.inbox = this.inbox.then(async () => {
      try {
        await job();
      } catch (err) {
        this.reportFailure(err);
      }
    });
  }

  private reportFailure(err: unknown): void {
    if (this.left) return;
    if (err instanceof ReceiveFailure) {
      if (err.fileId) this.answer({ type: "file-failed", id: err.fileId });
      this.onError?.(err.message, err.raw);
    } else {
      this.onError?.(err instanceof Error ? err.message : tl("lan-transfer.error.transferFailed"), err instanceof Error);
    }
  }

  /** The other side about a file of ours. */
  private hear(frame: Extract<Frame, { type: AnswerType | "file-progress" }>): void {
    const out = this.outgoing;
    if (!out || out.id !== frame.id) return; // about a file that is over
    if (frame.type === "file-accept") out.accepted = true;
    else if (frame.type === "file-progress") out.acked = Math.max(out.acked, frame.received);
    else if (frame.type !== "file-saved" || out.complete) out.answer ??= frame.type;
    this.wake();
  }

  // ── Waiting ───────────────────────────────────────────────────────

  private wake(): void {
    for (const check of [...this.waiters]) check();
  }

  /** Until `ready`, or a rejection when the connection ends first. */
  private until(ready: () => boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const check = () => {
        if (ready()) resolve();
        else if (this.over) reject(this.closedError());
        else return;
        this.waiters.delete(check);
      };
      this.waiters.add(check);
      check();
    });
  }

  private closedError(): LanSendError {
    return new LanSendError(
      "closed",
      this.outgoing ? tl("lan-transfer.error.theConnectionClosedMidTransfer") : tl("lan-transfer.error.theOtherDeviceIsNotConnected"),
    );
  }

  // ── Sending ───────────────────────────────────────────────────────

  /**
   * Send one file. Files handed over while another is on its way wait for
   * their turn: the channel carries one file's bytes at a time. Rejects with a
   * LanSendError that says whose side the trouble is on. `onProgress` gets the
   * bytes the other side has written, or that left this device when it cannot say.
   */
  sendFile(file: File, onProgress?: (sent: number, total: number) => void): Promise<SendOutcome> {
    const turn = this.outbox.then(() => this.sendNow(file, onProgress));
    this.outbox = turn.catch(() => {});
    return turn;
  }

  private async sendNow(file: File, onProgress?: (sent: number, total: number) => void): Promise<SendOutcome> {
    await this.until(() => this.open);
    await this.until(() => this.peerAnswers || this.helloOverdue);
    if (this.over) throw this.closedError();
    const refused = (kind: SendProblem) =>
      new LanSendError(kind, tl("lan-transfer.error.couldNotSendFileName", { fileName: file.name }));
    // Our own label on a channel the other side opened, and no hello: that is
    // this app from before it spoke the website's language. It would throw
    // every byte away and say so once per chunk.
    if (!this.peerAnswers && this.role === "guest" && this.channel?.label === CHANNEL_LABEL) throw refused("refused");

    // Read before anything is announced: a folder that was dropped here has a
    // name and a size too, and only fails when it is read.
    const readBlock = async (start: number): Promise<ArrayBuffer> => {
      const end = Math.min(start + READ_BYTES, file.size);
      const block = await (file.size === 0 ? file.arrayBuffer() : file.slice(start, end).arrayBuffer()).catch(() => null);
      if (!block || block.byteLength !== end - start) throw refused("unreadable");
      return block;
    };
    let block = await readBlock(0);

    const out: Outgoing = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      accepted: false, acked: 0, complete: false, answer: null,
    };
    this.outgoing = out;
    try {
      const push = (data: Frame | ArrayBuffer) => {
        if (this.over || !this.send(data)) throw this.closedError();
      };
      const stopIfAnswered = () => {
        if (out.answer === "file-decline") throw refused("declined");
        if (out.answer === "file-failed") throw refused("refused");
      };
      push({ type: "file-meta", name: file.name, size: file.size, mimeType: file.type, id: out.id });
      await this.until(() => out.accepted || out.answer !== null || !this.peerAnswers);
      stopIfAnswered();

      const channel = this.channel!;
      let sent = 0;
      let shown = -1;
      const progress = () => {
        const there = this.peerAnswers ? Math.min(out.acked, sent) : Math.max(0, sent - channel.bufferedAmount);
        if (there <= shown) return;
        shown = there;
        onProgress?.(there, file.size);
      };
      const room = () =>
        channel.bufferedAmount <= HIGH_WATER_BYTES && (!this.peerAnswers || sent - out.acked < WINDOW_BYTES);

      for (let start = 0; start < file.size; start += block.byteLength) {
        if (start > 0) block = await readBlock(start);
        for (const { start: from, end: to } of chunkOffsets(block.byteLength)) {
          if (!room()) await this.until(() => { progress(); return out.answer !== null || room(); });
          stopIfAnswered();
          push(block.slice(from, to));
          sent += to - from;
        }
        progress();
      }
      out.complete = true;
      push({ type: "file-end", id: out.id });

      if (!this.peerAnswers) {
        // The nearest thing to an answer: nothing of it is left on this side.
        channel.bufferedAmountLowThreshold = 0;
        try {
          await this.until(() => { progress(); return this.peerAnswers || (!this.over && channel.bufferedAmount === 0); });
        } finally {
          channel.bufferedAmountLowThreshold = LOW_WATER_BYTES;
        }
      }
      const answers = this.peerAnswers;
      if (answers) {
        await this.until(() => { progress(); return out.answer !== null; });
        stopIfAnswered();
      }
      if (shown < file.size) onProgress?.(file.size, file.size);
      return answers ? "saved" : "unconfirmed";
    } catch (err) {
      // Nothing is said to a page that cannot answer: the only frame it knows
      // is the one that would make it hand out a cut file as a finished one.
      if (err instanceof LanSendError && err.kind === "unreadable") this.answer({ type: "file-cancel", id: out.id });
      throw err;
    } finally {
      this.outgoing = null;
    }
  }

  // ── Teardown ──────────────────────────────────────────────────────

  /** The connection is gone, or was never made. Told once. */
  private end(state: "closed" | "failed", reason?: string, raw = false): void {
    if (this.over) return;
    this.over = true;
    this.polling = false;
    if (this.graceTimer) clearTimeout(this.graceTimer);
    if (this.helloTimer) clearTimeout(this.helloTimer);
    this.wake();
    // Behind everything that did arrive: a file whose last byte is already
    // here is still saved.
    this.queue(() => this.assembler.giveUp());
    if (reason) this.onError?.(reason, raw);
    this.onState?.(state);
    try { this.peer.close(); } catch { /* already gone */ }
    void this.cleanUpRoom();
  }

  async close(): Promise<void> {
    if (this.left) return;
    this.left = true;
    try { this.channel?.close(); } catch { /* already gone */ }
    this.end("closed");
    await this.assembler.close();
    await this.cleanUpRoom();
  }
}

export { CHUNK_BYTES };
