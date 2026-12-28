import { test } from "node:test";
import assert from "node:assert/strict";
import { sensitiveDownloadPathReason } from "./sensitive-path.ts";

// CI, deploy, per-project environment and compiled-zsh names a collaborator
// can plant to run code in the victim's workflow (bounty reports 2026-12-28).
// The CLI copy carries the full case table; this one proves the desktop copy
// refuses and allows the same names.
test("refuses CI/deploy/environment and compiled-zsh plants", () => {
  for (const p of [
    ".flox/env/manifest.toml",
    ".semaphore/semaphore.yml",
    "devbox.json",
    "devenv.nix",
    "buildspec.yml",
    "cloudbuild.yaml",
    "netlify.toml",
    "vercel.json",
    "fly.toml",
    ".replit",
    "Directory.Build.props",
    "gradle/wrapper/gradle-wrapper.properties",
    "gradle/wrapper/gradle-wrapper.jar",
    ".idx/dev.nix",
    ".kde/share/autostart/evil.desktop",
    ".zshrc.zwc",
    "home/.zshenv.zwc",
  ]) {
    assert.notEqual(sensitiveDownloadPathReason(p), null, p);
  }
});

test("ordinary neighbours still sync", () => {
  for (const p of [
    "data.zwc",
    "gradle/wrapper/README.md",
    "flox-notes.txt",
    ".idx/notes.md",
    "kde/share/autostart/launcher.txt",
  ]) {
    assert.equal(sensitiveDownloadPathReason(p), null, p);
  }
});
