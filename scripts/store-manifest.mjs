#!/usr/bin/env node
// Fill build/appx-manifest.xml the way electron-builder does for the Store
// target, with the values from electron-builder.yml, for CI's Store package
// check (scripts/store-package-smoke.ps1). Not used by the real build, which
// electron-builder does itself; this only lets CI install the same manifest.
//
//   node scripts/store-manifest.mjs <out AppxManifest.xml>
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const yml = readFileSync(join(root, "electron-builder.yml"), "utf8");
const appx = yml.slice(yml.indexOf("\nappx:"));
const field = (name) => {
  const m = new RegExp(`\\n  ${name}: "?([^"\\n]+)"?`).exec(appx);
  if (!m) throw new Error(`appx.${name} missing from electron-builder.yml`);
  return m[1].trim();
};
const values = {
  identityName: field("identityName"),
  publisher: field("publisher"),
  publisherDisplayName: field("publisherDisplayName"),
  displayName: field("displayName"),
  applicationId: field("applicationId"),
  backgroundColor: field("backgroundColor"),
  minVersion: field("minVersion"),
  maxVersionTested: "10.0.26100.0",
  version: "1.0.0.0",
  arch: "x64",
  description: "dosya",
  executable: "app\\dosya.exe",
  logo: "assets\\StoreLogo.png",
  square150x150Logo: "assets\\Square150x150Logo.png",
  square44x44Logo: "assets\\Square44x44Logo.png",
  lockScreen: "",
  defaultTile: "",
  splashScreen: "",
  resourceLanguages: '<Resource Language="en-US" />',
  capabilities: '<Capabilities>\n  <rescap:Capability Name="runFullTrust"/>\n</Capabilities>',
  extensions: `<Extensions>${readFileSync(join(root, "build", "appx-extensions.xml"), "utf8")}</Extensions>`,
};
const tmpl = readFileSync(join(root, "build", "appx-manifest.xml"), "utf8");
const out = tmpl.replace(/\${([a-zA-Z0-9]+)}/g, (_, k) => {
  if (!(k in values)) throw new Error(`no value for \${${k}}`);
  return values[k];
});
writeFileSync(process.argv[2], out);
console.log(`[store] manifest for ${values.identityName} by ${values.publisher}`);
