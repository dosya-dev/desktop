import { test } from "node:test";
import assert from "node:assert/strict";
import { createOAuthNonceGate, OAUTH_NONCE_TTL_MS } from "./oauth-nonce.ts";

test("accepts the matching state once", () => {
  const gate = createOAuthNonceGate();
  gate.begin("n1");
  assert.equal(gate.consume("n1"), true);
  assert.equal(gate.consume("n1"), false); // single use
});

test("rejects a callback when no login was started", () => {
  const gate = createOAuthNonceGate();
  assert.equal(gate.consume("n1"), false);
  assert.equal(gate.consume(null), false);
});

test("a wrong or missing state does not cancel the pending login", () => {
  const gate = createOAuthNonceGate();
  gate.begin("n1");
  assert.equal(gate.consume("attacker"), false);
  assert.equal(gate.consume(null), false);
  assert.equal(gate.consume(""), false);
  assert.equal(gate.consume("n1"), true);
});

test("a newer login replaces the older nonce", () => {
  const gate = createOAuthNonceGate();
  gate.begin("old");
  gate.begin("new");
  assert.equal(gate.consume("old"), false);
  assert.equal(gate.consume("new"), true);
});

test("a pending login lapses after the TTL", () => {
  let t = 1_000;
  const gate = createOAuthNonceGate({ now: () => t });
  gate.begin("n1");
  t += OAUTH_NONCE_TTL_MS + 1;
  assert.equal(gate.consume("n1"), false);
  t += 1;
  assert.equal(gate.consume("n1"), false); // cleared, not revived
});

test("a callback just inside the TTL is still accepted", () => {
  let t = 1_000;
  const gate = createOAuthNonceGate({ now: () => t });
  gate.begin("n1");
  t += OAUTH_NONCE_TTL_MS;
  assert.equal(gate.consume("n1"), true);
});
