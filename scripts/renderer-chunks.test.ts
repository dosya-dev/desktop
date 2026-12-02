import { test } from "node:test";
import assert from "node:assert/strict";
import { packageOf, rendererChunkFor } from "./renderer-chunks.ts";

const nm = (p: string) => `/repo/apps/desktop/node_modules/${p}`;

test("zustand's react helpers stay with zustand, not in vendor-react", () => {
  assert.equal(rendererChunkFor(nm("zustand/esm/react/shallow.mjs")), "vendor");
  assert.equal(rendererChunkFor(nm("zustand/esm/vanilla/shallow.mjs")), "vendor");
});

test("react, react-dom and scheduler by exact package", () => {
  assert.equal(rendererChunkFor(nm("react/index.js")), "vendor-react");
  assert.equal(rendererChunkFor(nm("react-dom/client.js")), "vendor-react");
  assert.equal(rendererChunkFor(nm("scheduler/index.js")), "vendor-react");
  assert.equal(rendererChunkFor(nm("react-dropzone/dist/index.js")), "vendor");
  assert.equal(rendererChunkFor(nm("react-router/dist/index.mjs")), "vendor-router");
});

test("scoped and nested packages", () => {
  assert.equal(packageOf(nm("@tanstack/react-query/build/index.js")), "@tanstack/react-query");
  assert.equal(packageOf(nm("a/node_modules/@sentry/core/x.js")), "@sentry/core");
  assert.equal(packageOf("C:\\x\\node_modules\\react\\index.js"), "react");
  assert.equal(rendererChunkFor(nm("@tanstack/react-virtual/x.js")), "vendor-query");
  assert.equal(rendererChunkFor(nm("@codemirror/view/x.js")), "vendor-editor");
  assert.equal(rendererChunkFor(nm("video.js/dist/video.es.js")), "videojs");
});

test("app source is left to rollup", () => {
  assert.equal(rendererChunkFor("/repo/apps/desktop/src/renderer/App.tsx"), undefined);
});
