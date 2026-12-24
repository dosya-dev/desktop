import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAccountResolver } from "./music-account.ts";

/** Run with `npm run test:unit`. The account the music cache's folder is named after. */

const me = (id: string) => Response.json({ user: { id } });

test("asks /api/me once per cookie and stores only a hash of it", async () => {
  const root = await mkdtemp(join(tmpdir(), "music-account-"));
  let calls = 0;
  const r = createAccountResolver({
    root, apiBase: "https://api.test", cookie: async () => "__Host-dosya_session=secret",
    fetch: (async (url: string, init: RequestInit) => {
      calls++;
      assert.equal(url, "https://api.test/api/me");
      assert.equal(init.headers, undefined);
      return me("u_1");
    }) as typeof fetch,
  });
  assert.equal(await r.accountId(), "u_1");
  assert.equal(await r.accountId(), "u_1");
  assert.equal(calls, 1);
  const saved = await readFile(join(root, "session.json"), "utf8");
  assert.ok(!saved.includes("secret"));
});

test("a hanging /api/me times out and falls back to the stored answer", async () => {
  const root = await mkdtemp(join(tmpdir(), "music-account-"));
  const cookie = async () => "dosya_session=abc";
  // First run: online, stores the answer.
  await createAccountResolver({ root, apiBase: "https://api.test", cookie, fetch: (async () => me("u_9")) as typeof fetch }).accountId();
  // Relaunch on a network that never answers: only the abort signal ends the request.
  const hanging = (async (_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
    init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
  })) as typeof fetch;
  // AbortSignal.timeout's timer does not hold Node's event loop open (Electron's main loop always is).
  const alive = setInterval(() => {}, 1000);
  const started = Date.now();
  const id = await createAccountResolver({ root, apiBase: "https://api.test", cookie, fetch: hanging, timeoutMs: 50 }).accountId();
  assert.equal(id, "u_9");
  assert.ok(Date.now() - started < 2000);
  // A different session gets nothing from another session's stored answer.
  const other = await createAccountResolver({ root, apiBase: "https://api.test", cookie: async () => "dosya_session=zzz", fetch: hanging, timeoutMs: 50 }).accountId();
  assert.equal(other, null);
  clearInterval(alive);
});

test("signed out, or a 401: no account", async () => {
  const root = await mkdtemp(join(tmpdir(), "music-account-"));
  assert.equal(await createAccountResolver({ root, apiBase: "https://api.test", cookie: async () => null }).accountId(), null);
  const r = createAccountResolver({ root, apiBase: "https://api.test", cookie: async () => "dosya_session=x", fetch: (async () => new Response("", { status: 401 })) as typeof fetch });
  assert.equal(await r.accountId(), null);
});

test("a session that ended does not come back from the stored answer", async () => {
  const root = await mkdtemp(join(tmpdir(), "music-account-"));
  let answer: () => Promise<Response> = async () => me("u_1");
  const make = () => createAccountResolver({
    root, apiBase: "https://api.test", cookie: async () => "dosya_session=x", fetch: (async () => answer()) as typeof fetch,
  });
  assert.equal(await make().accountId(), "u_1");
  answer = async () => new Response("", { status: 401 });
  assert.equal(await make().accountId(), null);
  answer = async () => { throw new Error("offline"); };
  assert.equal(await make().accountId(), null);
});

test("an answer that arrives after everything was cleared is not kept", async () => {
  const root = await mkdtemp(join(tmpdir(), "music-account-"));
  let send!: (r: Response) => void;
  let asked!: () => void;
  const started = new Promise<void>((r) => { asked = r; });
  const r = createAccountResolver({
    root, apiBase: "https://api.test", cookie: async () => "dosya_session=x",
    fetch: (async () => { asked(); return new Promise<Response>((done) => { send = done; }); }) as typeof fetch,
  });
  const id = r.accountId();
  await started;
  r.forget();
  send(me("u_1"));
  assert.equal(await id, null);
  await assert.rejects(readFile(join(root, "session.json")));
});
