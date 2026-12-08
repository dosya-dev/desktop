// Pure pieces of scripts/publish-signed-windows.ts, kept apart so the
// hash, signature, verification-parsing and manifest logic is unit tested
// (scripts/lib/windows-publish.test.ts) without a token, a network or R2.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

/** The publisher the installer must be signed by: the CN of the SSL.com OV certificate. */
export const DEFAULT_PUBLISHER = "DOSYA PTY LTD";

/** electron-builder's artifactName for the NSIS target: "${productName}-${version}-${arch}.${ext}". */
export function expectedInstallerName(version: string): string {
  return `dosya-${version}-x64.exe`;
}

/** Strict X.Y.Z, the only shape the release script produces (see RELEASING.md). */
export function isReleaseVersion(v: string): boolean {
  return /^[0-9]+\.[0-9]+\.[0-9]+$/.test(v);
}

/** -1 / 0 / 1 for two X.Y.Z versions. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * SHA-512 (base64, the encoding latest.yml and the update signature use) and
 * size of the file AS IT IS NOW. Must be called on the signed installer:
 * Authenticode embeds the signature in the PE file, so every byte-level fact
 * about the unsigned build (CI's hash, its size) is wrong for the signed one.
 */
export function fileDigest(path: string): Promise<{ sha512: string; size: number }> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha512");
    let size = 0;
    createReadStream(path)
      .on("error", reject)
      .on("data", (chunk: string | Buffer) => {
        size += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
        hash.update(chunk);
      })
      .on("end", () => resolve({ sha512: hash.digest("base64"), size }));
  });
}

/** The CN out of a certificate subject, in either OpenSSL form ("/O=X/CN=Y") or RFC 2253/Windows form ("CN=Y, O=X"). */
export function commonName(subject: string): string | null {
  const m = /(?:^|[/,]\s*)CN\s*=\s*("([^"]*)"|[^/,\n]+)/.exec(subject);
  if (!m) return null;
  return (m[2] ?? m[1]).trim();
}

export interface AuthenticodeResult {
  ok: boolean;
  /** CN of the leaf (signer) certificate. */
  signerCN: string | null;
  /** An RFC 3161 / Authenticode countersignature was found. */
  timestamped: boolean;
  /** Why ok is false, for the error message. */
  problem?: string;
}

/**
 * Read `osslsigncode verify -in <exe>` output (macOS/Linux). Success needs
 * "Signature verification: ok" and the final "Succeeded" with no failure line;
 * the signer is the first Subject under "Signer's certificate".
 */
export function parseOsslsigncodeVerify(output: string, exitCode: number): AuthenticodeResult {
  const failed = /verification:\s*failed|^Failed\b|No signature found/im.test(output);
  const verified = /Signature verification:\s*ok/i.test(output) && /^Succeeded\s*$/m.test(output);
  const signerBlock = output.split(/Signer's certificate:/i)[1] ?? "";
  const subjectLine = /Subject\s*:\s*(.+)/.exec(signerBlock);
  const signerCN = subjectLine ? commonName(subjectLine[1]) : null;
  // osslsigncode 2.x: "The signature is timestamped: <date>" and
  // "Timestamp Server Signature verification: ok"; 1.7: "Timestamp time:".
  const timestamped =
    /The signature is timestamped|Timestamp time:|Timestamp Server Signature verification:\s*ok/i.test(output) &&
    !/Timestamp Server Signature verification:\s*failed/i.test(output);
  const ok = exitCode === 0 && verified && !failed;
  return {
    ok,
    signerCN,
    timestamped,
    ...(ok ? {} : { problem: failed ? "osslsigncode reported a failed verification" : "osslsigncode did not report a verified signature" }),
  };
}

/**
 * Read the JSON our PowerShell probe prints (Windows):
 * Get-AuthenticodeSignature -> { Status, Subject, Timestamped }.
 */
export function parsePowerShellSignature(json: string): AuthenticodeResult {
  let d: { Status?: unknown; Subject?: unknown; Timestamped?: unknown };
  try {
    d = JSON.parse(json);
  } catch {
    return { ok: false, signerCN: null, timestamped: false, problem: "could not read Get-AuthenticodeSignature output" };
  }
  const status = String(d.Status ?? "");
  const subject = typeof d.Subject === "string" ? d.Subject : "";
  const ok = status === "Valid";
  return {
    ok,
    signerCN: subject ? commonName(subject) : null,
    timestamped: d.Timestamped === true,
    ...(ok ? {} : { problem: `Authenticode status is ${status || "unknown"}, expected Valid` }),
  };
}

/** The PowerShell one-liner whose output parsePowerShellSignature reads. */
export function powerShellProbe(exePath: string): string {
  const literal = exePath.replace(/'/g, "''");
  return (
    `$s = Get-AuthenticodeSignature -LiteralPath '${literal}'; ` +
    `[pscustomobject]@{ Status = [string]$s.Status; Subject = [string]$s.SignerCertificate.Subject; ` +
    `Timestamped = [bool]$s.TimeStamperCertificate } | ConvertTo-Json -Compress`
  );
}

/** Every reason the signed installer must not be published, or [] when it may. */
export function authenticodeProblems(r: AuthenticodeResult, expectedPublisher: string, requireTimestamp: boolean): string[] {
  const problems: string[] = [];
  if (!r.ok) problems.push(r.problem ?? "the Authenticode signature did not verify");
  if (r.signerCN !== expectedPublisher) {
    problems.push(`signer CN is ${JSON.stringify(r.signerCN)}, expected ${JSON.stringify(expectedPublisher)}`);
  }
  if (requireTimestamp && !r.timestamped) {
    problems.push("the signature has no timestamp: it would stop verifying when the certificate expires (sign with -ts / /tr http://ts.ssl.com)");
  }
  return problems;
}

export type WindowsBuild = {
  key: string;
  fileName: string;
  size: number;
  sha512: string;
  signature: string | null;
  version: string;
};

/**
 * The `builds.windows` entry, in exactly the shape the release workflow's
 * update-manifest job writes for a CI-signed installer (key/fileName/size/
 * sha512/version/signature), so the API reads both the same way.
 */
export function windowsBuildEntry(input: {
  version: string;
  fileName: string;
  size: number;
  sha512: string;
  signature: string | null;
}): WindowsBuild {
  return {
    key: `desktop-builds/${input.version}/${input.fileName}`,
    fileName: input.fileName,
    size: input.size,
    sha512: input.sha512,
    version: input.version,
    signature: input.signature,
  };
}

type Manifest = {
  version?: string;
  builds?: { windows?: { version?: string } & Record<string, unknown> } & Record<string, unknown>;
} & Record<string, unknown>;

/**
 * `latest.json` with its Windows entry replaced by `entry`; everything else
 * (mac, Linux, channels, the top-level version) is left exactly as it is.
 * Refuses to move Windows backwards, or to replace the same version, unless
 * `force` - a client that already took version X never takes X again, so a
 * same-version republish only reaches people who had not updated yet.
 */
export function mergeWindowsBuild(manifest: Manifest, entry: WindowsBuild, opts: { force?: boolean } = {}): Manifest {
  if (!manifest || typeof manifest !== "object" || typeof manifest.version !== "string") {
    throw new Error("latest.json has no version: refusing to write a feed from scratch (run the release workflow first)");
  }
  const current = manifest.builds?.windows;
  const currentVersion = (current && typeof current.version === "string" ? current.version : null) ?? (current ? manifest.version : null);
  if (currentVersion && !opts.force) {
    const cmp = compareVersions(entry.version, currentVersion);
    if (cmp < 0) throw new Error(`the feed already offers Windows ${currentVersion}; refusing to go back to ${entry.version} (--force to override)`);
    if (cmp === 0) throw new Error(`the feed already offers Windows ${currentVersion}; re-publishing the same version needs --force`);
  }
  if (compareVersions(entry.version, manifest.version) > 0 && !opts.force) {
    throw new Error(`Windows ${entry.version} is newer than the release in latest.json (${manifest.version}); run the release workflow for it first`);
  }
  return { ...manifest, builds: { ...(manifest.builds ?? {}), windows: entry } };
}
