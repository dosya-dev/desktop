import { test, expect } from "vitest";
import { LanSession, type SignalTransport } from "./lan-peer";
import { CHUNK_BYTES } from "./lan-protocol";
import { setTranslator } from "./locale-state";
import { makeT } from "../../i18n/translator";
import en from "../../i18n/messages/en.json";

// The errors are catalog messages: English, as the app shows them.
setTranslator(makeT("en", en, en));

// @vitest-environment node
//
// The connection half. WebRTC itself is injected, so these run without a
// browser: what is under test is the handshake ORDER (who writes which
// signal, and when), the framing of a send, and the routing of what arrives.

// ── Fakes ───────────────────────────────────────────────────────────

class FakeChannel {
  readyState = "open";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  binaryType = "arraybuffer";
  sent: (string | ArrayBuffer)[] = [];
  onmessage: ((e: { data: string | ArrayBuffer }) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private lowListeners: (() => void)[] = [];

  send(data: string | ArrayBuffer) {
    this.sent.push(data);
    if (typeof data !== "string") this.bufferedAmount += data.byteLength;
  }
  close() { this.readyState = "closed"; this.onclose?.(); }
  addEventListener(type: string, fn: () => void) { if (type === "bufferedamountlow") this.lowListeners.push(fn); }
  removeEventListener(type: string, fn: () => void) {
    if (type === "bufferedamountlow") this.lowListeners = this.lowListeners.filter((f) => f !== fn);
  }
  /** Pretend the network drained the buffer. */
  drain() { this.bufferedAmount = 0; for (const fn of [...this.lowListeners]) fn(); }
}

class FakePeer {
  connectionState = "new";
  localDescription: unknown = null;
  remoteDescription: unknown = null;
  addedIce: unknown[] = [];
  channels: FakeChannel[] = [];
  onicecandidate: ((e: { candidate: unknown }) => void) | null = null;
  ondatachannel: ((e: { channel: FakeChannel }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;

  createDataChannel(_label: string) { const c = new FakeChannel(); this.channels.push(c); return c; }
  async createOffer() { return { type: "offer", sdp: "OFFER-SDP" }; }
  async createAnswer() { return { type: "answer", sdp: "ANSWER-SDP" }; }
  async setLocalDescription(d: unknown) { this.localDescription = d; }
  async setRemoteDescription(d: unknown) { this.remoteDescription = d; }
  async addIceCandidate(c: unknown) { this.addedIce.push(c); }
  close() { this.connectionState = "closed"; }
}

function fakeTransport(overrides: Partial<SignalTransport> = {}) {
  const posted: { type: string; data: unknown }[] = [];
  const base: SignalTransport = {
    create: async () => ({ roomCode: "K7MPX4QR2B", secret: "host-secret" }),
    join: async () => ({ secret: "guest-secret" }),
    post: async (_room, _secret, type, data) => { posted.push({ type, data }); },
    poll: async () => ({ iceCount: 0 }),
    cleanup: async () => {},
    ...overrides,
  };
  return { transport: base, posted };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

// ── Handshake ───────────────────────────────────────────────────────

test("hosting creates a room and publishes an offer under the host role", async () => {
  const peer = new FakePeer();
  const { transport, posted } = fakeTransport();
  const session = await LanSession.host({
    transport,
    createPeerConnection: () => peer as unknown as RTCPeerConnection,
    sink: stubSink(),
  });

  expect(session.roomCode).toBe("K7MPX4QR2B");
  // The offer must be published before anyone can answer it.
  expect(posted.map((p) => p.type)).toEqual(["offer"]);
  expect(peer.localDescription).toEqual({ type: "offer", sdp: "OFFER-SDP" });
  // The host opens the channel; the guest receives it via ondatachannel.
  expect(peer.channels.length).toBe(1);
  await session.close();
});

test("the host applies the guest's answer and trickled candidates", async () => {
  const peer = new FakePeer();
  let polls = 0;
  const { transport } = fakeTransport({
    poll: async () => {
      polls++;
      if (polls === 1) return { answer: { type: "answer", sdp: "ANSWER-SDP" }, iceCount: 0 };
      if (polls === 2) return { iceCandidates: [{ candidate: "cand-1" }], iceCount: 1 };
      return { iceCount: 1 };
    },
  });
  const session = await LanSession.host({
    transport,
    createPeerConnection: () => peer as unknown as RTCPeerConnection,
    sink: stubSink(),
    pollIntervalMs: 1,
  });

  await waitFor(() => peer.addedIce.length === 1);

  expect(peer.remoteDescription).toEqual({ type: "answer", sdp: "ANSWER-SDP" });
  expect(peer.addedIce).toEqual([{ candidate: "cand-1" }]);
  await session.close();
});

test("joining answers the offer it polled, under the guest role", async () => {
  const peer = new FakePeer();
  const { transport, posted } = fakeTransport({
    poll: async () => ({ offer: { type: "offer", sdp: "OFFER-SDP" }, iceCount: 0 }),
  });
  const session = await LanSession.join({
    transport,
    createPeerConnection: () => peer as unknown as RTCPeerConnection,
    sink: stubSink(),
    pollIntervalMs: 1,
  }, "K7MPX4QR2B");

  await waitFor(() => posted.some((p) => p.type === "answer"));

  expect(peer.remoteDescription).toEqual({ type: "offer", sdp: "OFFER-SDP" });
  expect(peer.localDescription).toEqual({ type: "answer", sdp: "ANSWER-SDP" });
  // A guest must never publish an offer - the API rejects it by role, and
  // publishing one would overwrite the host's.
  expect(posted.some((p) => p.type === "offer")).toBe(false);
  await session.close();
});

test("local ICE candidates are published under the sending peer's own role", async () => {
  const peer = new FakePeer();
  const { transport, posted } = fakeTransport();
  const session = await LanSession.host({
    transport,
    createPeerConnection: () => peer as unknown as RTCPeerConnection,
    sink: stubSink(),
  });

  peer.onicecandidate?.({ candidate: { candidate: "host-cand" } });
  await flush();

  expect(posted.filter((p) => p.type === "host-ice").map((p) => p.data)).toEqual([{ candidate: "host-cand" }]);
  await session.close();
});

// ── Two sessions, one channel ───────────────────────────────────────
//
// A channel that behaves like the real one: every message arrives later, in
// order, and closing one end closes the other after what was already sent.

class Wire extends EventTarget {
  other!: Wire;
  label: string;
  readyState = "connecting";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  binaryType = "arraybuffer";
  sent: (string | ArrayBuffer)[] = [];
  /** Messages the other end has not been handed yet. */
  peak = 0;
  /** Stops handing messages over, as a stalled network does. */
  stalled = false;
  private queue: (string | ArrayBuffer | null)[] = [];
  private moving = false;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(label: string) { super(); this.label = label; }

  send(data: string | ArrayBuffer) {
    if (this.readyState !== "open") throw new Error("InvalidStateError");
    this.sent.push(typeof data === "string" ? data : data.slice(0));
    this.queue.push(data);
    this.bufferedAmount += sizeOf(data);
    this.peak = Math.max(this.peak, this.bufferedAmount);
    this.move();
  }
  close() {
    if (this.readyState !== "open") return;
    this.readyState = "closing";
    this.queue.push(null);
    this.move();
  }
  release() { this.stalled = false; this.move(); }
  move() {
    if (this.moving || this.stalled) return;
    this.moving = true;
    setImmediate(() => {
      this.moving = false;
      // A few messages per turn, so the two ends really interleave.
      for (let i = 0; i < 8 && this.queue.length && !this.stalled; i++) {
        const data = this.queue.shift()!;
        if (data === null) {
          for (const end of [this, this.other]) {
            if (end.readyState === "closed") continue;
            end.readyState = "closed";
            end.onclose?.();
          }
          return;
        }
        const before = this.bufferedAmount;
        this.bufferedAmount -= sizeOf(data);
        if (before > this.bufferedAmountLowThreshold && this.bufferedAmount <= this.bufferedAmountLowThreshold) {
          this.dispatchEvent(new Event("bufferedamountlow"));
        }
        this.other.onmessage?.({ data });
      }
      if (this.queue.length) this.move();
    });
  }
}

const sizeOf = (d: string | ArrayBuffer) => (typeof d === "string" ? d.length : d.byteLength);

function wirePair(label = "dosya-lan"): [Wire, Wire] {
  const a = new Wire(label);
  const b = new Wire(label);
  a.other = b;
  b.other = a;
  return [a, b];
}

function openWires(...wires: Wire[]) {
  for (const w of wires) w.readyState = "open";
  for (const w of wires) w.onopen?.();
}

/** A destination that keeps what it was given, and can be told how to behave. */
function shelf(opts: { dialogMs?: number; decline?: (name: string) => boolean; failAt?: (name: string, written: number) => string | null; writeMs?: number } = {}) {
  const saved = new Map<string, Uint8Array>();
  const open = new Map<string, { name: string; size: number; parts: Uint8Array[]; written: number }>();
  const asked: string[] = [];
  let next = 0;
  return {
    saved,
    open,
    asked,
    sink: {
      open: async (name: string, size: number) => {
        asked.push(name);
        if (opts.dialogMs) await sleep(opts.dialogMs);
        if (opts.decline?.(name)) return { ok: false };
        const id = `sink-${++next}`;
        open.set(id, { name, size, parts: [], written: 0 });
        return { ok: true, id };
      },
      write: async (id: string, bytes: Uint8Array) => {
        if (opts.writeMs) await sleep(opts.writeMs);
        const f = open.get(id);
        if (!f) throw new Error("No such transfer");
        const broken = opts.failAt?.(f.name, f.written);
        if (broken) throw new Error(broken);
        f.parts.push(bytes.slice());
        f.written += bytes.byteLength;
      },
      close: async (id: string) => {
        const f = open.get(id);
        if (!f) throw new Error("No such transfer");
        open.delete(id);
        const whole = new Uint8Array(f.written);
        let at = 0;
        for (const p of f.parts) { whole.set(p, at); at += p.byteLength; }
        saved.set(f.name, whole);
        return { path: `/downloads/${f.name}` };
      },
      abort: async (id: string) => { open.delete(id); },
    },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Side {
  session: LanSession;
  received: string[];
  errors: string[];
  states: string[];
}

function watch(session: LanSession): Side {
  const side: Side = { session, received: [], errors: [], states: [] };
  session.onFileReceived = (f) => side.received.push(f.name);
  session.onError = (m) => side.errors.push(m);
  session.onState = (s) => side.states.push(s);
  return side;
}

/** Two copies of this app in one room, connected. */
async function twoApps(sinks: { host?: ReturnType<typeof shelf>["sink"]; guest?: ReturnType<typeof shelf>["sink"] }) {
  const [a, b] = wirePair();
  const hostPeer = Object.assign(new FakePeer(), { createDataChannel: () => a });
  const guestPeer = new FakePeer();
  const { transport } = fakeTransport();
  const host = watch(await LanSession.host({
    transport, sink: sinks.host ?? stubSink(), createPeerConnection: () => hostPeer as unknown as RTCPeerConnection,
  }));
  const guest = watch(await LanSession.join({
    transport, sink: sinks.guest ?? stubSink(), createPeerConnection: () => guestPeer as unknown as RTCPeerConnection,
  }, "K7MPX4QR2B"));
  guestPeer.ondatachannel?.({ channel: b as unknown as FakeChannel });
  openWires(a, b);
  return { host, guest, a, b, end: async () => { await host.session.close(); await guest.session.close(); } };
}

/** What a send came to: what it resolved with, or the words it failed with. */
const outcome = (p: Promise<unknown>) => p.then((v) => v, (e: Error & { kind?: string }) => `failed: ${e.kind ?? e.message}`);

test("a file waits for a slow answer in the save dialog and arrives whole", async () => {
  const there = shelf({ dialogMs: 60 });
  const { host, guest, a, end } = await twoApps({ guest: there.sink });
  const file = fileOf("holiday.jpg", 300 * 1024);

  const sending = outcome(host.session.sendFile(file));
  await sleep(30);
  // Nothing is streamed at somebody who has not said yes.
  expect(a.sent.filter((d) => typeof d !== "string").length).toBe(0);

  expect(await sending).toBe("saved");
  expect(guest.received).toEqual(["holiday.jpg"]);
  expect(guest.errors).toEqual([]);
  expect(same(there.saved.get("holiday.jpg"), await bytesOf(file))).toBe(true);
  await end();
});

test("three megabytes at once arrive in order and whole", async () => {
  const there = shelf({ writeMs: 0 });
  const { host, guest, end } = await twoApps({ guest: there.sink });
  const file = fileOf("clip.mov", 3 * 1024 * 1024 + 7);
  expect(await outcome(host.session.sendFile(file))).toBe("saved");
  expect(guest.errors).toEqual([]);
  expect(same(there.saved.get("clip.mov"), await bytesOf(file))).toBe(true);
  await end();
});

test("a no in the save dialog is a no on the sending side, and the next file still goes", async () => {
  const there = shelf({ decline: (n) => n === "a.bin" });
  const { host, guest, a, end } = await twoApps({ guest: there.sink });
  const first = outcome(host.session.sendFile(fileOf("a.bin", 200_000)));
  const second = outcome(host.session.sendFile(fileOf("b.bin", 200_000)));
  expect(await first).toBe("failed: declined");
  expect(await second).toBe("saved");
  expect(guest.received).toEqual(["b.bin"]);
  // Said once, and not one byte of the refused file travelled.
  expect(guest.errors).toEqual(['"a.bin" was not saved']);
  expect(a.sent.reduce((n, d) => n + (typeof d === "string" ? 0 : d.byteLength), 0)).toBe(200_000);
  await end();
});

test("files handed over together go one after the other, in both directions at once", async () => {
  const there = shelf();
  const here = shelf();
  const { host, guest, end } = await twoApps({ guest: there.sink, host: here.sink });
  const results = await Promise.all([
    ...["1.bin", "2.bin", "3.bin"].map((n) => outcome(host.session.sendFile(fileOf(n, 90_000)))),
    ...["x.bin", "y.bin"].map((n) => outcome(guest.session.sendFile(fileOf(n, 70_000)))),
  ]);
  expect(results).toEqual(["saved", "saved", "saved", "saved", "saved"]);
  expect([...there.saved.keys()]).toEqual(["1.bin", "2.bin", "3.bin"]);
  expect([...here.saved.keys()]).toEqual(["x.bin", "y.bin"]);
  expect([...there.saved.values()].map((b) => b.byteLength)).toEqual([90_000, 90_000, 90_000]);
  expect([...host.errors, ...guest.errors]).toEqual([]);
  await end();
});

test("an empty file arrives as an empty file", async () => {
  const there = shelf();
  const { host, guest, end } = await twoApps({ guest: there.sink });
  expect(await outcome(host.session.sendFile(fileOf("empty.txt", 0)))).toBe("saved");
  expect(guest.received).toEqual(["empty.txt"]);
  expect(there.saved.get("empty.txt")?.byteLength).toBe(0);
  await end();
});

test("a full disk on the other side stops the send and is an error on both sides", async () => {
  const there = shelf({ failAt: (n, written) => (n === "big.bin" && written > 100_000 ? "ENOSPC: no space left on device" : null) });
  const { host, guest, end } = await twoApps({ guest: there.sink });
  const first = outcome(host.session.sendFile(fileOf("big.bin", 20 * 1024 * 1024)));
  const second = outcome(host.session.sendFile(fileOf("small.bin", 1000)));
  expect(await first).toBe("failed: refused");
  expect(await second).toBe("saved");
  expect(guest.errors).toEqual(["ENOSPC: no space left on device"]);
  expect(there.open.size).toBe(0);
  await end();
});

test("a connection that breaks in the middle is an error on both sides, never a hang", async () => {
  const there = shelf();
  const { host, guest, a, end } = await twoApps({ guest: there.sink });
  const sending = outcome(host.session.sendFile(fileOf("film.mkv", 12 * 1024 * 1024)));
  await waitFor(() => [...there.open.values()].some((f) => f.written > 0));
  a.close();
  expect(await sending).toBe("failed: closed");
  await waitFor(() => guest.errors.length > 0);
  expect(guest.errors).toEqual(['"film.mkv" was not saved']);
  expect(there.saved.size).toBe(0);
  expect(there.open.size).toBe(0);
  // Whatever is still in the list is told too.
  expect(await outcome(host.session.sendFile(fileOf("next.bin", 10)))).toBe("failed: closed");
  await end();
});

test("a connection that breaks while the save dialog is open leaves no file behind", async () => {
  const there = shelf({ dialogMs: 50 });
  const { host, guest, a, end } = await twoApps({ guest: there.sink });
  const sending = outcome(host.session.sendFile(fileOf("a.bin", 1000)));
  await waitFor(() => there.asked.length === 1);
  a.close();
  expect(await sending).toBe("failed: closed");
  await waitFor(() => guest.errors.length > 0);
  expect(guest.errors).toEqual(['"a.bin" was not saved']);
  expect(there.open.size).toBe(0);
  await end();
});

test("leaving the page while the save dialog is open leaves no file behind", async () => {
  const there = shelf({ dialogMs: 50 });
  const { host, guest, end } = await twoApps({ guest: there.sink });
  const sending = outcome(host.session.sendFile(fileOf("a.bin", 1000)));
  await waitFor(() => there.asked.length === 1);
  await guest.session.close();
  expect(await sending).toBe("failed: closed");
  await sleep(80);
  expect(there.open.size).toBe(0);
  expect(there.saved.size).toBe(0);
  await end();
});

test("a file the disk will not read is refused before the other side is asked", async () => {
  // What a dropped folder is: a name, a size, and an error on the first read.
  const there = shelf();
  const { host, end } = await twoApps({ guest: there.sink });
  const gone = () => Promise.reject(new DOMException("A requested file or directory could not be found", "NotFoundError"));
  const folder = { name: "Photos", size: 96, type: "", arrayBuffer: gone, slice: () => ({ arrayBuffer: gone }) } as unknown as File;
  expect(await outcome(host.session.sendFile(folder))).toBe("failed: unreadable");
  expect(there.asked).toEqual([]);
  expect(await outcome(host.session.sendFile(fileOf("b.bin", 10)))).toBe("saved");
  await end();
});

test("a file that shrinks while it is sent is taken back on the other side", async () => {
  const there = shelf();
  const { host, guest, end } = await twoApps({ guest: there.sink });
  const real = fileOf("log.txt", 1024 * 1024);
  const shrunk = { name: "log.txt", size: 3 * 1024 * 1024, type: "", slice: (s: number, e: number) => real.slice(s, e) } as unknown as File;
  expect(await outcome(host.session.sendFile(shrunk))).toBe("failed: unreadable");
  await waitFor(() => guest.errors.length > 0);
  expect(guest.errors).toEqual(['"log.txt" was not saved']);
  expect(there.open.size + there.saved.size).toBe(0);
  await end();
});

test("a slow disk on the other side holds the sender back", async () => {
  // The channel hands everything over at once, so only the other side's own
  // word says how much of it is really written.
  let letGo = () => {};
  const held = new Promise<void>((r) => { letGo = r; });
  const there = shelf();
  const write = there.sink.write;
  there.sink.write = async (id, bytes) => { await held; return write(id, bytes); };
  const { host, a, end } = await twoApps({ guest: there.sink });
  const sending = outcome(host.session.sendFile(fileOf("big.bin", 20 * 1024 * 1024)));
  await sleep(150);
  const out = a.sent.reduce((n, d) => n + (typeof d === "string" ? 0 : d.byteLength), 0);
  expect(out).toBeGreaterThan(1024 * 1024);
  expect(out).toBeLessThanOrEqual(8 * 1024 * 1024 + CHUNK_BYTES);
  letGo();
  expect(await sending).toBe("saved");
  await end();
});

test("progress is what the other side has, and never goes backwards", async () => {
  const { host, end } = await twoApps({ guest: shelf().sink });
  const seen: number[] = [];
  await host.session.sendFile(fileOf("a.bin", 1024 * 1024), (sent) => seen.push(sent));
  expect(seen.length).toBeGreaterThan(1);
  expect(seen).toEqual([...seen].sort((x, y) => x - y));
  expect(seen.at(-1)).toBe(1024 * 1024);
  await end();
});

// ── A page that does not answer ─────────────────────────────────────
//
// The website as it was before it learned to answer: it takes the plain
// frames, ignores the others and never says anything back.

function plainPage(channel: Wire) {
  const files: { name: string; bytes: number; size: number }[] = [];
  let open: { name: string; size: number; bytes: number } | null = null;
  channel.onmessage = (e) => {
    if (typeof e.data === "string") {
      const msg = JSON.parse(e.data) as { type?: string; name: string; size: number };
      if (msg.type === "file-meta") open = { name: msg.name, size: msg.size, bytes: 0 };
      else if (msg.type === "file-end" && open) { files.push(open); open = null; }
    } else if (open) open.bytes += (e.data as ArrayBuffer).byteLength;
  };
  return files;
}

async function appAndPlainPage(sink = shelf().sink, label = "dosya-lan") {
  const [a, b] = wirePair(label);
  const peer = Object.assign(new FakePeer(), { createDataChannel: () => a });
  const { transport } = fakeTransport();
  const app = watch(await LanSession.host({
    transport, sink, helloWaitMs: 10, createPeerConnection: () => peer as unknown as RTCPeerConnection,
  } as Parameters<typeof LanSession.host>[0]));
  const files = plainPage(b);
  openWires(a, b);
  return { app, page: b, wire: a, files };
}

test("a page that cannot answer still gets its files, and nobody claims it saved them", async () => {
  const { app, files, wire } = await appAndPlainPage();
  expect(await outcome(app.session.sendFile(fileOf("a.bin", 100_000)))).toBe("unconfirmed");
  expect(await outcome(app.session.sendFile(fileOf("b.bin", 0)))).toBe("unconfirmed");
  await waitFor(() => files.length === 2);
  expect(files).toEqual([{ name: "a.bin", size: 100_000, bytes: 100_000 }, { name: "b.bin", size: 0, bytes: 0 }]);
  const meta = wire.sent.map((d) => (typeof d === "string" ? JSON.parse(d) : null)).find((f) => f?.type === "file-meta");
  expect(meta).toMatchObject({ type: "file-meta", name: "a.bin", size: 100_000, mimeType: "application/octet-stream" });
  await app.session.close();
});

test("a page that cannot answer: the send is not over while bytes are still queued here", async () => {
  const { app, wire } = await appAndPlainPage();
  await sleep(20);
  wire.stalled = true;
  let done: unknown = null;
  const sending = outcome(app.session.sendFile(fileOf("a.bin", 100_000))).then((v) => { done = v; });
  await sleep(60);
  expect(done).toBe(null);
  wire.release();
  await sending;
  expect(done).toBe("unconfirmed");
  await app.session.close();
});

test("a page that cannot answer: a stalled network does not fill this device's memory", async () => {
  const { app, wire } = await appAndPlainPage();
  await sleep(20);
  wire.stalled = true;
  const sending = outcome(app.session.sendFile(fileOf("big.bin", 20 * 1024 * 1024)));
  await sleep(150);
  expect(wire.peak).toBeLessThanOrEqual(8 * 1024 * 1024 + CHUNK_BYTES);
  wire.release();
  expect(await sending).toBe("unconfirmed");
  await app.session.close();
});

test("a claim that a file is saved counts for nothing before the file is sent", async () => {
  const { app, page, wire } = await appAndPlainPage();
  const heard = page.onmessage!;
  page.onmessage = (e) => {
    heard(e);
    const f = typeof e.data === "string" ? (JSON.parse(e.data) as { type: string; id?: string }) : null;
    if (f?.type === "hello") page.send(JSON.stringify({ type: "hello", v: 1 }));
    if (f?.type === "file-meta") {
      wire.stalled = true;
      for (const type of ["file-accept", "file-saved"]) page.send(JSON.stringify({ type, id: f.id }));
      page.send(JSON.stringify({ type: "file-progress", id: f.id, received: Number.MAX_SAFE_INTEGER }));
    }
  };
  const seen: number[] = [];
  let done: unknown = null;
  void outcome(app.session.sendFile(fileOf("big.bin", 20 * 1024 * 1024), (n) => seen.push(n))).then((v) => { done = v; });
  await sleep(150);
  expect(done).toBe(null);
  expect(wire.peak).toBeLessThanOrEqual(8 * 1024 * 1024 + CHUNK_BYTES);
  expect(Math.max(...seen)).toBeLessThanOrEqual(20 * 1024 * 1024);
  await app.session.close();
  await waitFor(() => done !== null);
  expect(done).toBe("failed: closed");
});

test("a file from a page that cannot answer is saved, without an answer it would not understand", async () => {
  const here = shelf({ dialogMs: 30 });
  const { app, page } = await appAndPlainPage(here.sink);
  page.send(JSON.stringify({ type: "file-meta", name: "in.txt", size: 3, mimeType: "text/plain" }));
  page.send(new Uint8Array([7, 8, 9]).buffer);
  page.send(JSON.stringify({ type: "file-end" }));
  await waitFor(() => app.received.length === 1);
  expect([...here.saved.get("in.txt")!]).toEqual([7, 8, 9]);
  await app.session.close();
});

test("a file that was sent whole before the page went away is still saved", async () => {
  const here = shelf({ dialogMs: 30 });
  const { app, page } = await appAndPlainPage(here.sink);
  page.send(JSON.stringify({ type: "file-meta", name: "in.txt", size: 3, mimeType: "" }));
  page.send(new Uint8Array([7, 8, 9]).buffer);
  page.send(JSON.stringify({ type: "file-end" }));
  page.close();
  await waitFor(() => app.received.length === 1);
  expect(app.errors).toEqual([]);
  await app.session.close();
});

test("a page that streams on while the save dialog is open is cut off before it fills the memory", async () => {
  let aborted = 0;
  let answer = () => {};
  const asked = new Promise<void>((r) => { answer = r; });
  const sink = {
    open: async () => { await asked; return { ok: true, id: "sink-1" }; },
    write: async () => {},
    close: async () => ({ path: "/downloads/x" }),
    abort: async () => { aborted++; },
  };
  const { app, page } = await appAndPlainPage(sink);
  const mb = new ArrayBuffer(1024 * 1024); // one buffer, handed over again and again
  page.send(JSON.stringify({ type: "file-meta", name: "big.bin", size: 300 * 1024 * 1024, mimeType: "" }));
  for (let i = 0; i < 300; i++) page.send(mb);
  page.send(JSON.stringify({ type: "file-end" }));
  page.send(JSON.stringify({ type: "file-meta", name: "small.bin", size: 1024 * 1024, mimeType: "" }));
  page.send(mb);
  page.send(JSON.stringify({ type: "file-end" }));
  await waitFor(() => page.bufferedAmount === 0);
  answer();
  await waitFor(() => app.received.length === 1);
  expect(app.received).toEqual(["small.bin"]);
  expect(app.errors).toEqual(['"big.bin" was not saved']);
  expect(aborted).toBe(1);
  await app.session.close();
});

test("files a page announced on top of each other are refused, never mixed up", async () => {
  // Several files at once came as every announcement first and the bytes
  // after: nothing says which byte belongs to which file, and two of the same
  // size would pass every size check.
  const here = shelf();
  const { app, page } = await appAndPlainPage(here.sink);
  const say = (o: unknown) => page.send(JSON.stringify(o));
  say({ type: "file-meta", name: "a.bmp", size: 3, mimeType: "" });
  say({ type: "file-meta", name: "b.bmp", size: 3, mimeType: "" });
  page.send(new Uint8Array([1, 1, 1]).buffer);
  say({ type: "file-end" });
  page.send(new Uint8Array([2, 2, 2]).buffer);
  say({ type: "file-end" });
  say({ type: "file-meta", name: "c.bmp", size: 1, mimeType: "" });
  page.send(new Uint8Array([3]).buffer);
  say({ type: "file-end" });
  await waitFor(() => app.received.length === 1);
  expect(app.received).toEqual(["c.bmp"]);
  expect(app.errors).toEqual(['"a.bmp" was not saved', '"b.bmp" was not saved']);
  await app.session.close();
});

test("an app that predates this language is not sent anything it would lose", async () => {
  const [a, b] = wirePair("dosya-lan");
  const guestPeer = new FakePeer();
  const { transport } = fakeTransport();
  const guest = watch(await LanSession.join({
    transport, sink: stubSink(), helloWaitMs: 10, createPeerConnection: () => guestPeer as unknown as RTCPeerConnection,
  } as Parameters<typeof LanSession.join>[0], "K7MPX4QR2B"));
  guestPeer.ondatachannel?.({ channel: b as unknown as FakeChannel });
  openWires(a, b);
  expect(await outcome(guest.session.sendFile(fileOf("a.bin", 10)))).toBe("failed: refused");
  await guest.session.close();
});

// ── The room ────────────────────────────────────────────────────────

test("once connected, the room is let go and nobody asks for it again", async () => {
  const [a, b] = wirePair();
  const peer = Object.assign(new FakePeer(), { createDataChannel: () => a });
  let polls = 0;
  let cleaned = 0;
  const { transport } = fakeTransport({ poll: async () => { polls++; return { iceCount: 0 }; }, cleanup: async () => { cleaned++; } });
  const side = watch(await LanSession.host({
    transport, sink: stubSink(), pollIntervalMs: 1, createPeerConnection: () => peer as unknown as RTCPeerConnection,
  }));
  await waitFor(() => polls > 2);
  openWires(a, b);
  await sleep(10);
  const then = polls;
  await sleep(30);
  expect(polls).toBe(then);
  expect(cleaned).toBe(1);
  expect(side.states).toContain("connected");
  await side.session.close();
  expect(cleaned).toBe(1);
});

test("a room that is gone ends the wait with one message instead of one a second", async () => {
  const gone = Object.assign(new Error("Room not found or expired"), { status: 404 });
  const { transport } = fakeTransport({ poll: async () => { await sleep(1); throw gone; } });
  const side = watch(await LanSession.host({
    transport, sink: stubSink(), pollIntervalMs: 1, createPeerConnection: () => new FakePeer() as unknown as RTCPeerConnection,
  }));
  await sleep(60);
  expect(side.errors).toEqual(["Room not found or expired"]);
  expect(side.states.at(-1)).toBe("failed");
  await side.session.close();
});

test("a server that cannot be reached for a while is mentioned once", async () => {
  let down = true;
  let polls = 0;
  const { transport } = fakeTransport({ poll: async () => { polls++; if (down) throw new Error("offline"); return { iceCount: 0 }; } });
  const side = watch(await LanSession.host({
    transport, sink: stubSink(), pollIntervalMs: 1, createPeerConnection: () => new FakePeer() as unknown as RTCPeerConnection,
  }));
  await waitFor(() => polls > 10);
  expect(side.errors).toEqual(["offline"]);
  down = false;
  const then = polls;
  await waitFor(() => polls > then + 3);
  expect(side.states).not.toContain("failed");
  await side.session.close();
});

test("a short loss of the network does not end the transfer", async () => {
  const [a, b] = wirePair();
  const peer = Object.assign(new FakePeer(), { createDataChannel: () => a });
  const { transport } = fakeTransport();
  const side = watch(await LanSession.host({ transport, sink: stubSink(), createPeerConnection: () => peer as unknown as RTCPeerConnection }));
  openWires(a, b);
  peer.connectionState = "disconnected";
  peer.onconnectionstatechange?.();
  expect(side.states.at(-1)).toBe("connected");
  peer.connectionState = "failed";
  peer.onconnectionstatechange?.();
  expect(side.states.at(-1)).toBe("failed");
  await side.session.close();
});

test("candidates are published one at a time, so none overwrites another", async () => {
  const peer = new FakePeer();
  let running = 0;
  let most = 0;
  const seen: unknown[] = [];
  const { transport } = fakeTransport({
    post: async (_r, _s, type, data) => {
      running++;
      most = Math.max(most, running);
      await sleep(3);
      running--;
      if (type === "host-ice") seen.push(data);
    },
  });
  const session = await LanSession.host({ transport, sink: stubSink(), createPeerConnection: () => peer as unknown as RTCPeerConnection });
  for (const c of ["a", "b", "c"]) peer.onicecandidate?.({ candidate: { candidate: c } });
  await waitFor(() => seen.length === 3);
  expect(most).toBe(1);
  expect(seen).toEqual([{ candidate: "a" }, { candidate: "b" }, { candidate: "c" }]);
  await session.close();
});

// ── Helpers ─────────────────────────────────────────────────────────

function stubSink() {
  return {
    open: async () => ({ ok: true, id: "sink-1" }),
    write: async () => {},
    close: async () => ({ path: "/tmp/x" }),
    abort: async () => {},
  };
}

function fileOf(name: string, size: number): File {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = i % 256;
  return new File([bytes], name, { type: "application/octet-stream" });
}

async function bytesOf(file: File): Promise<Uint8Array> {
  return new Uint8Array(await file.arrayBuffer());
}

function same(a: Uint8Array | undefined, b: Uint8Array): boolean {
  return !!a && a.byteLength === b.byteLength && a.every((v, i) => v === b[i]);
}

async function waitFor(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 2));
  }
}
