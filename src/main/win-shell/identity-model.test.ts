import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  IDENTITY_AUMID, IDENTITY_NAME, IDENTITY_PUBLISHER_CN, IDENTITY_VERSION,
  hasModernMenu, identityScript, removeIdentityScript, supportsIdentity, windowsBuild,
} from "./identity-model.ts";

const manifest = readFileSync(new URL("../../../native/windows/DosyaShell/package/AppxManifest.xml", import.meta.url), "utf8");
const shellCpp = readFileSync(new URL("../../../native/windows/DosyaShell/src/shell.cpp", import.meta.url), "utf8");

test("the code and the package manifest agree on name, version and publisher", () => {
  assert.match(manifest, new RegExp(`Name="${IDENTITY_NAME.replace(/\./g, "\\.")}"`));
  assert.match(manifest, new RegExp(`Version="${IDENTITY_VERSION.replace(/\./g, "\\.")}"`));
  assert.match(manifest, new RegExp(`Publisher="CN=${IDENTITY_PUBLISHER_CN}, `));
});

test("every COM class in the manifest is one the DLL serves, and every verb and handler names one", () => {
  const classes = new Set([...manifest.matchAll(/<com:Class Id="([0-9A-F-]{36})"/g)].map((m) => m[1]));
  // Upload, Sync, Share, Copy link, thumbnails.
  assert.equal(classes.size, 5);
  for (const id of classes) assert.ok(shellCpp.includes(`{${id}}`), `${id} missing from shell.cpp`);
  for (const m of manifest.matchAll(/<desktop5:Verb Id="(\w+)" Clsid="([0-9A-F-]{36})"/g)) assert.ok(classes.has(m[2]), `verb ${m[1]}`);
  const thumb = /<desktop3:ThumbnailProviderHandler Clsid="([0-9A-F-]{36})"/.exec(manifest)?.[1];
  assert.ok(thumb && classes.has(thumb));
  // The handlers the schema requires but dosya does not have name no class.
  for (const h of ["CustomStateHandler", "ExtendedPropertyHandler", "BannersHandler"]) assert.ok(manifest.includes(`<desktop3:${h} />`), h);
});

test("Windows builds", () => {
  assert.equal(windowsBuild("10.0.22631"), 22631);
  assert.equal(windowsBuild("6.1.7601"), 7601);
  assert.equal(windowsBuild("garbage"), 0);
  assert.ok(supportsIdentity(19041) && !supportsIdentity(18363));
  assert.ok(hasModernMenu(22000) && !hasModernMenu(19045));
});

test("registration refuses anything not signed by dosya, and quotes paths safely", () => {
  const s = identityScript({ msix: "C:\\it's\\x.msix", installDir: "C:\\Users\\a\\dosya", relocate: false });
  assert.ok(s.includes("Get-AuthenticodeSignature -LiteralPath 'C:\\it''s\\x.msix'"));
  assert.ok(s.includes("CN=DOSYA PTY LTD(,|$)"));
  assert.ok(s.includes("'unsigned'; exit 0"));
  assert.ok(s.includes("-ExternalLocation 'C:\\Users\\a\\dosya'"));
  assert.ok(s.includes("-not $false"));
  assert.ok(identityScript({ msix: "m", installDir: "d", relocate: true }).includes("-not $true"));
  assert.ok(removeIdentityScript().includes(`'${IDENTITY_NAME}'`));
});

test("the Store package declares the same commands and Share target, served by the same DLL", () => {
  const ext = readFileSync(new URL("../../../build/appx-extensions.xml", import.meta.url), "utf8");
  const tmpl = readFileSync(new URL("../../../build/appx-manifest.xml", import.meta.url), "utf8");
  const sparseVerbs = [...manifest.matchAll(/<desktop5:Verb Id="(\w+)" Clsid="([0-9A-F-]{36})"/g)].map((m) => `${m[1]}=${m[2]}`).sort();
  const storeVerbs = [...ext.matchAll(/<desktop5:Verb Id="(\w+)" Clsid="([0-9A-F-]{36})"/g)].map((m) => `${m[1]}=${m[2]}`).sort();
  // The drive's cloud-files menu is direct-build only.
  assert.deepEqual(storeVerbs, sparseVerbs.filter((v) => !v.startsWith("DosyaDrive")));
  for (const m of ext.matchAll(/<com:Class Id="([0-9A-F-]{36})" Path="([^"]+)"/g)) {
    assert.ok(shellCpp.includes(`{${m[1]}}`), m[1]);
    assert.equal(m[2], "app\\resources\\dosya-shell.dll");
  }
  assert.ok(ext.includes("windows.shareTarget"));
  // Every prefix the extensions use is declared, ignorable, on the Package element.
  for (const prefix of ["desktop4", "desktop5", "com"]) {
    assert.ok(tmpl.includes(`xmlns:${prefix}=`), prefix);
    assert.match(tmpl, new RegExp(`IgnorableNamespaces="[^"]*\\b${prefix}\\b`));
  }
  // Still electron-builder's template underneath.
  for (const slot of ["identityName", "publisher", "version", "executable", "extensions", "capabilities"]) assert.ok(tmpl.includes(`\${${slot}}`), slot);
});

test("the AUMID names this package's one app", () => {
  assert.ok(IDENTITY_AUMID.startsWith(`${IDENTITY_NAME}_`));
  const appId = /<Application Id="(\w+)"/.exec(manifest)?.[1];
  assert.equal(IDENTITY_AUMID.split("!")[1], appId);
  assert.match(IDENTITY_AUMID.split("!")[0].split("_")[1], /^[a-z0-9]{13}$/);
});

test("no XML comment holds a double hyphen (makeappx refuses the manifest)", () => {
  const ext = readFileSync(new URL("../../../build/appx-extensions.xml", import.meta.url), "utf8");
  const tmpl = readFileSync(new URL("../../../build/appx-manifest.xml", import.meta.url), "utf8");
  for (const xml of [manifest, ext, tmpl]) {
    for (const m of xml.matchAll(/<!--([\s\S]*?)-->/g)) assert.ok(!m[1].includes("--"), m[1].slice(0, 80));
  }
});
