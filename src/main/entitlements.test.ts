import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { stripXmlComments } from "../../scripts/build-file-provider.mjs";

/**
 * The extension authenticates by reading a keychain item the app wrote, and the
 * group name is the only thing that makes those the same item. It is declared
 * once, in Session.swift, and everything else is checked AGAINST that rather
 * than restating it: a test that repeats a constant cannot notice the constant
 * is wrong, which is exactly how the first version of these files shipped a
 * group the Swift could never match.
 */
const desktop = join(import.meta.dirname, "..", "..");
const read = (p: string) => readFileSync(join(desktop, p), "utf8");

/** `s` as a literal inside a RegExp: every metacharacter escaped, not just the dots. */
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The suffix Session.swift's resolvedAccessGroup() looks for. */
function accessGroupSuffix(): string {
  const swift = read("native/macos/DosyaFileProvider/Sources/DosyaFileProviderCore/Session.swift");
  const match = swift.match(/accessGroupSuffix\s*=\s*"([^"]+)"/);
  assert.ok(match, "Session.swift no longer declares accessGroupSuffix");
  return match[1];
}

function entitlementArray(plist: string, key: string): string[] {
  const match = plist.match(new RegExp(`<key>${key}</key>\\s*<array>([\\s\\S]*?)</array>`));
  if (!match) return [];
  return [...match[1].matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]);
}

test("the extension is entitled to the group the Swift resolves", () => {
  const groups = entitlementArray(read("build/entitlements.fileprovider.plist"), "keychain-access-groups");
  assert.equal(groups.length, 1);
  assert.equal(
    groups[0],
    `__TEAM_ID__.${accessGroupSuffix()}`,
    "resolvedAccessGroup() matches only a group ending in the Swift's suffix",
  );
});

test("no Xcode build variable survives into anything codesign reads", () => {
  // `codesign --entitlements` performs no substitution, so a $(…) here would be
  // written into the signature verbatim and grant nothing.
  for (const path of [
    "build/entitlements.fileprovider.plist",
    "build/entitlements.mac.plist",
    "native/macos/DosyaFileProvider/AppExtension/Info.plist",
  ]) {
    // Comments are stripped first: the templates explain in prose why
    // $(AppIdentifierPrefix) is NOT used, and that sentence is not a value.
    const withoutComments = stripXmlComments(read(path));
    assert.doesNotMatch(withoutComments, /\$\([A-Za-z]/, `${path} still carries an Xcode variable`);
  }
});

test("the app does not carry the keychain entitlement until a profile exists", () => {
  // keychain-access-groups is authorization-gated: signed without a
  // provisioning profile that grants it, the process is killed at launch. It
  // lands together with mac.provisioningProfile, not before.
  const app = read("build/entitlements.mac.plist");
  const hasEntitlement = entitlementArray(app, "keychain-access-groups").length > 0;
  const hasProfile = /provisioningProfile/.test(read("electron-builder.yml"));
  assert.equal(
    hasEntitlement,
    hasProfile,
    hasEntitlement
      ? "the app claims a keychain group with no provisioning profile configured; it will be killed at launch"
      : "a provisioning profile is configured, so the app should now claim the keychain group too",
  );
});

test("the app's keychain group is the one Session.swift looks for", () => {
  // The app plist must hardcode the full group, team prefix included, because
  // codesign substitutes nothing. So this is the one side that cannot be
  // generated from the Swift, and the one side a rename in Session.swift would
  // leave behind: the extension would follow through __TEAM_ID__ while the app
  // kept writing to the old group, the two would address different keychain
  // items, and every other test here would still pass.
  const groups = entitlementArray(read("build/entitlements.mac.plist"), "keychain-access-groups");
  assert.equal(groups.length, 1, "one group, or the app and the extension can disagree about which");
  const [prefix, ...rest] = groups[0].split(".");
  assert.match(prefix, /^[A-Z0-9]{10}$/, "the app's group must carry a literal team prefix");
  assert.equal(rest.join("."), accessGroupSuffix());
});

/**
 * The entitlements a provisioning profile grants, read the way codesign reads
 * them: the profile is a CMS blob around a plist. macOS only, because
 * `security` is; elsewhere the test is skipped rather than guessed.
 */
function profileEntitlements(profile: string): string | null {
  if (process.platform !== "darwin") return null;
  try {
    return execFileSync("security", ["cms", "-D", "-i", join(desktop, profile)], { encoding: "utf8" });
  } catch {
    return null;
  }
}

/** The addon only offers the sheet when the process holds this key. */
function appleSignInEntitlementKey(): string {
  const swift = read("native/macos/DosyaFileProvider/Sources/DosyaFileProviderAddon/AppleSignIn.swift");
  const match = swift.match(/static let entitlement\s*=\s*"([^"]+)"/);
  assert.ok(match, "AppleSignIn.swift no longer declares the entitlement it checks");
  return match[1];
}

test("the store app claims Sign in with Apple, under the key the addon checks", () => {
  // The MAS build is the one App Review refused for finishing Sign in with
  // Apple in the browser; the sheet needs this entitlement or it fails with
  // "unknown" and the renderer falls back to exactly that browser flow.
  const key = appleSignInEntitlementKey();
  assert.deepEqual(entitlementArray(read("build/entitlements.mas.plist"), key), ["Default"]);
});

test("the store profile grants Sign in with Apple, or the entitlement would kill the app at launch", (t) => {
  // Authorization-gated, like keychain-access-groups: an entitlement the
  // embedded profile does not grant is not a missing feature but a launch
  // failure. Regenerating the profile is a portal step (App ID capability
  // "Sign in with Apple", then a new Mac App Store profile), so this test
  // is what says it has been done.
  const granted = profileEntitlements("build/mas.provisionprofile");
  if (granted === null) {
    t.skip("needs macOS and the security tool");
    return;
  }
  const key = appleSignInEntitlementKey();
  const claims = entitlementArray(read("build/entitlements.mas.plist"), key).length > 0;
  const grants = granted.includes(`<key>${key}</key>`);
  assert.equal(
    grants,
    claims,
    claims
      ? `build/entitlements.mas.plist claims ${key} but build/mas.provisionprofile does not grant it: enable Sign in with Apple on the dev.dosya.mac App ID and regenerate the Mac App Store profile`
      : `build/mas.provisionprofile grants ${key}; the store build should claim it`,
  );
});

test("the direct-download app does not claim Sign in with Apple until its profile grants it", (t) => {
  // The Developer ID build has its own App ID (dev.dosya.desktop) and its
  // own profile. Claiming the entitlement there without the grant would kill
  // that build too; without the claim the addon reports the sheet
  // unavailable and the browser flow is used, which Apple allows outside the
  // store. Once the profile grants it, the claim (and the API's accepted
  // audiences, APPLE_DESKTOP_BUNDLE_IDS) can follow.
  const key = appleSignInEntitlementKey();
  const claims = entitlementArray(read("build/entitlements.mac.plist"), key).length > 0;
  const granted = profileEntitlements("build/embedded.provisionprofile");
  if (granted === null) {
    t.skip("needs macOS and the security tool");
    return;
  }
  assert.equal(claims, granted.includes(`<key>${key}</key>`));
});

test("the app keeps the entitlements it already had", () => {
  const app = read("build/entitlements.mac.plist");
  for (const key of [
    "com.apple.security.cs.allow-jit",
    "com.apple.security.network.client",
    "com.apple.security.files.user-selected.read-write",
  ]) {
    assert.match(app, new RegExp(escapeRegExp(key)), `${key} was dropped`);
  }
});

test("the extension may reach the network", () => {
  assert.match(read("build/entitlements.fileprovider.plist"), /com\.apple\.security\.network\.client/);
});

test("the extension's floor is not above the app's", () => {
  // A higher floor means the extension silently never loads on a Mac where the
  // app runs fine, with nothing on screen to explain it.
  const appex = read("native/macos/DosyaFileProvider/AppExtension/Info.plist");
  const floor = appex.match(/<key>LSMinimumSystemVersion<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
  assert.equal(floor, "12.0", "must match the app's LSMinimumSystemVersion");
});

test("the packaging hook is still wired in", () => {
  // Without this line the app packages cleanly with no extension inside, and
  // every other test here still passes.
  assert.match(read("electron-builder.yml"), /^afterPack:\s*scripts\/afterPack\.mjs$/m);
});

test("the release workflow supplies both provisioning profiles", () => {
  // Neither profile is in git: they authorize restricted entitlements and this
  // app is published to a public mirror. That makes CI the only place they can
  // come from, and a workflow that forgets one fails at signing after the build,
  // which on a tag is a wasted release rather than a red check.
  const workflow = readFileSync(
    join(desktop, "..", "..", ".github", "workflows", "desktop-release.yml"),
    "utf8",
  );
  for (const profile of ["build/embedded.provisionprofile", "build/fileprovider.provisionprofile"]) {
    assert.ok(
      workflow.includes(profile),
      `${profile} is required to sign but nothing in the release workflow writes it`,
    );
  }
  // The app's own profile is named in electron-builder.yml; the extension's is
  // named in scripts/afterPack.mjs. Both must be the paths CI writes.
  assert.match(read("electron-builder.yml"), /provisioningProfile:\s*build\/embedded\.provisionprofile/);
  assert.match(read("scripts/afterPack.mjs"), /"fileprovider\.provisionprofile"/);
});

test("the release checks the certificate before it builds", () => {
  // `base64 -i missing-file | gh secret set X` sets X to an EMPTY string: base64
  // fails, prints nothing, and gh stores the nothing. That happened to
  // MAC_CERTIFICATE_P12 on 2026-09-30, and an empty certificate secret is
  // otherwise only discovered by a failed signing step half an hour into a
  // release. This Mac also holds two other certificates whose common name is the
  // same organisation, so "a certificate imported" is not the same as "the right
  // certificate imported".
  const workflow = readFileSync(
    join(desktop, "..", "..", ".github", "workflows", "desktop-release.yml"),
    "utf8",
  );
  assert.match(workflow, /MAC_CERTIFICATE_P12 is empty|P12_BASE64:-\}" \]/);
  // The expected identity is read from electron-builder.yml rather than repeated
  // in the workflow, so a change to one cannot silently disagree with the other.
  assert.match(workflow, /electron-builder\.yml[\s\S]{0,400}find-identity/);
});

test("no entitlements file that codesign reads carries an XML comment", () => {
  // codesign hands entitlements to AMFI, whose parser rejects comments outright:
  // "Failed to parse entitlements: AMFIUnserializeXML: syntax error near line 7".
  // The app's plist goes to codesign verbatim, so it must be clean. The
  // extension's is a template whose comments are stripped when it is
  // materialised, so it may keep them.
  assert.doesNotMatch(read("build/entitlements.mac.plist"), /<!--/);
});

test("the extension is sandboxed", () => {
  // extensionKit refuses to spawn an unsandboxed app extension: fileproviderd
  // logs `Error Domain=com.apple.extensionKit.errorDomain Code=16 "Extension
  // must have com.apple.security.app-sandbox entitlement."`, Finder shows
  // "dosya encountered an error", and nothing on screen names the cause. Seen
  // on the first approved build, 2026-10-02. The sandbox is not a restricted
  // entitlement, so the profile needs no change.
  const plist = stripXmlComments(read("build/entitlements.fileprovider.plist"));
  assert.match(
    plist,
    /<key>com\.apple\.security\.app-sandbox<\/key>\s*<true\/>/,
    "the extension must claim com.apple.security.app-sandbox or macOS will not launch it",
  );
});

import { STORE_APP_BUNDLE_ID, STORE_EXTENSION_BUNDLE_ID } from "../../scripts/afterPack.mjs";

function entitlementKeys(plist: string): string[] {
  return [...plist.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]);
}

test("the store app is sandboxed and shares the extension's keychain and app groups", () => {
  const plist = read("build/entitlements.mas.plist");
  assert.ok(!plist.includes("<!--"), "codesign hands entitlements to AMFI, whose parser rejects XML comments");
  assert.match(plist, /<key>com\.apple\.security\.app-sandbox<\/key>\s*<true\/>/);
  assert.match(plist, /<key>com\.apple\.security\.files\.bookmarks\.app-scope<\/key>\s*<true\/>/);
  assert.match(plist, /<key>com\.apple\.security\.network\.server<\/key>\s*<true\/>/);
  assert.deepEqual(entitlementArray(plist, "keychain-access-groups"), [`53HFF44WQ8.${accessGroupSuffix()}`]);
  const extensionPlist = read("native/macos/DosyaFileProvider/AppExtension/Info.plist");
  const group = extensionPlist.match(/<key>NSExtensionFileProviderDocumentGroup<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
  assert.ok(group, "the extension plist no longer names its document group");
  assert.deepEqual(entitlementArray(plist, "com.apple.security.application-groups"), [group]);
});

test("the store helpers inherit the sandbox and claim nothing else", () => {
  const plist = read("build/entitlements.mas.inherit.plist");
  assert.ok(!plist.includes("<!--"));
  assert.deepEqual(entitlementKeys(plist).sort(), ["com.apple.security.app-sandbox", "com.apple.security.inherit"]);
});

test("electron-builder's mas target carries the store identifier the extension nests under", () => {
  const yml = read("electron-builder.yml");
  const block = yml.match(/^mas:\n((?:  .*\n|\n)*)/m)?.[1] ?? "";
  assert.match(block, new RegExp(`^  appId: ${escapeRegExp(STORE_APP_BUNDLE_ID)}$`, "m"));
  assert.ok(STORE_EXTENSION_BUNDLE_ID.startsWith(`${STORE_APP_BUNDLE_ID}.`));
  assert.match(block, /^  hardenedRuntime: false$/m);
  assert.match(block, /^  entitlements: build\/entitlements\.mas\.plist$/m);
  assert.match(block, /^  entitlementsInherit: build\/entitlements\.mas\.inherit\.plist$/m);
  // NOT afterSign: electron-builder signs the mas target through signMas(),
  // which never emits that hook, so the check would never run for the store.
  assert.match(yml, /^afterAllArtifactBuild: scripts\/afterAllArtifactBuild\.mjs$/m);
});

test("the extension is signed with the identifier entitlements TestFlight requires (ITMS-90886)", () => {
  // Xcode adds these to every provisioned bundle; our script signs the
  // extension, so the template must carry them or App Store Connect refuses
  // the build for TestFlight after accepting the upload.
  const plist = read("build/entitlements.fileprovider.plist");
  assert.match(plist, /<key>com\.apple\.application-identifier<\/key>\s*<string>__TEAM_ID__\.__BUNDLE_ID__<\/string>/);
  assert.match(plist, /<key>com\.apple\.developer\.team-identifier<\/key>\s*<string>__TEAM_ID__<\/string>/);
});

test("the export-compliance key is declared where electron-builder actually reads it", () => {
  // extendInfo under `mas` is silently ignored (macPackager reads the mac
  // block's options); build 2 shipped without the key and App Store Connect
  // held it at "Missing Compliance".
  const yml = read("electron-builder.yml");
  const macBlock = yml.match(/^mac:\n((?:  .*\n|\n)*)/m)?.[1] ?? "";
  assert.match(macBlock, /^  extendInfo:\n(?:    .*\n)*?    ITSAppUsesNonExemptEncryption: false$/m);
  const masBlock = yml.match(/^mas:\n((?:  .*\n|\n)*)/m)?.[1] ?? "";
  assert.doesNotMatch(masBlock, /^  extendInfo:/m, "a mas-level extendInfo never reaches Info.plist");
});
