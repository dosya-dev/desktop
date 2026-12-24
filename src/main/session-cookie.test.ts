import { test } from "node:test";
import assert from "node:assert/strict";

import {
  parseSessionCookieHeaders,
  parseChallengeCookieHeader,
  CHALLENGE_COOKIE,
  sessionCookieHeader,
  isSessionCookieName,
  isApiSessionCookie,
  HOST_SESSION_COOKIE,
  LEGACY_SESSION_COOKIE,
} from "./session-cookie.ts";
import { originAllowed } from "./trusted-origins.ts";

/**
 * Run with `npm run test:unit` - Node's own test runner, no Electron.
 *
 * The bug behind this split: `onHeadersReceived` decided whether a response was
 * allowed to set the session cookie with `details.url.startsWith(apiBase)`. A
 * page on the attacker-registered `api.dosya.dev.evil.example` satisfies that
 * prefix test, so its `Set-Cookie` was captured and written into the real
 * cookie store scoped to `https://api.dosya.dev` - session fixation.
 *
 * The cookie also gained a second name: the API issues `__Host-dosya_session`
 * in prod (host-only, untossable) and the plain `dosya_session` in dev. Desktop
 * must recognise and round-trip whichever it is given.
 */

const API = "https://api.dosya.dev";
const sc = (...values: string[]) => ({ "set-cookie": values });

// ── the gate that stops the reported bypass ───────────────────────

test("the API origin gate rejects hosts that merely start with the API base", () => {
  assert.equal(originAllowed("https://api.dosya.dev.evil.example/x", [API]), false);
  assert.equal(originAllowed("https://api.dosya.dev@evil.example/x", [API]), false);
  assert.equal(originAllowed("https://evil.example/x", [API]), false);
  assert.equal(originAllowed("https://api.dosya.dev/api/auth/google/callback", [API]), true);
});

// ── header parsing: legacy name ───────────────────────────────────

test("captures the legacy session cookie value", () => {
  assert.deepEqual(
    parseSessionCookieHeaders(sc("dosya_session=abc123; Path=/; HttpOnly; Secure; SameSite=None")),
    [{ action: "store", name: LEGACY_SESSION_COOKIE, value: "abc123", maxAgeSeconds: null }],
  );
});

test("treats an empty value as a logout that clears the cookie", () => {
  assert.deepEqual(parseSessionCookieHeaders(sc("dosya_session=; Path=/")), [
    { action: "clear", name: LEGACY_SESSION_COOKIE },
  ]);
});

test("preserves a value containing '=' padding", () => {
  assert.deepEqual(parseSessionCookieHeaders(sc("dosya_session=a=b=; Path=/")), [
    { action: "store", name: LEGACY_SESSION_COOKIE, value: "a=b=", maxAgeSeconds: null },
  ]);
});

test("finds the header whatever its capitalisation", () => {
  assert.deepEqual(parseSessionCookieHeaders({ "Set-Cookie": ["dosya_session=abc"] }), [
    { action: "store", name: LEGACY_SESSION_COOKIE, value: "abc", maxAgeSeconds: null },
  ]);
});

test("ignores other cookies on the same response", () => {
  assert.deepEqual(parseSessionCookieHeaders(sc("csrf=zzz; Path=/", "dosya_session=abc", "theme=dark")), [
    { action: "store", name: LEGACY_SESSION_COOKIE, value: "abc", maxAgeSeconds: null },
  ]);
});

test("does not confuse a differently named cookie with the session cookie", () => {
  assert.deepEqual(parseSessionCookieHeaders(sc("dosya_session_backup=abc")), []);
});

test("returns nothing when the response sets no cookies", () => {
  assert.deepEqual(parseSessionCookieHeaders({}), []);
  assert.deepEqual(parseSessionCookieHeaders(undefined), []);
});

// ── header parsing: __Host- name ──────────────────────────────────

test("captures the __Host- session cookie, reporting its name", () => {
  assert.deepEqual(
    parseSessionCookieHeaders(sc("__Host-dosya_session=xyz; Path=/; HttpOnly; Secure; SameSite=None")),
    [{ action: "store", name: HOST_SESSION_COOKIE, value: "xyz", maxAgeSeconds: null }],
  );
});

test("does NOT misread __Host-dosya_session (which contains 'dosya_session=') as the legacy name", () => {
  const [update] = parseSessionCookieHeaders(sc("__Host-dosya_session=xyz; Path=/"));
  assert.equal(update.name, HOST_SESSION_COOKIE);
  assert.equal(update.action === "store" && update.value, "xyz");
});

test("clears the __Host- cookie on an empty value", () => {
  assert.deepEqual(parseSessionCookieHeaders(sc("__Host-dosya_session=; Path=/")), [
    { action: "clear", name: HOST_SESSION_COOKIE },
  ]);
});

// ── sending: pick the right cookie ────────────────────────────────

test("sessionCookieHeader prefers the untossable __Host- cookie", () => {
  assert.equal(
    sessionCookieHeader([
      { name: LEGACY_SESSION_COOKIE, value: "legacy" },
      { name: HOST_SESSION_COOKIE, value: "host" },
    ]),
    "__Host-dosya_session=host",
  );
});

test("sessionCookieHeader falls back to the legacy cookie", () => {
  assert.equal(
    sessionCookieHeader([{ name: LEGACY_SESSION_COOKIE, value: "legacy" }]),
    "dosya_session=legacy",
  );
});

test("sessionCookieHeader returns null when neither name is held", () => {
  assert.equal(sessionCookieHeader([{ name: "theme", value: "dark" }]), null);
  assert.equal(sessionCookieHeader([]), null);
});

test("isSessionCookieName recognises both names and nothing else", () => {
  assert.equal(isSessionCookieName(HOST_SESSION_COOKIE), true);
  assert.equal(isSessionCookieName(LEGACY_SESSION_COOKIE), true);
  assert.equal(isSessionCookieName("dosya_session_backup"), false);
  assert.equal(isSessionCookieName("csrf"), false);
});

// The 2FA challenge cookie meets the same cross-site drop as the session one:
// unstored, /api/auth/2fa/verify answered "No 2FA challenge found" and every
// account with 2FA was locked out of password sign-in on desktop.
test("captures the 2FA challenge cookie with its lifetime", () => {
  const got = parseChallengeCookieHeader({
    "set-cookie": [`${CHALLENGE_COOKIE}=abc123; Path=/; HttpOnly; SameSite=Lax; Max-Age=300; Secure`],
  });
  assert.deepEqual(got, { action: "store", value: "abc123", maxAgeSeconds: 300 });
});

test("an empty or Max-Age=0 challenge cookie clears it", () => {
  assert.deepEqual(
    parseChallengeCookieHeader({ "Set-Cookie": [`${CHALLENGE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`] }),
    { action: "clear" },
  );
});

test("no challenge cookie on the response means nothing to do", () => {
  assert.equal(parseChallengeCookieHeader({ "set-cookie": ["dosya_session=x; Path=/"] }), null);
  assert.equal(parseChallengeCookieHeader(undefined), null);
});

// Strix #17 (CWE-384): the cookies.on("changed") listener copied ANY cookie
// named like the session onto the API origin. The framed ONLYOFFICE server
// sets `dosya_session=ATTACKER; SameSite=None; Secure` for its own host, the
// listener re-wrote it against apiBase, and the desktop was now signed in to
// the attacker's account. Only the API host's own cookie may be re-written.
test("isApiSessionCookie: a session cookie from another host is not the API's (fixation PoC shape)", () => {
  // The PoC: set from the framed document server for its own host.
  assert.equal(isApiSessionCookie({ name: LEGACY_SESSION_COOKIE, domain: "docs.dosya.dev" }, API), false);
  assert.equal(isApiSessionCookie({ name: HOST_SESSION_COOKIE, domain: "localhost" }, API), false);
  // A look-alike host and a parent-domain toss are refused too.
  assert.equal(isApiSessionCookie({ name: LEGACY_SESSION_COOKIE, domain: "api.dosya.dev.evil.example" }, API), false);
  assert.equal(isApiSessionCookie({ name: LEGACY_SESSION_COOKIE, domain: ".dosya.dev" }, API), false);
  assert.equal(isApiSessionCookie({ name: LEGACY_SESSION_COOKIE, domain: "" }, API), false);
  assert.equal(isApiSessionCookie({ name: LEGACY_SESSION_COOKIE }, API), false);
});

test("isApiSessionCookie: the API host's own cookie still counts", () => {
  assert.equal(isApiSessionCookie({ name: HOST_SESSION_COOKIE, domain: "api.dosya.dev" }, API), true);
  assert.equal(isApiSessionCookie({ name: LEGACY_SESSION_COOKIE, domain: ".api.dosya.dev" }, API), true);
  assert.equal(isApiSessionCookie({ name: LEGACY_SESSION_COOKIE, domain: "API.dosya.dev" }, API), true);
  // Dev: http://localhost:4322 stores the cookie under "localhost".
  assert.equal(isApiSessionCookie({ name: LEGACY_SESSION_COOKIE, domain: "localhost" }, "http://localhost:4322"), true);
  // Name still matters.
  assert.equal(isApiSessionCookie({ name: "theme", domain: "api.dosya.dev" }, API), false);
  assert.equal(isApiSessionCookie({ name: HOST_SESSION_COOKIE, domain: "api.dosya.dev" }, "not a url"), false);
});

test("sessionCookieHeader with apiBase ignores another host's session cookie", () => {
  const store = [
    { name: LEGACY_SESSION_COOKIE, value: "attacker", domain: ".dosya.dev" },
    { name: LEGACY_SESSION_COOKIE, value: "mine", domain: "api.dosya.dev" },
  ];
  assert.equal(sessionCookieHeader(store, API), "dosya_session=mine");
  assert.equal(sessionCookieHeader([store[0]], API), null);
});

test("keeps how long the API lets the session live, and drops one that is over", () => {
  assert.deepEqual(parseSessionCookieHeaders(sc("__Host-dosya_session=xyz; Path=/; max-age=3600; Secure")), [
    { action: "store", name: HOST_SESSION_COOKIE, value: "xyz", maxAgeSeconds: 3600 },
  ]);
  assert.deepEqual(parseSessionCookieHeaders(sc("__Host-dosya_session=xyz; Path=/; Max-Age=0")), [
    { action: "clear", name: HOST_SESSION_COOKIE },
  ]);
});
