import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  sha512FileB64,
  signedPlatformFor,
  updateSignatureMessage,
  updateSignatureRequired,
  verifyDownloadedUpdate,
  verifyUpdateSignature,
} from "./update-signature.ts";
import { UPDATE_PUBLIC_KEY_SPKI_B64 } from "./update-public-key.ts";

/**
 * Strix #2 (CWE-347): a Windows/Linux update was authenticated only by the
 * SHA-512 the same feed served, so whoever controlled the feed shipped a
 * matching digest for their own binary and it installed on the next quit.
 */
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const PUB = publicKey.export({ format: "der", type: "spki" }).toString("base64");
const sha = (data: string) => createHash("sha512").update(data).digest("base64");
const signFor = (platform: "windows" | "linux", version: string, digest: string, key = privateKey) =>
  sign(null, Buffer.from(updateSignatureMessage(platform, version, digest)), key).toString("base64");

test("the PoC: a feed-supplied installer with a matching digest but no valid signature is refused", () => {
  const evil = sha("MZ-not-a-dosya-installer");
  // The attacker controls the feed, so the digest matches; there is no signature.
  assert.deepEqual(
    verifyUpdateSignature({ publicKeySpkiB64: PUB, platform: "windows", version: "9.9.9", sha512B64: evil, signatureB64: undefined }),
    { ok: false, reason: "missing-signature" },
  );
  // A signature made with some other key.
  const other = generateKeyPairSync("ed25519").privateKey;
  assert.deepEqual(
    verifyUpdateSignature({ publicKeySpkiB64: PUB, platform: "windows", version: "9.9.9", sha512B64: evil, signatureB64: signFor("windows", "9.9.9", evil, other) }),
    { ok: false, reason: "bad-signature" },
  );
});

test("a genuine signature verifies, and is bound to platform, version and digest", () => {
  const digest = sha("real installer");
  const sig = signFor("windows", "3.2.0", digest);
  assert.deepEqual(verifyUpdateSignature({ publicKeySpkiB64: PUB, platform: "windows", version: "3.2.0", sha512B64: digest, signatureB64: sig }), { ok: true });
  // Replayed onto another platform, version or file: refused.
  assert.equal(verifyUpdateSignature({ publicKeySpkiB64: PUB, platform: "linux", version: "3.2.0", sha512B64: digest, signatureB64: sig }).ok, false);
  assert.equal(verifyUpdateSignature({ publicKeySpkiB64: PUB, platform: "windows", version: "3.2.1", sha512B64: digest, signatureB64: sig }).ok, false);
  assert.equal(verifyUpdateSignature({ publicKeySpkiB64: PUB, platform: "windows", version: "3.2.0", sha512B64: sha("other"), signatureB64: sig }).ok, false);
});

test("malformed inputs fail closed", () => {
  const digest = sha("x");
  const sig = signFor("linux", "1.0.0", digest);
  assert.equal(verifyUpdateSignature({ publicKeySpkiB64: PUB, platform: "linux", version: "1.0.0\nx", sha512B64: digest, signatureB64: sig }).ok, false);
  assert.equal(verifyUpdateSignature({ publicKeySpkiB64: PUB, platform: "linux", version: 1, sha512B64: digest, signatureB64: sig }).ok, false);
  assert.equal(verifyUpdateSignature({ publicKeySpkiB64: PUB, platform: "linux", version: "1.0.0", sha512B64: digest, signatureB64: "abc" }).ok, false);
  assert.equal(verifyUpdateSignature({ publicKeySpkiB64: PUB, platform: "linux", version: "1.0.0", sha512B64: digest, signatureB64: { sig } }).ok, false);
  assert.deepEqual(verifyUpdateSignature({ publicKeySpkiB64: "", platform: "linux", version: "1.0.0", sha512B64: digest, signatureB64: sig }), { ok: false, reason: "no-key" });
  // An RSA/EC key in the slot is not accepted as the Ed25519 key.
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "der", type: "spki" }).toString("base64");
  assert.deepEqual(verifyUpdateSignature({ publicKeySpkiB64: ec, platform: "linux", version: "1.0.0", sha512B64: digest, signatureB64: sig }), { ok: false, reason: "no-key" });
});

test("verifyDownloadedUpdate hashes the DOWNLOADED file, not the feed's claim", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dosya-upd-"));
  const file = join(dir, "dosya-3.2.0.AppImage");
  writeFileSync(file, "genuine appimage bytes");
  const digest = await sha512FileB64(file);
  assert.equal(digest, sha("genuine appimage bytes"));
  const sig = signFor("linux", "3.2.0", digest);
  assert.deepEqual(await verifyDownloadedUpdate({ publicKeySpkiB64: PUB, platform: "linux", version: "3.2.0", filePath: file, signatureB64: sig }), { ok: true });
  // The file on disk was swapped after signing: refused.
  writeFileSync(file, "swapped");
  assert.deepEqual(await verifyDownloadedUpdate({ publicKeySpkiB64: PUB, platform: "linux", version: "3.2.0", filePath: file, signatureB64: sig }), { ok: false, reason: "bad-signature" });
  assert.equal((await verifyDownloadedUpdate({ publicKeySpkiB64: PUB, platform: "linux", version: "3.2.0", filePath: join(dir, "missing"), signatureB64: sig })).ok, false);
  assert.equal((await verifyDownloadedUpdate({ publicKeySpkiB64: PUB, platform: "darwin", version: "3.2.0", filePath: file, signatureB64: sig })).ok, false);
});

test("enforcement is gated on a compiled-in key and applies to Windows and Linux only", () => {
  assert.equal(updateSignatureRequired("win32", PUB), true);
  assert.equal(updateSignatureRequired("linux", PUB), true);
  assert.equal(updateSignatureRequired("darwin", PUB), false); // Squirrel.Mac checks the code signature
  assert.equal(updateSignatureRequired("win32", ""), false);
  assert.equal(updateSignatureRequired("win32", "  "), false);
  assert.equal(signedPlatformFor("win32"), "windows");
  assert.equal(signedPlatformFor("linux"), "linux");
  assert.equal(signedPlatformFor("darwin"), null);
});

test("the committed public key, when set, is a usable Ed25519 SPKI key", () => {
  if (!UPDATE_PUBLIC_KEY_SPKI_B64) return; // off until the owner provisions the key
  const r = verifyUpdateSignature({ publicKeySpkiB64: UPDATE_PUBLIC_KEY_SPKI_B64, platform: "linux", version: "1.0.0", sha512B64: sha("x"), signatureB64: signFor("linux", "1.0.0", sha("x")) });
  assert.notEqual(r.ok ? "ok" : r.reason, "no-key");
});

test("the signed message format is pinned (the release workflow builds the same bytes)", () => {
  assert.equal(updateSignatureMessage("windows", "3.2.0", "AAAA"), "dosya-desktop-update-v1\nwindows\n3.2.0\nAAAA\n");
});
