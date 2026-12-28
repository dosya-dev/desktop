import { test } from "node:test";
import assert from "node:assert/strict";
import { sensitiveDownloadPathReason, sensitiveRootReason } from "./sensitive-path.ts";

// Flatpak (~/.var/app/<id>/config|data) and Snap (~/snap/<app>/current|common)
// keep a per-app home that mirrors .config and .local. The folders inside
// carry no dot, so only the outer home's segment marks them (bounty report
// 2026-12-27).
test("refuses Flatpak .var and Snap per-app homes", () => {
  for (const p of [
    ".var/app/com.visualstudio.code/config/Code/User/settings.json",
    ".var/app/com.visualstudio.code/data/vscode/extensions/a.b-1.0.0/extension.js",
    ".var/app/org.chromium.Chromium/config/chromium/Default/Extensions/x/1.0/manifest.json",
    "snap/code/common/.config/Code/User/settings.json",
    "snap/chromium/common/chromium/Default/Extensions/x/1.0/manifest.json",
    "backup/home/.var/app/org.mozilla.firefox/data/x",
    "machines/laptop/snap/go/current/bin/go",
  ]) {
    assert.notEqual(sensitiveDownloadPathReason(p), null, p);
  }
});

test("leaves similar ordinary names alone", () => {
  for (const p of [
    "snapdragon/specs.pdf",
    "photos/snapshots/2026-12-01.jpg",
    "src/var/data.json",
    "var/log.txt",
    "snap.txt",
    "designs/snapcraft-logo.png",
  ]) {
    assert.equal(sensitiveDownloadPathReason(p), null, p);
  }
});

test("refuses a sync root inside such a home", () => {
  assert.notEqual(sensitiveRootReason("/home/me/.var/app/com.visualstudio.code"), null);
  assert.notEqual(sensitiveRootReason("/home/me/snap/chromium"), null);
});
