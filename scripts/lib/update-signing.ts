// The signing half of the desktop update signature (Strix #2), shared by
// scripts/sign-update.ts (CI) and scripts/publish-signed-windows.ts (the
// owner's machine, after hand-signing the Windows installer). The verifying
// half ships in the app: src/main/update-signature.ts.
import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { updateSignatureMessage, verifyUpdateSignature, type SignedPlatform } from "../../src/main/update-signature.ts";
import { UPDATE_PUBLIC_KEY_SPKI_B64 } from "../../src/main/update-public-key.ts";

/** The Ed25519 private key in `pem`, or an Error saying why it is not one. */
export function loadSigningKey(pem: string): KeyObject | Error {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    return new Error("the update signing key is not a PEM private key");
  }
  if (key.asymmetricKeyType !== "ed25519") return new Error("the update signing key must be an Ed25519 key");
  return key;
}

/**
 * Sign `sha512B64` (the digest of the FINAL bytes that will be published) for
 * `platform`/`version`. When `publicKeySpkiB64` is set (by default the key
 * compiled into the app), the signature is checked against it before it is
 * returned, so a signing key that does not match the shipped public key fails
 * here and not on every user's machine.
 */
export function signUpdateDigest(
  key: KeyObject,
  platform: SignedPlatform,
  version: string,
  sha512B64: string,
  publicKeySpkiB64: string = UPDATE_PUBLIC_KEY_SPKI_B64,
): string {
  const signatureB64 = sign(null, Buffer.from(updateSignatureMessage(platform, version, sha512B64)), key).toString("base64");
  if (publicKeySpkiB64) {
    const verdict = verifyUpdateSignature({ publicKeySpkiB64, platform, version, sha512B64, signatureB64 });
    if (!verdict.ok) {
      throw new Error(`signature does not verify against update-public-key.ts (${verdict.reason}): wrong signing key?`);
    }
  }
  return signatureB64;
}
