import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync, appendFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_PUBLISHER,
  authenticodeProblems,
  commonName,
  compareVersions,
  expectedInstallerName,
  fileDigest,
  mergeWindowsBuild,
  parseOsslsigncodeVerify,
  parsePowerShellSignature,
  pinProblem,
  pinnedPublisherNames,
  powerShellProbe,
  windowsBuildEntry,
} from "./windows-publish.ts";
import { loadSigningKey, signUpdateDigest } from "./update-signing.ts";
import { verifyDownloadedUpdate, verifyUpdateSignature } from "../../src/main/update-signature.ts";

/**
 * publish-signed-windows.ts: the Windows installer is signed by hand on a
 * YubiKey after CI built it. Authenticode rewrites the file, so every hash,
 * size and update signature must come from the SIGNED bytes.
 */

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const PUB = publicKey.export({ format: "der", type: "spki" }).toString("base64");
const PEM = privateKey.export({ format: "pem", type: "pkcs8" }).toString();

test("digest and size are taken from the file as it is after signing, not before", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dosya-winpub-"));
  const exe = join(dir, "dosya-3.2.0-x64.exe");
  writeFileSync(exe, "MZ unsigned installer");
  const unsigned = await fileDigest(exe);
  assert.equal(unsigned.size, 21);
  assert.equal(unsigned.sha512, createHash("sha512").update("MZ unsigned installer").digest("base64"));
  // Signing appends a certificate table: the bytes, size and hash all change.
  appendFileSync(exe, "<authenticode signature blob>");
  const signed = await fileDigest(exe);
  assert.notEqual(signed.sha512, unsigned.sha512);
  assert.equal(signed.size, 21 + "<authenticode signature blob>".length);
  assert.equal(signed.sha512, createHash("sha512").update("MZ unsigned installer<authenticode signature blob>").digest("base64"));
});

test("the update signature is made over the signed bytes and verifies in the app's own checker", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dosya-winpub-"));
  const exe = join(dir, "dosya-3.2.0-x64.exe");
  writeFileSync(exe, "MZ signed installer bytes");
  const { sha512 } = await fileDigest(exe);
  const key = loadSigningKey(PEM);
  assert.ok(!(key instanceof Error));
  const sig = signUpdateDigest(key, "windows", "3.2.0", sha512, PUB);
  // What the desktop client does after downloading it:
  assert.deepEqual(
    await verifyDownloadedUpdate({ publicKeySpkiB64: PUB, platform: "win32", version: "3.2.0", filePath: exe, signatureB64: sig }),
    { ok: true },
  );
  // A signature computed on the pre-signing bytes would be refused.
  const preSigning = createHash("sha512").update("MZ unsigned").digest("base64");
  const stale = signUpdateDigest(key, "windows", "3.2.0", preSigning, PUB);
  assert.equal(
    (await verifyDownloadedUpdate({ publicKeySpkiB64: PUB, platform: "win32", version: "3.2.0", filePath: exe, signatureB64: stale })).ok,
    false,
  );
});

test("signing refuses a key that does not match the shipped public key", () => {
  const other = loadSigningKey(generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString());
  assert.ok(!(other instanceof Error));
  assert.throws(() => signUpdateDigest(other, "windows", "3.2.0", createHash("sha512").update("x").digest("base64"), PUB), /does not verify/);
  // With no public key to check against, it still signs.
  const sig = signUpdateDigest(other, "windows", "3.2.0", createHash("sha512").update("x").digest("base64"), "");
  assert.equal(sig.length, 88);
  assert.ok(loadSigningKey("not a key") instanceof Error);
  assert.ok(loadSigningKey(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "pem", type: "pkcs8" }).toString()) instanceof Error);
});

test("the feed entry has the shape CI writes and its signature is bound to the entry's version", () => {
  const sha = createHash("sha512").update("x").digest("base64");
  const key = loadSigningKey(PEM) as Exclude<ReturnType<typeof loadSigningKey>, Error>;
  const sig = signUpdateDigest(key, "windows", "3.2.0", sha, PUB);
  const entry = windowsBuildEntry({ version: "3.2.0", fileName: "dosya-3.2.0-x64.exe", size: 7, sha512: sha, signature: sig });
  assert.deepEqual(entry, {
    key: "desktop-builds/3.2.0/dosya-3.2.0-x64.exe",
    fileName: "dosya-3.2.0-x64.exe",
    size: 7,
    sha512: sha,
    version: "3.2.0",
    signature: sig,
  });
  assert.deepEqual(
    verifyUpdateSignature({ publicKeySpkiB64: PUB, platform: "windows", version: entry.version, sha512B64: entry.sha512, signatureB64: entry.signature }),
    { ok: true },
  );
  assert.equal(expectedInstallerName("3.2.0"), "dosya-3.2.0-x64.exe");
});

const OSSL_OK = `Current PE checksum   : 0123ABCD
Calculated PE checksum: 0123ABCD

Signature Index: 0  (Primary Signature)
Message digest algorithm  : SHA256
Current message digest    : AA
Calculated message digest : AA

Signer's certificate:
\tSigner #0:
\t\tSubject: /C=AU/ST=New South Wales/O=DOSYA PTY LTD/CN=DOSYA PTY LTD
\t\tIssuer : /C=US/ST=Texas/L=Houston/O=SSL Corp/CN=SSL.com Code Signing Intermediate CA RSA R1
\t\tSerial : 01

The signature is timestamped: Dec  5 12:00:00 2026 GMT
Timestamp Verified by:
\t\tIssuer : /C=US/O=SSL Corp/CN=SSL.com Timestamping Unit 2024

Timestamp Server Signature verification: ok
Signature verification: ok

Number of verified signatures: 1
Succeeded
`;

test("osslsigncode: a verified, timestamped signature by the expected publisher passes", () => {
  const r = parseOsslsigncodeVerify(OSSL_OK, 0);
  assert.deepEqual(r, { ok: true, signerCN: "DOSYA PTY LTD", timestamped: true });
  assert.deepEqual(authenticodeProblems(r, "DOSYA PTY LTD", true), []);
});

test("osslsigncode: failure, wrong publisher and a missing timestamp are each refused", () => {
  const failed = OSSL_OK.replace("Signature verification: ok", "Signature verification: failed").replace("Succeeded", "Failed");
  assert.equal(parseOsslsigncodeVerify(failed, 1).ok, false);
  assert.equal(parseOsslsigncodeVerify("No signature found\nFailed\n", 1).ok, false);
  // Output says ok but the tool exited non-zero: refused.
  assert.equal(parseOsslsigncodeVerify(OSSL_OK, 1).ok, false);

  const other = parseOsslsigncodeVerify(OSSL_OK.replace("CN=DOSYA PTY LTD\n", "CN=Evil Corp\n"), 0);
  assert.equal(other.signerCN, "Evil Corp");
  assert.match(authenticodeProblems(other, "DOSYA PTY LTD", true).join(), /signer CN/);

  const noTs = OSSL_OK.replace(/The signature is timestamped.*\n/, "").replace("Timestamp Server Signature verification: ok\n", "");
  const r = parseOsslsigncodeVerify(noTs, 0);
  assert.equal(r.ok, true);
  assert.equal(r.timestamped, false);
  assert.match(authenticodeProblems(r, "DOSYA PTY LTD", true).join(), /no timestamp/);
  assert.deepEqual(authenticodeProblems(r, "DOSYA PTY LTD", false), []);
});

test("PowerShell Get-AuthenticodeSignature output", () => {
  const ok = parsePowerShellSignature('{"Status":"Valid","Subject":"CN=DOSYA PTY LTD, O=DOSYA PTY LTD, S=New South Wales, C=AU","Timestamped":true}');
  assert.deepEqual(ok, { ok: true, signerCN: "DOSYA PTY LTD", timestamped: true });
  const bad = parsePowerShellSignature('{"Status":"HashMismatch","Subject":"CN=DOSYA PTY LTD","Timestamped":true}');
  assert.equal(bad.ok, false);
  assert.match(bad.problem!, /HashMismatch/);
  assert.equal(parsePowerShellSignature('{"Status":"NotSigned","Subject":"","Timestamped":false}').signerCN, null);
  assert.equal(parsePowerShellSignature("garbage").ok, false);
  // The path is quoted as a PowerShell literal.
  assert.match(powerShellProbe("C:\\it's\\x.exe"), /-LiteralPath 'C:\\it''s\\x.exe'/);
});

test("commonName reads both subject notations", () => {
  assert.equal(commonName("/C=AU/O=DOSYA PTY LTD/CN=DOSYA PTY LTD"), "DOSYA PTY LTD");
  assert.equal(commonName("CN=DOSYA PTY LTD, O=DOSYA PTY LTD, C=AU"), "DOSYA PTY LTD");
  assert.equal(commonName('CN="DOSYA, PTY LTD", C=AU'), "DOSYA, PTY LTD");
  assert.equal(commonName("O=No CN Here"), null);
});

test("mergeWindowsBuild replaces only the Windows entry and never goes backwards", () => {
  const manifest = {
    version: "3.2.0",
    date: "2026-12-05",
    builds: {
      mac: { key: "m", fileName: "m.dmg", size: 1 },
      windows: { key: "desktop-builds/3.1.11/dosya-3.1.11-x64.exe", fileName: "dosya-3.1.11-x64.exe", size: 2, version: "3.1.11" },
      linux: { key: "l", fileName: "l.AppImage", size: 3 },
    },
    channels: { direct: { version: "3.2.0", date: "2026-12-05" } },
  };
  const entry = windowsBuildEntry({ version: "3.2.0", fileName: "dosya-3.2.0-x64.exe", size: 9, sha512: "s", signature: null });
  const next = mergeWindowsBuild(manifest, entry);
  assert.deepEqual(next.builds!.windows, entry);
  assert.deepEqual(next.builds!.mac, manifest.builds.mac);
  assert.deepEqual(next.builds!.linux, manifest.builds.linux);
  assert.equal(next.version, "3.2.0");
  assert.deepEqual(next.channels, manifest.channels);

  // Same version again, an older one, or one newer than the release: refused without --force.
  assert.throws(() => mergeWindowsBuild(next, entry), /same version needs --force/);
  assert.doesNotThrow(() => mergeWindowsBuild(next, entry, { force: true }));
  const older = windowsBuildEntry({ version: "3.1.10", fileName: "dosya-3.1.10-x64.exe", size: 1, sha512: "s", signature: null });
  assert.throws(() => mergeWindowsBuild(manifest, older), /refusing to go back/);
  const tooNew = windowsBuildEntry({ version: "3.3.0", fileName: "dosya-3.3.0-x64.exe", size: 1, sha512: "s", signature: null });
  assert.throws(() => mergeWindowsBuild(manifest, tooNew), /newer than the release/);
  // An entry without its own version counts as the manifest's.
  const legacy = { ...manifest, builds: { ...manifest.builds, windows: { key: "k", fileName: "f", size: 1 } } };
  assert.throws(() => mergeWindowsBuild(legacy, entry), /same version/);
  assert.throws(() => mergeWindowsBuild({} as never, entry), /no version/);
});

test("compareVersions", () => {
  assert.equal(compareVersions("3.1.11", "3.2.0"), -1);
  assert.equal(compareVersions("3.10.0", "3.9.9"), 1);
  assert.equal(compareVersions("3.2.0", "3.2.0"), 0);
});

// Bounty ct_4iEP: electron-updater skips the Authenticode check when
// app-update.yml has no publisherName, and electron-builder can only write one
// from electron-builder.yml (the certificate never reaches the build).
test("electron-builder.yml pins publisherName to the certificate CN the publish script requires", () => {
  const yml = readFileSync(new URL("../../electron-builder.yml", import.meta.url), "utf8");
  assert.deepEqual(pinnedPublisherNames(yml), [DEFAULT_PUBLISHER]);
  assert.equal(DEFAULT_PUBLISHER, "DOSYA PTY LTD");
  // Turning this off would also drop publisherName from app-update.yml.
  assert.match(yml, /^\s+verifyUpdateCodeSignature:\s*true\s*$/m);
});

test("pinnedPublisherNames reads the list and single forms, and ignores a commented pin", () => {
  assert.deepEqual(pinnedPublisherNames('win:\n  signtoolOptions:\n    publisherName:\n      - "A B"\n      - C\nappx:\n'), ["A B", "C"]);
  assert.deepEqual(pinnedPublisherNames('win:\n  signtoolOptions:\n    publisherName: "A B"\n'), ["A B"]);
  assert.equal(pinnedPublisherNames('win:\n  signtoolOptions:\n    # publisherName:\n    #   - "A B"\n'), null);
});

test("an installer whose signer the pin does not list is refused", () => {
  assert.equal(pinProblem("DOSYA PTY LTD", ["DOSYA PTY LTD"]), null);
  assert.equal(pinProblem("Anyone", null), null);
  assert.match(pinProblem("Other Pty Ltd", ["DOSYA PTY LTD"])!, /would refuse this update/);
  assert.match(pinProblem(null, ["DOSYA PTY LTD"])!, /publisherName/);
});
