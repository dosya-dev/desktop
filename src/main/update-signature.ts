/**
 * Authorship check for a downloaded Windows/Linux update, independent of the
 * update feed.
 *
 * Strix #2 (CWE-347): the only integrity check on a direct-download update
 * was the SHA-512 in latest*.yml - served by the same feed as the binary, so
 * whoever can answer for the feed (a leaked publish credential, write access
 * to the artifact prefix, a DNS/TLS compromise) publishes a matching digest
 * for their own installer, and it is installed silently on the next quit.
 * Windows Authenticode would close that, but the installer is unsigned today
 * (no certificate yet - see electron-builder.yml `win`) and electron-updater
 * skips the check when app-update.yml names no publisher. AppImage has no
 * installed signature to check at all.
 *
 * So the release pipeline signs, with an Ed25519 key that never leaves CI,
 *
 *   dosya-desktop-update-v1\n<platform>\n<version>\n<sha512 base64>\n
 *
 * and the feed carries that signature as `dosyaSignature`. Before an update
 * may install, the client hashes the file it actually downloaded and checks
 * the signature over THAT digest with the public key compiled into the app
 * (update-public-key.ts). The feed can no longer vouch for itself.
 *
 * Gated on the public key: with none compiled in, nothing changes. macOS is
 * never gated here - Squirrel.Mac already rejects a bundle whose code
 * signature does not satisfy the running app's designated requirement.
 *
 * No electron import, so node --test can load it.
 */
import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import { createReadStream } from "node:fs";

export const UPDATE_SIGNATURE_CONTEXT = "dosya-desktop-update-v1";

export type SignedPlatform = "windows" | "linux";

/** The platform name the release pipeline signs for, or null where this check does not apply. */
export function signedPlatformFor(platform: NodeJS.Platform): SignedPlatform | null {
  if (platform === "win32") return "windows";
  if (platform === "linux") return "linux";
  return null;
}

/** Whether a downloaded update must carry a valid signature before it may install. */
export function updateSignatureRequired(platform: NodeJS.Platform, publicKeySpkiB64: string): boolean {
  return publicKeySpkiB64.trim().length > 0 && signedPlatformFor(platform) !== null;
}

/** The exact bytes the release pipeline signs. Keep in step with .github/workflows/desktop-release.yml. */
export function updateSignatureMessage(platform: SignedPlatform, version: string, sha512B64: string): string {
  return `${UPDATE_SIGNATURE_CONTEXT}\n${platform}\n${version}\n${sha512B64}\n`;
}

function publicKeyFrom(spkiB64: string): KeyObject | null {
  try {
    const key = createPublicKey({ key: Buffer.from(spkiB64.trim(), "base64"), format: "der", type: "spki" });
    return key.asymmetricKeyType === "ed25519" ? key : null;
  } catch {
    return null;
  }
}

const SIGNATURE_B64 = /^[A-Za-z0-9+/]{86}==$/; // 64 bytes
const SHA512_B64 = /^[A-Za-z0-9+/]{86}==$/;
// The same shape electron-updater accepts for a version, minus anything that
// could smuggle a newline into the signed message.
const VERSION = /^[0-9A-Za-z.+-]{1,64}$/;

export type SignatureVerdict =
  | { ok: true }
  | { ok: false; reason: "no-key" | "unsupported-platform" | "missing-signature" | "malformed" | "bad-signature" };

/** Pure verification over an already computed digest. */
export function verifyUpdateSignature(input: {
  publicKeySpkiB64: string;
  platform: SignedPlatform;
  version: unknown;
  sha512B64: string;
  signatureB64: unknown;
}): SignatureVerdict {
  const key = publicKeyFrom(input.publicKeySpkiB64);
  if (!key) return { ok: false, reason: "no-key" };
  if (input.signatureB64 === undefined || input.signatureB64 === null || input.signatureB64 === "") {
    return { ok: false, reason: "missing-signature" };
  }
  if (typeof input.signatureB64 !== "string" || !SIGNATURE_B64.test(input.signatureB64)) return { ok: false, reason: "malformed" };
  if (typeof input.version !== "string" || !VERSION.test(input.version)) return { ok: false, reason: "malformed" };
  if (!SHA512_B64.test(input.sha512B64)) return { ok: false, reason: "malformed" };
  const message = Buffer.from(updateSignatureMessage(input.platform, input.version, input.sha512B64), "utf8");
  let good = false;
  try {
    good = verify(null, message, key, Buffer.from(input.signatureB64, "base64"));
  } catch {
    good = false;
  }
  return good ? { ok: true } : { ok: false, reason: "bad-signature" };
}

/** SHA-512 of a file, base64 (the encoding latest*.yml and the signature use). */
export function sha512FileB64(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha512");
    createReadStream(path)
      .on("error", reject)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest("base64")));
  });
}

/** Hash the file that was actually downloaded and verify the feed's signature over that digest. */
export async function verifyDownloadedUpdate(input: {
  publicKeySpkiB64: string;
  platform: NodeJS.Platform;
  version: unknown;
  filePath: string | undefined;
  signatureB64: unknown;
  hashFile?: (path: string) => Promise<string>;
}): Promise<SignatureVerdict> {
  const platform = signedPlatformFor(input.platform);
  if (!platform) return { ok: false, reason: "unsupported-platform" };
  if (!input.filePath) return { ok: false, reason: "malformed" };
  let sha512B64: string;
  try {
    sha512B64 = await (input.hashFile ?? sha512FileB64)(input.filePath);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  return verifyUpdateSignature({
    publicKeySpkiB64: input.publicKeySpkiB64,
    platform,
    version: input.version,
    sha512B64,
    signatureB64: input.signatureB64,
  });
}
