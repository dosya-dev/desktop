/**
 * Pure parts of the sparse identity package registration (identity.ts), so
 * they are tested on any OS.
 */

/** Must equal native/windows/DosyaShell/package/AppxManifest.xml (a test reads it). */
export const IDENTITY_NAME = "dosya.dev.Shell";
export const IDENTITY_VERSION = "1.0.0.0";
/** The signer the app accepts for the identity package, as the update pin does. */
export const IDENTITY_PUBLISHER_CN = "DOSYA PTY LTD";
/**
 * The package's app (Application Id "dosya") as Windows names it: Name, "_",
 * the publisher id Windows derives from the manifest's full Publisher string
 * (z25we03zzys24, as registered in CI with that exact string), "!dosya".
 * Changes only if the manifest's Name or Publisher changes.
 */
export const IDENTITY_AUMID = "dosya.dev.Shell_z25we03zzys24!dosya";

/** "10.0.22631" -> 22631; 0 when unknown. */
export function windowsBuild(release: string): number {
  const m = /^\d+\.\d+\.(\d+)/.exec(release);
  return m ? Number(m[1]) : 0;
}

/** Sparse packages with external content: Windows 10 2004 and later. */
export function supportsIdentity(build: number): boolean {
  return build >= 19041;
}

/** The top-level Windows 11 menu; below this the classic verbs are the menu. */
export function hasModernMenu(build: number): boolean {
  return build >= 22000;
}

const psQuote = (s: string): string => `'${s.replace(/'/g, "''")}'`;

/**
 * PowerShell that makes sure this install's identity package is registered.
 * Prints one word: unsigned | present | registered.
 * - Refuses anything not validly signed by IDENTITY_PUBLISHER_CN: a CI or
 *   tampered package never registers.
 * - `relocate`: the app now lives elsewhere than when it last registered, so
 *   the package (whose external location is fixed at registration) is replaced.
 */
export function identityScript(opts: { msix: string; installDir: string; relocate: boolean }): string {
  const cn = IDENTITY_PUBLISHER_CN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [
    "$ErrorActionPreference = 'Stop'",
    `$sig = Get-AuthenticodeSignature -LiteralPath ${psQuote(opts.msix)}`,
    `if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch '(^|,\\s*)CN=${cn}(,|$)') { 'unsigned'; exit 0 }`,
    `$p = Get-AppxPackage -Name ${psQuote(IDENTITY_NAME)}`,
    `if ($p -and -not $${opts.relocate ? "true" : "false"} -and [version]$p.Version -ge [version]${psQuote(IDENTITY_VERSION)}) { 'present'; exit 0 }`,
    "if ($p) { Remove-AppxPackage -Package $p.PackageFullName }",
    `Add-AppxPackage -Path ${psQuote(opts.msix)} -ExternalLocation ${psQuote(opts.installDir)}`,
    "'registered'",
  ].join("\n");
}

export function removeIdentityScript(): string {
  return `Get-AppxPackage -Name ${psQuote(IDENTITY_NAME)} | Remove-AppxPackage`;
}
