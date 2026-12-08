import { test } from "node:test";
import assert from "node:assert/strict";
import { permissionAllowed, permissionCheckAllowed, type PermissionOrigins } from "./permission-policy.ts";

/**
 * Strix #39 (CWE-862): with no handlers Electron granted every permission to
 * every frame, so the framed document server (and anything it nested) got OS
 * notifications under the app's name and arbitrary protocol launches.
 */
const origins: PermissionOrigins = { app: ["app://bundle"], docs: "https://docs.dosya.dev" };
const APP = "app://bundle/index.html#/files";
const DOCS = "https://docs.dosya.dev/web-apps/apps/documenteditor/main/index.html";

test("a framed third-party origin is refused notifications, media and protocol launches (PoC shape)", () => {
  for (const url of [DOCS, "http://localhost:8882/plain", "https://evil.example/"]) {
    for (const p of ["notifications", "media", "geolocation", "clipboard-read", "openExternal", "midiSysex", "pointerLock", "display-capture", "fileSystem", "unknown"]) {
      assert.equal(permissionAllowed(p, url, origins), false, `${p} @ ${url}`);
    }
  }
});

test("openExternal is never granted, not even to the app itself", () => {
  assert.equal(permissionAllowed("openExternal", APP, origins), false);
  assert.equal(permissionCheckAllowed("openExternal", "app://bundle", APP, origins), false);
});

test("the app gets only clipboard write and fullscreen", () => {
  assert.equal(permissionAllowed("clipboard-sanitized-write", APP, origins), true);
  assert.equal(permissionAllowed("fullscreen", APP, origins), true);
  for (const p of ["notifications", "media", "geolocation", "clipboard-read", "storage-access"]) {
    assert.equal(permissionAllowed(p, APP, origins), false, p);
  }
});

test("the document server keeps the editor's copy and fullscreen, nothing else", () => {
  assert.equal(permissionAllowed("clipboard-sanitized-write", DOCS, origins), true);
  assert.equal(permissionAllowed("fullscreen", DOCS, origins), true);
  assert.equal(permissionAllowed("notifications", DOCS, origins), false);
  assert.equal(permissionAllowed("fullscreen", DOCS, { ...origins, docs: null }), false);
});

test("look-alike, opaque and missing origins fail closed", () => {
  for (const url of ["app://bundle.evil/x", "app://evil/", "blob:app://bundle/1234", "data:text/html,x", "about:blank", "", undefined, null, "not a url"]) {
    assert.equal(permissionAllowed("fullscreen", url as string, origins), false, String(url));
  }
  assert.equal(permissionAllowed("fullscreen", "https://docs.dosya.dev.evil.example/", origins), false);
});

test("check handler: both the named origin and the requesting frame must pass", () => {
  assert.equal(permissionCheckAllowed("clipboard-sanitized-write", "app://bundle", APP, origins), true);
  assert.equal(permissionCheckAllowed("clipboard-sanitized-write", "app://bundle", undefined, origins), true);
  // A cross-origin frame inside the app window.
  assert.equal(permissionCheckAllowed("clipboard-sanitized-write", "app://bundle", "https://evil.example/", origins), false);
  assert.equal(permissionCheckAllowed("notifications", "https://docs.dosya.dev", DOCS, origins), false);
});

test("dev renderer origin is honoured when supplied", () => {
  const dev: PermissionOrigins = { app: ["app://bundle", "http://localhost:5174"], docs: null };
  assert.equal(permissionAllowed("fullscreen", "http://localhost:5174/", dev), true);
  assert.equal(permissionAllowed("fullscreen", "http://localhost:5175/", dev), false);
});
