import { test } from "node:test";
import assert from "node:assert/strict";
import { deviceKind } from "./device-kind.ts";

test("deviceKind names a Mac, a PC or a computer from process.platform", () => {
  assert.equal(deviceKind("darwin"), "mac");
  assert.equal(deviceKind("win32"), "pc");
  assert.equal(deviceKind("linux"), "computer");
  assert.equal(deviceKind("freebsd"), "computer");
});

test("deviceKind also reads navigator.platform spellings, the fallback when <html> has no data-platform", () => {
  assert.equal(deviceKind("MacIntel"), "mac");
  assert.equal(deviceKind("Win32"), "pc");
  assert.equal(deviceKind("Linux x86_64"), "computer");
});
