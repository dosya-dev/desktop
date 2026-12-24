import { test } from "node:test";
import assert from "node:assert/strict";
import { isNetworkErrorMessage, isOfflineError, OFFLINE_MESSAGE } from "./network-errors.ts";

// Re-audit: types.ts has declared an "offline" pair status since the
// beginning and nothing ever assigned it, because the poller's error handler
// only recognised session expiry and rate limits and dropped everything else.
// A machine with no network and no local changes therefore sat at "idle"
// showing "Synced" while the poller quietly backed off - the exact defect
// this status exists to describe.

test("connectivity failures are recognised by code and by message", () => {
  for (const m of [
    "fetch failed", "getaddrinfo ENOTFOUND api.dosya.dev", "connect ECONNREFUSED 127.0.0.1:443",
    "read ECONNRESET", "connect ETIMEDOUT", "connect EHOSTUNREACH", "connect ENETUNREACH",
    "socket hang up", "request timed out", "UND_ERR_CONNECT_TIMEOUT", "ERR_INTERNET_DISCONNECTED",
    "network error", "EAI_AGAIN api.dosya.dev",
  ]) {
    assert.equal(isNetworkErrorMessage(m), true, m);
  }
});

test("things that are NOT connectivity failures stay out of it", () => {
  for (const m of [
    "SESSION_EXPIRED", "RATE_LIMITED", "Upload failed: HTTP 500",
    "You don't have permission to do that", "EACCES: permission denied", null, undefined, "",
  ]) {
    assert.equal(isNetworkErrorMessage(m), false, String(m));
  }
});

test("isOfflineError reads an Error, a string or anything else safely", () => {
  assert.equal(isOfflineError(new Error("fetch failed")), true);
  assert.equal(isOfflineError("getaddrinfo ENOTFOUND api.dosya.dev"), true);
  assert.equal(isOfflineError(new Error("SESSION_EXPIRED")), false);
  assert.equal(isOfflineError({ message: "fetch failed" }), true);
  assert.equal(isOfflineError(null), false);
  assert.equal(isOfflineError(undefined), false);
  assert.equal(isOfflineError(42), false);
});

test("a name with several addresses, none of which answers, is a lost connection", () => {
  // What Node throws then: no message, only a code and one error per address.
  const each = [
    Object.assign(new Error("connect ECONNREFUSED ::1:443"), { code: "ECONNREFUSED" }),
    Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" }),
  ];
  assert.equal(isOfflineError(Object.assign(new AggregateError(each), { code: "ECONNREFUSED" })), true);
  assert.equal(isOfflineError(new AggregateError(each)), true);
  assert.equal(isOfflineError(Object.assign(new Error(""), { code: "ENETUNREACH" })), true);

  assert.equal(isOfflineError(new AggregateError([])), false);
  assert.equal(isOfflineError(new AggregateError([new Error("certificate has expired")])), false);
  assert.equal(isOfflineError(Object.assign(new Error(""), { code: "EACCES" })), false);
  assert.equal(isOfflineError(new Error("")), false);
});

test("a message decides alone: a file whose transfer broke off is no lost connection", () => {
  assert.equal(isOfflineError(Object.assign(new Error("aborted"), { code: "ECONNRESET" })), false);
  assert.equal(isOfflineError(Object.assign(new Error("Download failed: HTTP 500"), { code: "ECONNRESET" })), false);
});

test("the offline message tells the user what is true and what happens next", () => {
  assert.match(OFFLINE_MESSAGE, /connect/i);
  // No em dashes, and never a claim that everything is synced.
  assert.equal(OFFLINE_MESSAGE.includes("—"), false);
});

test("a transfer that ran out of time is looked at as a connection that may be gone", () => {
  assert.equal(isOfflineError(new Error("Download timed out")), true);
  assert.equal(isOfflineError(new Error("Upload timed out")), true);
  assert.equal(isOfflineError(new Error("Redirect timed out")), true);
});
