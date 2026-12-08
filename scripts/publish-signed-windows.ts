// Publish a Windows installer that was signed BY HAND (SSL.com OV certificate
// on a YubiKey) to the live desktop update feed.
//
// CI builds the installer but, with no certificate in CI, never publishes it
// (see the "Keep the unsigned Windows installer for hand signing" step in
// .github/workflows/desktop-release.yml). After signing it locally, run:
//
//   node scripts/publish-signed-windows.ts --exe dosya-3.2.0-x64.exe --version 3.2.0 \
//     --key-file ~/secure/dosya-update-signing.pem [--dry-run]
//
// It refuses to publish unless:
//   - the Authenticode signature verifies (osslsigncode verify on macOS/Linux,
//     Get-AuthenticodeSignature on Windows), carries a timestamp, and the
//     signer CN is the expected publisher (--publisher, default DOSYA PTY LTD)
//     and one of the publisherName values pinned in electron-builder.yml,
//     which installed clients enforce;
// then it recomputes SHA-512 and size from the SIGNED bytes (Authenticode
// rewrites the file, so CI's numbers are wrong for it), makes the Ed25519
// update signature over those bytes (Strix #2), uploads the exe to
// desktop-builds/<version>/ and replaces ONLY builds.windows in
// desktop-builds/latest.json - the same R2 objects and shape CI writes.
//
// Needs: aws CLI with the R2 keys in AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY
// (R2_BUCKET / R2_ENDPOINT default to the workflow's), osslsigncode on
// macOS/Linux. Full release-day steps: RELEASING.md, "Windows: sign by hand".
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { UPDATE_PUBLIC_KEY_SPKI_B64 } from "../src/main/update-public-key.ts";
import { loadSigningKey, signUpdateDigest } from "./lib/update-signing.ts";
import {
  DEFAULT_PUBLISHER,
  authenticodeProblems,
  expectedInstallerName,
  fileDigest,
  isReleaseVersion,
  mergeWindowsBuild,
  parseOsslsigncodeVerify,
  parsePowerShellSignature,
  pinProblem,
  pinnedPublisherNames,
  powerShellProbe,
  windowsBuildEntry,
  type AuthenticodeResult,
} from "./lib/windows-publish.ts";

const R2_BUCKET = process.env.R2_BUCKET || "dosyadev-production";
const R2_ENDPOINT = process.env.R2_ENDPOINT || "https://0b25394b353c95a526538e19706809e8.r2.cloudflarestorage.com";
const MANIFEST_KEY = "desktop-builds/latest.json";
const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

function die(msg: string): never {
  process.stderr.write(`\nerror: ${msg}\n`);
  process.exit(1);
}
const say = (msg: string) => process.stdout.write(`${msg}\n`);

// ── Arguments ───────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(name);
function opt(name: string): string | undefined {
  const i = argv.indexOf(name);
  if (i === -1) return undefined;
  const v = argv[i + 1];
  if (!v || v.startsWith("--")) die(`${name} needs a value`);
  return v;
}
if (flag("--help") || argv.length === 0) {
  say("usage: node scripts/publish-signed-windows.ts --exe <signed.exe> --version <X.Y.Z>");
  say("         [--key-file <ed25519.pem>] [--publisher \"DOSYA PTY LTD\"] [--ca-file <pem>]");
  say("         [--dry-run] [--force] [--allow-no-timestamp] [--allow-unsigned-update]");
  process.exit(argv.length === 0 ? 1 : 0);
}
const exePath = opt("--exe") ?? die("--exe is required");
const version = opt("--version") ?? die("--version is required");
const publisher = opt("--publisher") ?? DEFAULT_PUBLISHER;
const caFile = opt("--ca-file");
const dryRun = flag("--dry-run");
const force = flag("--force");

if (!isReleaseVersion(version)) die(`--version must be X.Y.Z, got ${JSON.stringify(version)}`);
if (!existsSync(exePath)) die(`${exePath} does not exist`);
const fileName = basename(exePath);
if (fileName !== expectedInstallerName(version)) {
  die(`expected the installer to be named ${expectedInstallerName(version)} (as CI builds it), got ${fileName}`);
}

// ── 1. Authenticode ─────────────────────────────────────────────────
function verifyAuthenticode(path: string): AuthenticodeResult {
  if (process.platform === "win32") {
    const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", powerShellProbe(path)], { encoding: "utf8" });
    if (r.error) die(`could not run PowerShell: ${r.error.message}`);
    return parsePowerShellSignature(r.stdout.trim());
  }
  const args = ["verify", "-in", path];
  if (caFile) args.push("-CAfile", caFile);
  const r = spawnSync("osslsigncode", args, { encoding: "utf8" });
  if (r.error) die(`could not run osslsigncode (brew install osslsigncode): ${r.error.message}`);
  const out = `${r.stdout}\n${r.stderr}`;
  const result = parseOsslsigncodeVerify(out, r.status ?? 1);
  if (!result.ok) process.stderr.write(out);
  return result;
}

say(`verifying the Authenticode signature of ${fileName} ...`);
const auth = verifyAuthenticode(exePath);
const problems = authenticodeProblems(auth, publisher, !flag("--allow-no-timestamp"));
// The publisher installed clients actually enforce (electron-builder.yml,
// PIN-PUBLISHER-NAME): a --publisher override must not get past it.
const pin = pinProblem(auth.signerCN, pinnedPublisherNames(readFileSync(new URL("../electron-builder.yml", import.meta.url), "utf8")));
if (pin) problems.push(pin);
if (problems.length > 0) die(`not publishing:\n  - ${problems.join("\n  - ")}`);
say(`  ok: signed by ${auth.signerCN}${auth.timestamped ? ", timestamped" : ""}`);

// ── 2. Facts about the SIGNED bytes ─────────────────────────────────
const { sha512, size } = await fileDigest(exePath);
say(`  sha512 ${sha512}`);
say(`  size   ${size}`);

// ── 3. Ed25519 update signature over the signed bytes ───────────────
function signingKeyPem(): string | null {
  const file = opt("--key-file") ?? process.env.DESKTOP_UPDATE_SIGNING_KEY_FILE;
  if (file) {
    const real = realpathSync(file);
    if (real === REPO_ROOT || real.startsWith(REPO_ROOT + sep)) die(`${file} is inside the repository; keep the signing key outside it`);
    return readFileSync(real, "utf8");
  }
  return process.env.DESKTOP_UPDATE_SIGNING_KEY || null;
}
let signature: string | null = null;
const pem = signingKeyPem();
if (pem) {
  const key = loadSigningKey(pem);
  if (key instanceof Error) die(key.message);
  try {
    signature = signUpdateDigest(key, "windows", version, sha512);
  } catch (err) {
    die((err as Error).message);
  }
  say(`  update signature ${signature}`);
} else if (UPDATE_PUBLIC_KEY_SPKI_B64 && !flag("--allow-unsigned-update")) {
  die("no update signing key (--key-file, DESKTOP_UPDATE_SIGNING_KEY_FILE or DESKTOP_UPDATE_SIGNING_KEY): clients that enforce update signatures would refuse this installer");
} else {
  say("  no update signing key given: publishing without an Ed25519 update signature");
}

// ── 4. Feed ─────────────────────────────────────────────────────────
function aws(args: string[], input?: string): string {
  const env = { ...process.env, AWS_DEFAULT_REGION: process.env.AWS_DEFAULT_REGION || "auto" };
  const r = spawnSync("aws", [...args, "--endpoint-url", R2_ENDPOINT], { encoding: "utf8", env, input });
  if (r.error) die(`could not run the aws CLI: ${r.error.message}`);
  if (r.status !== 0) die(`aws ${args.slice(0, 3).join(" ")} failed:\n${r.stderr}`);
  return r.stdout;
}
const haveCreds = Boolean(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY);
const entry = windowsBuildEntry({ version, fileName, size, sha512, signature });
const exeKey = entry.key;

if (!haveCreds) {
  if (!dryRun) die("AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY (the R2 keys) are not set");
  say("\n(dry run, no R2 credentials: the current latest.json was not read)");
  say(`builds.windows would become:\n${JSON.stringify(entry, null, 2)}`);
  process.exit(0);
}

const before = aws(["s3", "cp", `s3://${R2_BUCKET}/${MANIFEST_KEY}`, "-"]);
let manifest;
try {
  manifest = JSON.parse(before);
} catch {
  die(`${MANIFEST_KEY} is not valid JSON`);
}
let next;
try {
  next = mergeWindowsBuild(manifest, entry, { force });
} catch (err) {
  die((err as Error).message);
}
say(`\nlatest.json: version ${manifest.version}; Windows ${JSON.stringify(manifest.builds?.windows?.version ?? manifest.version)} -> ${version}`);
say(`builds.windows:\n${JSON.stringify(entry, null, 2)}`);

if (dryRun) {
  say("\ndry run: would now run");
  say(`  aws s3 cp ${exePath} s3://${R2_BUCKET}/${exeKey} --content-type application/octet-stream`);
  say(`  aws s3 cp <new latest.json> s3://${R2_BUCKET}/${MANIFEST_KEY} --content-type application/json`);
  process.exit(0);
}

const work = mkdtempSync(join(tmpdir(), "dosya-win-publish-"));
const backup = join(work, "latest.json.before");
writeFileSync(backup, before);

say(`\nuploading ${fileName} ...`);
aws(["s3", "cp", exePath, `s3://${R2_BUCKET}/${exeKey}`, "--content-type", "application/octet-stream"]);
const head = JSON.parse(aws(["s3api", "head-object", "--bucket", R2_BUCKET, "--key", exeKey]));
if (Number(head.ContentLength) !== size) die(`uploaded object is ${head.ContentLength} bytes, expected ${size}; latest.json NOT changed`);

// Nothing else may have rewritten the feed while we worked (a release run).
const again = aws(["s3", "cp", `s3://${R2_BUCKET}/${MANIFEST_KEY}`, "-"]);
if (again !== before) die("latest.json changed while publishing (a release run?); re-run the script. The exe is uploaded but NOT live.");

const nextPath = join(work, "latest.json");
writeFileSync(nextPath, JSON.stringify(next, null, 2) + "\n");
aws(["s3", "cp", nextPath, `s3://${R2_BUCKET}/${MANIFEST_KEY}`, "--content-type", "application/json"]);

say(`\npublished Windows ${version}. Previous latest.json saved at ${backup}`);
say("roll back with:");
say(`  aws s3 cp ${backup} s3://${R2_BUCKET}/${MANIFEST_KEY} --endpoint-url ${R2_ENDPOINT} --content-type application/json`);
say("the feed updates within ~5 minutes (API cache); check with:");
say("  curl -s https://api.dosya.dev/api/desktop/latest.yml");
