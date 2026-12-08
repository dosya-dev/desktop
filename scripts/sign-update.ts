// Sign a Windows/Linux update artifact for the desktop auto-updater (Strix #2).
//
//   node scripts/sign-update.ts --preflight
//       Fails when the app enforces update signatures (src/main/update-public-key.ts
//       is set) but this run has no DESKTOP_UPDATE_SIGNING_KEY: such a release
//       would be refused by every client that already has the key.
//
//   node scripts/sign-update.ts <windows|linux> <version> <file>
//       Prints the base64 Ed25519 signature over
//       dosya-desktop-update-v1\n<platform>\n<version>\n<sha512 of file>\n
//       (the exact bytes src/main/update-signature.ts verifies), made with the
//       PEM private key in DESKTOP_UPDATE_SIGNING_KEY. When the public key is
//       committed, the signature is verified against it before printing, so a
//       CI key that does not match the shipped key fails the release here and
//       not on every user's machine.
//
// Runs on Node's own TypeScript support (as `npm run test:unit` does); no deps.
import { sha512FileB64, type SignedPlatform } from "../src/main/update-signature.ts";
import { UPDATE_PUBLIC_KEY_SPKI_B64 } from "../src/main/update-public-key.ts";
import { loadSigningKey, signUpdateDigest } from "./lib/update-signing.ts";

const fail = (msg: string): never => {
  process.stderr.write(`::error::${msg}\n`);
  process.exit(1);
};

const keyPem = process.env.DESKTOP_UPDATE_SIGNING_KEY ?? "";
const args = process.argv.slice(2);

if (args[0] === "--preflight") {
  if (UPDATE_PUBLIC_KEY_SPKI_B64 && !keyPem) {
    fail("update-public-key.ts is set but DESKTOP_UPDATE_SIGNING_KEY is not: clients would refuse this release's updates");
  }
  if (!UPDATE_PUBLIC_KEY_SPKI_B64) {
    process.stdout.write(
      "::warning title=Unsigned desktop update::update-public-key.ts is empty - Windows/Linux clients do not verify update signatures yet (Strix #2)\n",
    );
  }
  process.exit(0);
}

const [platform, version, file] = args;
if ((platform !== "windows" && platform !== "linux") || !version || !file) {
  fail("usage: sign-update.ts <windows|linux> <version> <file>  |  --preflight");
}
if (!keyPem) fail("DESKTOP_UPDATE_SIGNING_KEY is not set");

const key = loadSigningKey(keyPem);
if (key instanceof Error) fail(`DESKTOP_UPDATE_SIGNING_KEY: ${key.message}`);

const sha512B64 = await sha512FileB64(file);
let signatureB64 = "";
try {
  signatureB64 = signUpdateDigest(key as Exclude<typeof key, Error>, platform as SignedPlatform, version, sha512B64);
} catch (err) {
  fail((err as Error).message);
}

process.stdout.write(signatureB64);
