import { test } from "node:test";
import assert from "node:assert/strict";
import { E2EE_CHUNK_ORIGINS, chunkOrigins, cspSource, devCsp, docsApiScript, docsBaseFrom, packagedCsp } from "./csp.ts";

const inputs = {
  apiBase: "https://api.dosya.dev",
  docsBase: "https://docs.dosya.dev",
  chunkOrigins: E2EE_CHUNK_ORIGINS,
};

/** The source list of one directive, or null if the policy lacks it. */
function directive(policy: string, name: string): string[] | null {
  const part = policy.split("; ").find((d) => d.startsWith(name + " "));
  return part ? part.slice(name.length + 1).split(" ") : null;
}

test("packaged policy lets libsodium instantiate WebAssembly and nothing more in script-src", () => {
  assert.deepEqual(directive(packagedCsp(inputs), "script-src"), [
    "'self'", "'wasm-unsafe-eval'", "https://docs.dosya.dev/web-apps/apps/api/documents/api.js",
  ]);
});

test("script-src grants the document server's api.js FILE only, never the whole host (the renderer holds the IPC bridge)", () => {
  for (const policy of [packagedCsp(inputs), devCsp(inputs)]) {
    const script = directive(policy, "script-src")!;
    assert.ok(!script.includes("https://docs.dosya.dev"));
    assert.equal(script.filter((s) => s.includes("docs.dosya.dev")).length, 1);
  }
  // A trailing slash on the env override must not produce `//web-apps`.
  assert.equal(docsApiScript("https://docs.example/"), "https://docs.example/web-apps/apps/api/documents/api.js");
});

test("packaged connect-src names the API (and its live chat socket), docs and BOTH R2 chunk endpoints", () => {
  assert.deepEqual(directive(packagedCsp(inputs), "connect-src"), [
    "'self'", "sentry-ipc:", "https://api.dosya.dev", "wss://api.dosya.dev", "https://docs.dosya.dev",
    "https://0b25394b353c95a526538e19706809e8.r2.cloudflarestorage.com",
    "https://0b25394b353c95a526538e19706809e8.eu.r2.cloudflarestorage.com",
  ]);
});

test("dev policy keeps HMR allowances and adds the same two things", () => {
  const dev = devCsp({ ...inputs, apiBase: "http://localhost:4322" });
  assert.deepEqual(directive(dev, "script-src"), [
    "'self'", "'unsafe-inline'", "'unsafe-eval'", "'wasm-unsafe-eval'", "https://docs.dosya.dev/web-apps/apps/api/documents/api.js",
  ]);
  const connect = directive(dev, "connect-src")!;
  assert.ok(connect.includes("ws://localhost:*"));
  for (const origin of E2EE_CHUNK_ORIGINS) assert.ok(connect.includes(origin), origin);
});

test("everything else in the packaged policy is unchanged", () => {
  const p = packagedCsp(inputs);
  assert.deepEqual(directive(p, "default-src"), ["'self'"]);
  assert.deepEqual(directive(p, "worker-src"), ["'self'", "blob:"]);
  assert.deepEqual(directive(p, "style-src"), ["'self'", "'unsafe-inline'", "blob:"]);
  assert.deepEqual(directive(p, "img-src"), ["'self'", "data:", "blob:", "https://api.dosya.dev", "https://docs.dosya.dev"]);
  assert.deepEqual(directive(p, "media-src"), ["'self'", "blob:", "data:", "dosya-media:", "https://api.dosya.dev"]);
  assert.deepEqual(directive(p, "frame-src"), ["'self'", "blob:", "https://api.dosya.dev", "https://docs.dosya.dev"]);
  assert.deepEqual(directive(p, "font-src"), ["'self'", "data:", "blob:"]);
  assert.deepEqual(directive(p, "object-src"), ["'none'"]);
  assert.deepEqual(directive(p, "base-uri"), ["'self'"]);
  assert.equal(p.split("; ").length, 11);
});

test("csp media-src allows dosya-media:", () => {
  // Songs kept on this Mac play from dosya-media://file/<id> (media-protocol.ts).
  // Media only: no script may fetch them, so connect-src does not name it.
  for (const policy of [packagedCsp(inputs), devCsp(inputs)]) {
    assert.ok(directive(policy, "media-src")!.includes("dosya-media:"));
    assert.ok(!directive(policy, "connect-src")!.includes("dosya-media:"));
    assert.ok(!directive(policy, "default-src")!.includes("dosya-media:"));
  }
});

test("chunkOrigins: the built-in list by default, an env override split on commas and whitespace, blanks dropped", () => {
  assert.deepEqual(chunkOrigins(undefined), [...E2EE_CHUNK_ORIGINS]);
  assert.deepEqual(chunkOrigins(""), [...E2EE_CHUNK_ORIGINS]);
  assert.deepEqual(
    chunkOrigins(" https://a.example,https://b.example ,  ,https://c.example\n"),
    ["https://a.example", "https://b.example", "https://c.example"],
  );
  assert.deepEqual(chunkOrigins(" , , "), [...E2EE_CHUNK_ORIGINS]);
});

// Strix #56 (CWE-1284): the env overrides were interpolated verbatim, so a
// ";" in one closed its directive and opened a new one. script-src-elem
// outranks script-src for <script> elements, so this disabled the script
// policy in the renderer that holds the IPC bridge.
const HOSTILE = "https://bucket.r2.example; script-src-elem * 'unsafe-inline' blob: data:";

/** Every directive name in a policy, in order. */
const directiveNames = (policy: string): string[] => policy.split("; ").map((d) => d.split(" ")[0]);

function assertOneScriptPolicy(policy: string): void {
  const names = directiveNames(policy);
  assert.equal(names.filter((n) => n === "script-src").length, 1, policy);
  for (const n of ["script-src-elem", "script-src-attr", "style-src-elem", "style-src-attr"]) {
    assert.ok(!names.includes(n), `${n} must never appear: ${policy}`);
  }
  // Every directive is known and appears once.
  assert.equal(new Set(names).size, names.length, policy);
  assert.ok(!policy.includes("'unsafe-inline' blob: data:;"), policy);
}

test("a chunk-origin override carrying a directive separator cannot inject a directive (PoC)", () => {
  const origins = chunkOrigins(HOSTILE);
  // The hostile entry is dropped whole; nothing of it survives.
  assert.ok(origins.every((o) => !o.includes(";") && !o.includes("'")));
  for (const policy of [packagedCsp({ ...inputs, chunkOrigins: origins }), devCsp({ ...inputs, chunkOrigins: origins })]) {
    assertOneScriptPolicy(policy);
  }
});

test("builders validate their own inputs: raw hostile values never reach the policy", () => {
  const hostile = {
    apiBase: "https://api.dosya.dev; script-src-elem *",
    docsBase: "https://docs.example; script-src-elem * 'unsafe-inline'",
    chunkOrigins: [HOSTILE, "https://ok.example"],
  };
  for (const policy of [packagedCsp(hostile), devCsp(hostile)]) {
    assertOneScriptPolicy(policy);
    assert.ok(!policy.includes("script-src-elem"));
    assert.ok(!policy.includes("docs.example"));
    assert.ok(policy.includes("https://ok.example"));
    // No empty source tokens left where the bad API base was dropped.
    assert.ok(!/ {2}/.test(policy), policy);
  }
});

test("the honest inputs still produce exactly one script-src and no *-elem directive", () => {
  assertOneScriptPolicy(packagedCsp(inputs));
  assertOneScriptPolicy(devCsp({ ...inputs, apiBase: "http://localhost:4322" }));
});

test("cspSource: https origins (and loopback http) only, rejected rather than sanitised", () => {
  assert.equal(cspSource("https://a.example", { keepPath: false }), "https://a.example");
  assert.equal(cspSource("https://a.example/", { keepPath: false }), "https://a.example");
  assert.equal(cspSource("https://a.example:8443/x/", { keepPath: false }), "https://a.example:8443");
  assert.equal(cspSource("https://docs.example/onlyoffice/", { keepPath: true }), "https://docs.example/onlyoffice");
  assert.equal(cspSource("http://localhost:4322", { keepPath: false }), "http://localhost:4322");
  assert.equal(cspSource("http://127.0.0.1:8080", { keepPath: false }), "http://127.0.0.1:8080");
  for (const bad of [
    "https://a.example;",
    "https://a.example; script-src *",
    "https://a.example 'unsafe-inline'",
    "https://a.example,https://b.example",
    "http://bucket.example", // plain http off loopback
    "javascript:alert(1)",
    "data:text/html,x",
    "*",
    "'self'",
    "https://user:pw@a.example",
    "https://a.example/?q=1",
    "https://a.example/#x",
    "a.example",
    "",
  ]) {
    assert.equal(cspSource(bad, { keepPath: true }), null, bad);
  }
});

test("docsBaseFrom: an invalid ONLYOFFICE_SERVER_URL falls back to the default document server", () => {
  assert.equal(docsBaseFrom(undefined), "https://docs.dosya.dev");
  assert.equal(docsBaseFrom("https://office.example/"), "https://office.example");
  assert.equal(docsBaseFrom("https://docs.example; script-src-elem * 'unsafe-inline'"), "https://docs.dosya.dev");
  assert.equal(
    docsApiScript(docsBaseFrom("https://docs.example; script-src-elem *")),
    "https://docs.dosya.dev/web-apps/apps/api/documents/api.js",
  );
});
