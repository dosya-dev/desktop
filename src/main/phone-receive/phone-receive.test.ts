import assert from "node:assert/strict";
import { X509Certificate, randomBytes } from "node:crypto";
import * as fsp from "node:fs/promises";
import { Agent, request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createIdentity, fingerprint } from "./cert.ts";
import { openLibrary } from "./library.ts";
import { localAddresses, pairingLink } from "./link.ts";
import { fileNameFor, mediaExtension, safeSegment, stemOf } from "./names.ts";
import { startReceiver, type PairedDevice, type Receiver } from "./server.ts";
import { WALL_CELLS } from "./types.ts";
import { Speed, Wall } from "./wall.ts";
import { linuxIsSlowBand, macIsSlowBand, windowsIsSlowBand } from "./wifi.ts";

const identity = createIdentity();
let dir: string;
let folder: string;
let receiver: Receiver;
let devices: PairedDevice[];
let log: string[];
let net: number;
let slot: number | null;
let agent: Agent;

async function start() {
  receiver = await startReceiver({
    identity, computerName: "Mac", port: 0,
    devices: () => devices,
    remember: async (d) => { devices = [...devices.filter((x) => x.id !== d.id), d]; },
    library: () => openLibrary(folder, join(dir, "record", "phone.jsonl")),
    events: {
      connected: (d, address) => { assert.equal(address, "127.0.0.1"); log.push(`connected ${d.name}`); },
      planned: (f, b, more) => log.push(`plan ${f} ${b}${more ? " so far" : ""}`),
      progress: (b) => { net += b; },
      received: (f) => { log.push(`got ${f.kind} ${f.size}`); return slot; },
      preview: (n, src) => log.push(`picture ${n} ${src}`),
      finished: (f) => log.push(`done ${f}`),
    },
  });
}

beforeEach(async () => {
  dir = await fsp.mkdtemp(join(tmpdir(), "phone-receive-"));
  folder = join(dir, "iPhone");
  devices = []; log = []; net = 0; slot = null;
  agent = new Agent({ keepAlive: true });
  await start();
});
afterEach(async () => {
  agent.destroy();
  await receiver.close();
  await fsp.rm(dir, { recursive: true, force: true });
});

interface Answer { status: number; body: Record<string, unknown> }
function call(method: string, path: string, token: string, body: Buffer | object, headers: Record<string, string> = {}, cutAfter?: number): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1", port: receiver.port, method, path, agent, rejectUnauthorized: false,
      headers: { authorization: `Bearer ${token}`, "transfer-encoding": "chunked", ...headers },
    }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (p: Buffer) => parts.push(p));
      res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(parts).toString()) as Record<string, unknown> }));
    });
    req.on("error", reject);
    const raw = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    if (cutAfter !== undefined) { req.write(raw.subarray(0, cutAfter), () => setTimeout(() => req.destroy(new Error("cut")), 50)); return; }
    req.end(raw);
  });
}
const pair = async () => (await call("POST", "/v1/pair", receiver.newPairingToken(), { deviceId: "d1", deviceName: "iPhone" })).body.token as string;
const send = (token: string, meta: object, bytes: Buffer, cutAfter?: number) =>
  call("PUT", "/v1/file", token, bytes, { "x-dosya-file": Buffer.from(JSON.stringify(meta)).toString("base64") }, cutAfter);
const photo = (id: string, extra: object = {}) => ({ id, kind: "original", rev: "", name: "IMG_0001.HEIC", fileName: "IMG_0001.HEIC", takenAt: Date.UTC(2024, 5, 1), ...extra });
const files = async () => (await fsp.readdir(folder)).sort();

test("the certificate is a valid self-signed one and its fingerprint is what a TLS client computes", () => {
  const x = new X509Certificate(identity.cert);
  assert.ok(x.verify(x.publicKey));
  assert.ok(new Date(x.validTo).getFullYear() > new Date().getFullYear() + 18);
  assert.equal(Buffer.from(fingerprint(identity.cert), "base64url").toString("hex"), x.fingerprint256.replaceAll(":", "").toLowerCase());
});

test("a pairing code works once, and nothing works without a token", async () => {
  const code = receiver.newPairingToken();
  assert.equal((await call("POST", "/v1/hello", code, {})).status, 401);
  assert.equal((await call("POST", "/v1/pair", code, { deviceId: "d1", deviceName: "iPhone" })).status, 200);
  assert.equal((await call("POST", "/v1/pair", code, { deviceId: "d2", deviceName: "Thief" })).status, 401);
  assert.equal((await call("POST", "/v1/check", "", { items: [] })).status, 401);
  assert.equal(devices.length, 1);
  assert.ok(!JSON.stringify(devices).includes(code));
});

test("a new code retires the one before it", async () => {
  const old = receiver.newPairingToken();
  receiver.newPairingToken();
  assert.equal((await call("POST", "/v1/pair", old, { deviceId: "d", deviceName: "x" })).status, 401);
});

test("a file arrives byte for byte, with the day it was taken, and is not asked for again", async () => {
  const token = await pair();
  const bytes = randomBytes(3_000_000);
  assert.deepEqual(await send(token, photo("a"), bytes), { status: 200, body: { bytes: bytes.length } });
  assert.deepEqual(await files(), ["IMG_0001.HEIC"]);
  assert.ok((await fsp.readFile(join(folder, "IMG_0001.HEIC"))).equals(bytes));
  assert.equal((await fsp.stat(join(folder, "IMG_0001.HEIC"))).mtimeMs, Date.UTC(2024, 5, 1));
  assert.equal(net, bytes.length);

  await receiver.close();
  await start(); // the record outlives the app
  const items = [{ id: "a", kind: "original", rev: "" }, { id: "b", kind: "original", rev: "" }];
  assert.deepEqual((await call("POST", "/v1/check", token, { items })).body, { have: [true, false] });
  await fsp.rm(join(folder, "IMG_0001.HEIC"));
  assert.deepEqual((await call("POST", "/v1/check", token, { items })).body, { have: [false, false] });
});

test("two photos of one name both survive, and a Live Photo keeps its halves together", async () => {
  const token = await pair();
  await fsp.mkdir(folder, { recursive: true });
  await fsp.writeFile(join(folder, "img_0001.jpg"), "was here before");
  const sent = await Promise.all([
    send(token, photo("a"), Buffer.from("a")),
    send(token, photo("a", { kind: "pairedVideo", fileName: "IMG_0001.MOV" }), Buffer.from("a-motion")),
    send(token, photo("b"), Buffer.from("b")),
    send(token, photo("b", { kind: "pairedVideo", fileName: "IMG_0001.MOV" }), Buffer.from("b-motion")),
    send(token, photo("b", { kind: "edited", rev: "9", fileName: "FullSizeRender.jpg" }), Buffer.from("b-edited")),
  ]);
  assert.deepEqual(sent.map((s) => s.status), [200, 200, 200, 200, 200]);
  assert.equal(await fsp.readFile(join(folder, "img_0001.jpg"), "utf8"), "was here before");
  const names = await files();
  assert.equal(names.length, 6);
  for (const half of names.filter((n) => n.endsWith(".HEIC"))) {
    const id = await fsp.readFile(join(folder, half), "utf8");
    assert.equal(await fsp.readFile(join(folder, half.replace(".HEIC", ".MOV")), "utf8"), `${id}-motion`);
    if (id === "b") assert.equal(await fsp.readFile(join(folder, half.replace(".HEIC", "-edited.jpg")), "utf8"), "b-edited");
  }
});

test("a transfer that breaks off leaves nothing behind and can be repeated", async () => {
  const token = await pair();
  const bytes = randomBytes(2_000_000);
  await assert.rejects(send(token, photo("a"), bytes, 1_000_000));
  for (let i = 0; i < 50 && (await files()).length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(await files(), []);
  assert.equal(net, 0);
  assert.equal((await send(token, photo("a"), bytes)).status, 200);
  assert.deepEqual(await files(), ["IMG_0001.HEIC"]);
});

test("closing in the middle of a file removes the part that arrived", async () => {
  const token = await pair();
  const hanging = send(token, photo("a"), randomBytes(1_000_000), 500_000).catch(() => {});
  await new Promise((r) => setTimeout(r, 30));
  await receiver.close();
  await hanging;
  assert.deepEqual(await fsp.readdir(folder).catch(() => []), []);
  await start();
});

test("only photos and videos are taken, and a name cannot leave the folder", async () => {
  const token = await pair();
  assert.equal((await send(token, photo("x", { fileName: "run.sh" }), Buffer.from("x"))).status, 415);
  assert.equal((await send(token, photo("y", { name: "../../../evil.jpg", fileName: "../../evil.jpg" }), Buffer.from("y"))).status, 200);
  assert.deepEqual(await files(), ["evil.jpg"]);
  assert.equal((await send(token, photo("z"), Buffer.alloc(0))).status, 400);
  assert.deepEqual(await files(), ["evil.jpg"]);
});

test("names are one safe segment on every system", () => {
  assert.equal(safeSegment("a/b\\c:d", "x"), "abcd");
  assert.equal(safeSegment("...", "x"), "x");
  assert.equal(safeSegment("CON", "x"), "_CON");
  assert.equal(safeSegment("gpj.\u202eexe", "x"), "gpj.exe");
  assert.equal(stemOf("IMG_1.2.HEIC"), "IMG_1.2");
  assert.equal(mediaExtension("a.HEIC"), "HEIC");
  assert.equal(mediaExtension("heic"), null);
  assert.equal(fileNameFor("a", "edited", "jpg"), "a-edited.jpg");
});

test("the link round-trips and offers only addresses a phone in the room can reach", () => {
  const url = new URL(pairingLink({ hosts: ["192.168.1.2"], port: 5, fingerprint: "f_-", token: "t", name: "Kaya's Mac & co" }));
  assert.equal(url.searchParams.get("n"), "Kaya's Mac & co");
  const a = (address: string, internal = false) => [{ address, family: "IPv4", internal }];
  assert.deepEqual(localAddresses({
    lo0: a("127.0.0.1", true), en5: a("169.254.3.4"), en0: a("192.168.1.2"), utun3: a("10.8.0.2"), en1: a("8.8.8.8"),
  } as never), ["192.168.1.2", "169.254.3.4"]);
});

test("a refusal in the middle of a big body reaches the phone", async () => {
  const token = await pair();
  // Never ends the body: an answer can only come from the refusal itself.
  const answer = await new Promise<number>((resolve, reject) => {
    const req = request({
      host: "127.0.0.1", port: receiver.port, method: "PUT", path: "/v1/file", rejectUnauthorized: false,
      headers: {
        authorization: `Bearer ${token}`, "transfer-encoding": "chunked",
        "x-dosya-file": Buffer.from(JSON.stringify(photo("q", { fileName: "a.exe" }))).toString("base64"),
      },
    }, (res) => { res.resume(); resolve(res.statusCode!); });
    req.on("error", reject);
    req.write(randomBytes(4_000_000));
  });
  assert.equal(answer, 415);
});

test("a picture is taken only when it was asked for, and only as a JPEG", async () => {
  const token = await pair();
  assert.deepEqual((await send(token, photo("a"), randomBytes(10))).body, { bytes: 10 });
  slot = 7;
  assert.deepEqual((await send(token, photo("b"), randomBytes(10))).body, { bytes: 10, preview: 7 });
  const image = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(500)]).toString("base64");
  assert.equal((await call("POST", "/v1/preview", token, { slot: 7, image })).status, 200);
  assert.equal(log.at(-1), `picture 7 data:image/jpeg;base64,${image}`);
  for (const bad of ["PHN2Zz4=", `${image}"><script>`, "/9j/".padEnd(200_000, "A")]) {
    assert.equal((await call("POST", "/v1/preview", token, { slot: 7, image: bad })).status, 400);
  }
  assert.equal((await call("POST", "/v1/preview", "x".repeat(20), { slot: 7, image })).status, 401);
});

test("the wall fills from the first photo on, in order, then goes on all over", () => {
  const wall = new Wall();
  const cells: number[] = [];
  for (let i = 0; i < WALL_CELLS * 3; i++) cells.push(wall.place(wall.ask("original", i * 200)!)!);
  assert.deepEqual(cells.slice(0, WALL_CELLS), Array.from({ length: WALL_CELLS }, (_, i) => i));
  for (const round of [1, 2]) assert.equal(new Set(cells.slice(round * WALL_CELLS, (round + 1) * WALL_CELLS)).size, WALL_CELLS, "every square has its turn");
});

test("pictures are asked for a few times a second, and never for the motion of a Live Photo", () => {
  const wall = new Wall();
  let asked = 0;
  for (let ms = 0; ms < 10_000; ms += 10) if (wall.ask("original", ms) !== null) asked++;
  assert.equal(asked, 50);
  assert.equal(wall.ask("pairedVideo", 60_000), null);
});

test("a photo without a picture leaves no hole, and a picture nobody asked for is not shown", () => {
  const wall = new Wall();
  wall.ask("original", 0);
  const second = wall.ask("original", 1000)!;
  assert.equal(wall.place(second), 0);
  assert.equal(wall.place(second), null, "once each");
  assert.equal(wall.place(999), null);
});

test("the speed is that of the last seconds", () => {
  const speed = new Speed();
  assert.equal(speed.add(100, 0), 0);
  for (let t = 500; t <= 10_000; t += 500) speed.add(500, t);
  assert.equal(speed.add(0, 10_000), 1000);
  let now = 0;
  for (let t = 10_500; t <= 20_000; t += 500) now = speed.add(5000, t);
  assert.equal(now, 10_000);
});

test("the slow band is read on each system, and any doubt is a no", () => {
  const mac = (channel: string) => `Wi-Fi:

      Interfaces:
        en0:
          Status: Connected
          Current Network Information:
            Home:
              PHY Mode: 802.11n
              Channel: ${channel}
          Other Local Wi-Fi Networks:
            Next door:
              Channel: 5 (2GHz, 20MHz)
`;
  assert.equal(macIsSlowBand(mac("10 (2GHz, 20MHz)"), "en0"), true);
  assert.equal(macIsSlowBand(mac("149 (5GHz, 80MHz)"), "en0"), false);
  assert.equal(macIsSlowBand(mac("10 (2GHz, 20MHz)"), "en7"), false, "the phone came in over the cable");
  assert.equal(windowsIsSlowBand("    Band                   : 2.4 GHz\r\n"), true);
  assert.equal(windowsIsSlowBand("    Bant                   : 5 GHz\r\n    Kanal : 36\r\n"), false);
  assert.equal(linuxIsSlowBand("Connected to aa:bb (on wlan0)\n\tfreq: 2437\n"), true);
  assert.equal(linuxIsSlowBand("Connected to aa:bb (on wlan0)\n\tfreq: 5745.0\n"), false);
  assert.equal(linuxIsSlowBand(""), false);
});
