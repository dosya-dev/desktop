import { test } from "node:test";
import assert from "node:assert/strict";
import { BUNDLE_MAX, linkErrorFrom, linkRequest, linkUrlFrom } from "./share-link.ts";

test("file and folder links name no expiry, so the workspace default applies", () => {
  assert.deepEqual(linkRequest({ workspaceId: "w1", kind: "file", id: "f 1" }), { path: "/api/files/f%201/share", body: {} });
  assert.deepEqual(linkRequest({ workspaceId: "w1", kind: "folder", id: "d1" }), { path: "/api/folders/d1/share", body: {} });
});

test("a bundle names its files and workspace, capped at the route's limit", () => {
  const ids = Array.from({ length: BUNDLE_MAX + 5 }, (_, i) => `f${i}`);
  const r = linkRequest({ workspaceId: "w1", kind: "bundle", ids });
  assert.equal(r.path, "/api/files/share-bundle");
  assert.equal((r.body.file_ids as string[]).length, BUNDLE_MAX);
  assert.equal(r.body.workspace_id, "w1");
});

test("the URL comes from either answer shape, only on success, only https", () => {
  assert.equal(linkUrlFrom(201, { ok: true, link: { url: "https://dosya.dev/s/abc" } }), "https://dosya.dev/s/abc");
  assert.equal(linkUrlFrom(200, { ok: true, url: "https://dosya.dev/s/b" }), "https://dosya.dev/s/b");
  assert.equal(linkUrlFrom(403, { ok: false, error: "Links are off" }), null);
  assert.equal(linkUrlFrom(200, { ok: false, url: "https://x" }), null);
  assert.equal(linkUrlFrom(200, { ok: true, url: "javascript:alert(1)" }), null);
  assert.equal(linkErrorFrom({ error: " Links are off in this workspace " }), "Links are off in this workspace");
  assert.equal(linkErrorFrom({}), null);
});
