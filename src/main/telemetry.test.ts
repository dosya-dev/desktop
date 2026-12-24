/**
 * What really leaves the machine: telemetry.ts and the real SDK, started as the
 * app starts them. Electron only exists inside the app, so it is a stand-in
 * here, and its network keeps what it is asked to send.
 *
 * Run with `npm run test:unit` - Node's own test runner.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { gunzipSync } from "node:zlib";

import { Analytics, setAnalytics } from "./analytics.ts";

type Json = Record<string, unknown>;

const userData = mkdtempSync(join(tmpdir(), "dosya-telemetry-"));
let online = true;
let bodies: string[] = [];

class FakeRequest extends Writable {
  private readonly headers: Record<string, string> = {};
  private readonly parts: Buffer[] = [];
  setHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
  }
  getHeader(name: string): string | undefined {
    return this.headers[name.toLowerCase()];
  }
  override _write(part: Buffer, _encoding: string, done: () => void): void {
    this.parts.push(part);
    done();
  }
  override _final(done: () => void): void {
    done();
    if (!online) {
      this.emit("error", new Error("net::ERR_INTERNET_DISCONNECTED"));
      return;
    }
    const body = Buffer.concat(this.parts);
    if (body.length > 0) bodies.push((this.getHeader("content-encoding") === "gzip" ? gunzipSync(body) : body).toString("utf8"));
    this.emit("response", Object.assign(new EventEmitter(), { statusCode: 200, headers: {} }));
  }
}

let ready = false;
let onExit: () => void = () => {};
const nothing = (): void => {};
const electron: Json = {
  app: Object.assign(new EventEmitter(), {
    isPackaged: true,
    name: "Dosya",
    getName: () => "Dosya",
    getVersion: () => "9.9.9",
    getPath: () => userData,
    getAppPath: () => "/opt/Dosya/resources/app.asar",
    getLocale: () => "en",
    getGPUInfo: async () => ({}),
    getAppMetrics: () => [],
    commandLine: { appendSwitch: nothing },
    isReady: () => ready,
    whenReady: async () => {},
    exit: () => onExit(),
  }),
  autoUpdater: new EventEmitter(),
  BrowserWindow: { getAllWindows: () => [] },
  crashReporter: { start: nothing, addExtraParameter: nothing, removeExtraParameter: nothing },
  dialog: { showErrorBox: nothing },
  ipcMain: Object.assign(new EventEmitter(), { handle: nothing }),
  net: { request: () => new FakeRequest() },
  powerMonitor: new EventEmitter(),
  protocol: { registerSchemesAsPrivileged: nothing, handle: nothing },
  screen: Object.assign(new EventEmitter(), { getPrimaryDisplay: () => ({ size: { width: 1, height: 1 }, scaleFactor: 1 }) }),
  session: { defaultSession: { protocol: { handle: nothing }, registerPreloadScript: nothing } },
  utilityProcess: { fork: () => new EventEmitter() },
  webContents: { getAllWebContents: () => [] },
};

(globalThis as unknown as Json)["electronStandIn"] = electron;
(process.versions as unknown as Json)["electron"] = "43.0.0";
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "electron" ? { url: "stand-in:electron", shortCircuit: true } : next(specifier, context),
  load: (url, context, next) =>
    url !== "stand-in:electron"
      ? next(url, context)
      : {
          format: "module",
          shortCircuit: true,
          source: Object.keys(electron)
            .map((name) => `export const ${name} = globalThis.electronStandIn.${name};`)
            .join("\n"),
        },
});

// Not at the top of the file: the SDK catches what nobody else does, so a
// start that fails there would end this run without a test and without an error.
let Sentry: typeof import("@sentry/electron/main");
before(async () => {
  Sentry = await import("@sentry/electron/main");
  (await import("./telemetry.ts")).initSentryMain();
  ready = true;
});

/** A new launch of the app, which reads the usage-data answer from the disk again. */
async function launch(): Promise<Analytics> {
  const analytics = new Analytics({ dir: userData, apiBase: "http://127.0.0.1:1", platform: null, version: "9.9.9", channel: "direct" });
  setAnalytics(analytics);
  await analytics.load();
  return analytics;
}

/** The window hands its reports over in the SDK's own format, a line of JSON each. */
function fromWindow(type: string, content: Json): void {
  const lines = [{ sent_at: new Date().toISOString() }, { type }, content];
  (electron["ipcMain"] as EventEmitter).emit("sentry-ipc.envelope", { sender: { id: 1 } }, lines.map((line) => JSON.stringify(line)).join("\n"));
}

// Up here and not in the tests: an error report quotes the lines of code around it.
const SEARCHED = /passport/;
const SEARCH = "https://api.dosya.dev/api/search?q=passport%20scan#passport";
const id = (char: string, length: number): string => char.repeat(length);
const span = {
  description: "GET /api/search?q=passport",
  op: "http.client",
  span_id: id("c", 16),
  trace_id: id("a", 32),
  start_timestamp: 1,
  timestamp: 2,
  data: { "http.query": "?q=passport", url: "app://bundle/index.html#/search?q=passport" },
};
const trace = {
  type: "transaction",
  transaction: "/index.html",
  start_timestamp: 1,
  timestamp: 2,
  contexts: { trace: { trace_id: id("a", 32), span_id: id("b", 16) } },
  request: { url: "app://bundle/index.html#/search?q=passport%20scan" },
  spans: [span],
};
const windowError = { message: "GET /api/search?q=passport failed", request: { url: "app://bundle/index.html#/search?q=passport%20scan" } };

/** What went out since the last time: [kind, content], without the record of the run. */
function reports(): [string, Json][] {
  const lines = bodies.flatMap((body) => body.split("\n").filter(Boolean).slice(1).map((line) => JSON.parse(line) as Json));
  bodies = [];
  return lines.flatMap((line, i): [string, Json][] => (i % 2 === 0 ? [[String(line["type"]), lines[i + 1]!]] : [])).filter(([kind]) => kind !== "session");
}

async function sent(): Promise<[string, Json][]> {
  await Sentry.flush(5000);
  return reports();
}

const kinds = (list: [string, Json][]): string[] => list.map(([kind]) => kind);

async function until(done: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out: ${what}`);
}

const waiting = (): number => {
  try {
    return readdirSync(join(userData, "sentry", "queue")).filter((name) => name !== "queue-v2.json").length;
  } catch {
    return 0;
  }
};

beforeEach(async () => {
  online = true;
  rmSync(join(userData, "analytics.json"), { force: true });
  await sent();
});

after(async () => {
  // Ends the SDK's own timers, as closing the app does.
  const app = electron["app"] as EventEmitter;
  const exited = new Promise<void>((resolve) => (onExit = resolve));
  app.emit("before-quit");
  app.emit("will-quit", { defaultPrevented: false, preventDefault: nothing });
  await exited;
  rmSync(userData, { recursive: true, force: true });
});

test("an error says which screen and which request, not what was searched for", async () => {
  await launch();
  const { net } = electron as { net: { request: (options: Json) => FakeRequest } };
  net.request({ method: "GET", url: SEARCH }).end();
  Sentry.captureException(new Error(`GET ${SEARCH} failed`));
  fromWindow("event", windowError);

  const list = await sent();
  assert.deepEqual(kinds(list), ["event", "event"]);
  assert.doesNotMatch(JSON.stringify(list), SEARCHED);
  const contents = list.map(([, content]) => content);
  const main = contents.find((content) => "exception" in content) as unknown as {
    exception: { values: { value: string }[] };
    breadcrumbs: { category: string; data: Json }[];
  };
  assert.equal(main.exception.values[0]!.value, "GET https://api.dosya.dev/api/search failed");
  assert.deepEqual(main.breadcrumbs.filter((crumb) => crumb.category === "electron.net").map((crumb) => crumb.data), [
    { url: "https://api.dosya.dev/api/search", method: "GET", status_code: 200 },
  ]);
  const renderer = contents.find((content) => content !== (main as unknown));
  assert.equal(renderer!["message"], "GET /api/search failed");
  assert.deepEqual(renderer!["request"], { url: "app://bundle/index.html#/search" });
});

test("nor does a performance trace, or a slow click, which the SDK sends on its own", async () => {
  await launch();
  fromWindow("transaction", trace);
  fromWindow("span", span);

  const list = await sent();
  assert.deepEqual(kinds(list).sort(), ["span", "transaction"]);
  assert.doesNotMatch(JSON.stringify(list), SEARCHED);
  const [, clean] = list.find(([kind]) => kind === "transaction")!;
  assert.deepEqual(clean["request"], { url: "app://bundle/index.html#/search" });
  assert.equal((clean["spans"] as Json[])[0]!["description"], "GET /api/search");
});

test("no trace leaves once usage data is switched off, errors still do", async () => {
  const analytics = await launch();
  await analytics.setConsent(false);
  fromWindow("transaction", trace);
  fromWindow("span", span);
  fromWindow("profile_chunk", { chunk_id: id("d", 32), profile: {} });
  fromWindow("event", windowError);
  assert.deepEqual(kinds(await sent()), ["event"]);

  await analytics.setConsent(true);
  fromWindow("transaction", trace);
  assert.deepEqual(kinds(await sent()), ["transaction"]);
});

test("nor after a restart, nor before the answer has been read", async () => {
  await (await launch()).setConsent(false);
  setAnalytics(null);
  fromWindow("transaction", trace);
  assert.deepEqual(kinds(await sent()), []);

  await launch();
  fromWindow("transaction", trace);
  fromWindow("event", windowError);
  assert.deepEqual(kinds(await sent()), ["event"]);
});

for (const usageData of [true, false]) {
  test(`what was kept while offline follows the answer of the day it is sent: usage data ${usageData ? "on" : "off"}`, async () => {
    const analytics = await launch();
    online = false;
    for (const [i, [kind, content]] of (Object.entries({ transaction: trace, span, event: windowError }) as [string, Json][]).entries()) {
      fromWindow(kind, content);
      await until(() => waiting() === i + 1, `${kind} kept on the disk`);
    }
    if (!usageData) await analytics.setConsent(false);

    await launch();
    online = true;
    await Sentry.flush();
    await until(() => bodies.some((body) => body.includes('"type":"event"')), "the kept error is sent");
    const list = reports();
    assert.deepEqual(kinds(list), usageData ? ["transaction", "span", "event"] : ["event"]);
    assert.doesNotMatch(JSON.stringify(list), SEARCHED);
  });
}
