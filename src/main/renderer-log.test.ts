import { test } from "node:test";
import assert from "node:assert/strict";
import { dropQueries, rendererLogLine } from "./renderer-log.ts";

test("drops info and debug, keeps warning and error (Electron 43 details param)", () => {
  assert.equal(rendererLogLine({ level: "info", message: "hi", lineNumber: 1, sourceId: "a.js" }), null);
  assert.equal(rendererLogLine({ level: "debug", message: "hi", lineNumber: 1, sourceId: "a.js" }), null);
  assert.deepEqual(rendererLogLine({ level: "warning", message: "careful", lineNumber: 7, sourceId: "a.js" }), {
    tag: "warn",
    text: "careful  (a.js:7)",
  });
  assert.deepEqual(rendererLogLine({ level: "error", message: "boom", lineNumber: 9, sourceId: "b.js" }), {
    tag: "error",
    text: "boom  (b.js:9)",
  });
});

test("falls back to the deprecated positional args when details has no level", () => {
  // Electron <35 shape, and any future build that stops populating `details`.
  assert.equal(rendererLogLine({} as never, 1, "info line", "a.js", 3), null);
  assert.deepEqual(rendererLogLine({} as never, 3, "boom", "b.js", 9), { tag: "error", text: "boom  (b.js:9)" });
});

test("never throws and never logs 'undefined' when both shapes are absent", () => {
  assert.equal(rendererLogLine(undefined as never), null);
  assert.equal(rendererLogLine({} as never), null);
});

test("a failed upload is logged without the file's name, which its address carries", () => {
  const address = "https://api.dosya.dev/api/upload/file?workspace_id=ws1&file_name=passport+scan%282%29.pdf&folder_id=f1";
  // Chromium quotes the whole address of a request it was not allowed to send.
  assert.deepEqual(
    rendererLogLine({
      level: "error",
      message: `Access to XMLHttpRequest at '${address}' from origin 'app://bundle' has been blocked by CORS policy: no.`,
      lineNumber: 0,
      sourceId: "app://bundle/index.html",
    }),
    {
      tag: "error",
      text:
        "Access to XMLHttpRequest at 'https://api.dosya.dev/api/upload/file' from origin 'app://bundle' has been blocked by CORS policy: no." +
        "  (app://bundle/index.html:0)",
    },
  );
  // The address can also be named as the line's source.
  assert.deepEqual(rendererLogLine({ level: "error", message: "Failed to load resource", lineNumber: 0, sourceId: address }), {
    tag: "error",
    text: "Failed to load resource  (https://api.dosya.dev/api/upload/file:0)",
  });
});

test("an address is logged without its query, wherever in the line it is", () => {
  const signed = "https://files.example.com/v/a1?X-Amz-Expires=120&X-Amz-Signature=deadbeef";
  assert.equal(
    rendererLogLine({ level: "error", message: `Access to fetch at '${signed}' from origin 'app://bundle' has been blocked.`, lineNumber: 3, sourceId: "app://bundle/index.html#/search?q=divorce papers" })?.text,
    "Access to fetch at 'https://files.example.com/v/a1?<query>' from origin 'app://bundle' has been blocked.  (app://bundle/index.html#/search?<query> papers:3)",
  );
  assert.equal(dropQueries('GET https://api.dosya.dev/api/files/f1/raw?ut=key&v=2#x 403, "http://localhost:5174/a.ts?t=1"'), 'GET https://api.dosya.dev/api/files/f1/raw?<query> 403, "http://localhost:5174/a.ts?<query>"');
  for (const plain of ["Did it work? Yes: a?b=c", "https://api.dosya.dev/api/me 401", "C:\\Users\\me\\what?.txt"]) assert.equal(dropQueries(plain), plain);
});
