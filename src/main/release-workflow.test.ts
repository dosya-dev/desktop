import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The release workflow is the only place the store channel actually runs, so
 * the steps that cannot be exercised locally are pinned here instead. Plain
 * text assertions: parsing the YAML would prove the file is well-formed but
 * not that the one line that matters is still in the right step.
 */
const workflow = readFileSync(
  join(import.meta.dirname, "..", "..", "..", "..", ".github", "workflows", "desktop-release.yml"),
  "utf8",
);

/** The body of one `- name: X` step, up to the next step at the same indent. */
function step(name: string): string {
  const start = workflow.indexOf(`      - name: ${name}`);
  assert.notEqual(start, -1, `the workflow has no step named "${name}"`);
  const next = workflow.indexOf("\n      - name: ", start + 1);
  return workflow.slice(start, next === -1 ? undefined : next);
}

test("the store build verifies the bundle before it hands the .pkg on", () => {
  // electron-builder's own hook runs this too, but that hook is the thing most
  // likely to stop firing (it already did once: afterSign is never emitted for
  // the mas target). An explicit CLI call in the job is the check that cannot
  // be silently skipped by a packaging change.
  const build = step("Build and sign the Mac App Store package");
  assert.match(build, /node scripts\/verify-store-bundle-cli\.mjs "\$APP"/);
  // Before the signature check, so a bundle App Store Connect would reject
  // never reaches the upload step.
  assert.ok(
    build.indexOf("verify-store-bundle-cli.mjs") < build.indexOf("pkgutil --check-signature"),
    "the bundle check belongs before pkgutil, not after it",
  );
});

test("CFBundleVersion is set as one integer, not appended to the marketing version", () => {
  // Apple documents CFBundleVersion as up to three period-separated integers;
  // BUILD_NUMBER appended a fourth to X.Y.Z.
  const build = step("Build and sign the Mac App Store package");
  assert.match(build, /BUILD_VERSION_INPUT=\$\(\( GITHUB_RUN_NUMBER \* 100 \+ GITHUB_RUN_ATTEMPT \)\)/);
  assert.match(build, /-c\.buildVersion="\$BUILD_VERSION_INPUT"/);
  assert.doesNotMatch(build, /export BUILD_NUMBER=/);
});

test("the .pkg is kept even when the build failed after producing it", () => {
  const keep = step("Keep the .pkg as a workflow artifact");
  assert.match(keep, /if: "!cancelled\(\) && env\.SKIP_MAS != 'true'"/);
  assert.match(keep, /if-no-files-found: warn/);
});

test("the store job is time-bounded", () => {
  // fastlane waits for App Store Connect to process the build; without a bound
  // a stalled queue holds the manifest job for GitHub's six-hour default.
  const job = workflow.slice(workflow.indexOf("  build-mac-app-store:"), workflow.indexOf("  build-windows:"));
  assert.match(job, /^    timeout-minutes: 90$/m);
});

// Strix #2: the update channel's authorship checks live in the pipeline.
test("both direct-download builds refuse to ship updates clients enforcing signatures would reject", () => {
  const preflights = workflow.split("      - name: Update-signing preflight").length - 1;
  assert.equal(preflights, 2, "one preflight in build-windows and one in build-linux");
  assert.match(step("Update-signing preflight"), /sign-update\.ts --preflight/);
});

test("the Windows and Linux update artifacts are signed and the signature reaches latest.json", () => {
  const win = step("Upload Windows builds to R2");
  assert.match(win, /sign-update\.ts windows "\$\{\{ needs\.plan\.outputs\.version \}\}" \$EXE\.FullName/);
  assert.match(win, /`"signature`"/);
  const lin = step("Upload Linux builds to R2");
  assert.match(lin, /sign-update\.ts linux "\$\{\{ needs\.plan\.outputs\.version \}\}" "\$APPIMAGE"/);
  assert.match(lin, /signature:\$sig/);
  const manifest = step("Merge this run into latest.json");
  assert.match(manifest, /signature: \(\$w\.signature \/\/ null\)/);
  assert.match(manifest, /signature: \(\$l\.signature \/\/ null\)/);
});

test("a signed Windows build must carry a valid Authenticode signature and a publisherName", () => {
  const check = step("Verify Authenticode signature and update publisher");
  // Gated on the certificate: enforcing without one would break every update.
  assert.match(check, /if: \$\{\{ env\.P12_BASE64 != '' \}\}/);
  assert.match(check, /Get-AuthenticodeSignature/);
  assert.match(check, /\^publisherName:/);
  assert.ok(
    workflow.indexOf("- name: Package Windows NSIS installer") < workflow.indexOf("- name: Verify Authenticode signature and update publisher"),
    "the check runs after the installer is built",
  );
});

// The Windows certificate is on a YubiKey and signs by hand: without a CI
// certificate the unsigned installer must never reach the live feed.
test("without a CI certificate the Windows installer is staged, never published", () => {
  const keep = step("Keep the unsigned Windows installer for hand signing");
  assert.match(keep, /if: \$\{\{ env\.P12_BASE64 == '' \}\}/);
  assert.match(keep, /name: dosya-windows-unsigned-\$\{\{ needs\.plan\.outputs\.version \}\}/);
  assert.match(keep, /path: apps\/desktop\/release\/\*\.exe/);

  const upload = step("Upload Windows builds to R2");
  const gate = upload.indexOf("if (-not $env:P12_BASE64)");
  assert.notEqual(gate, -1, "the exe upload is gated on a CI certificate");
  // Both the exe upload and win-meta.json sit in the else branch, after the gate.
  assert.ok(upload.indexOf('aws s3 cp $EXE.FullName') > gate);
  assert.ok(upload.indexOf('aws s3 cp "$env:RUNNER_TEMP\\win-meta.json"') > gate);
  // The AppX still goes up either way (Store path is unchanged).
  assert.match(upload, /if \(\$APPX\)/);
});

test("the manifest keeps the current Windows entry, at its own version, when Windows was staged", () => {
  const manifest = step("Merge this run into latest.json");
  assert.match(manifest, /"\$WORK\/win-meta\.json"\s+--endpoint-url "\$R2_ENDPOINT" 2>\/dev\/null/);
  assert.match(manifest, /echo '\{\}' > "\$WORK\/win-meta\.json"; \}/);
  assert.match(manifest, /--slurpfile prev "\$WORK\/prev\.json"/);
  assert.match(manifest, /version: \(\$p\.builds\.windows\.version \/\/ \$p\.version\)/);
  // A CI-signed installer is pinned to this run's version.
  assert.match(manifest, /sha512: \$w\.sha512, version: \$ver \}/);
  assert.match(manifest, /del\(\.builds\.windows\)/);
});
