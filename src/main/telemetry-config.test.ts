import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_SENTRY_DSN,
  addressNamesFile,
  isSentryEnabled,
  releaseName,
  isExpectedState,
  prepareEnvelope,
  prepareEvent,
  resolveDsn,
  scrubBreadcrumb,
  scrubEvent,
  withoutFileName,
} from "./telemetry-config.ts";

/**
 * Run with `npm run test:unit` - Node's own test runner, no Electron.
 *
 * These pin the three decisions that decide whether a user's crash reaches
 * the dashboard and what travels with it: which DSN, whether this build is
 * allowed to send at all, and which personal fields are stripped first.
 */

test("the checked-in DSN is used when nothing is configured", () => {
  assert.equal(resolveDsn({}, true), DEFAULT_SENTRY_DSN);
  assert.equal(resolveDsn({}, false), DEFAULT_SENTRY_DSN);
});

test("DOSYA_SENTRY_DSN names another project in a development run, trimmed", () => {
  assert.equal(resolveDsn({ DOSYA_SENTRY_DSN: "  https://k@o1.ingest.de.sentry.io/2 " }, false), "https://k@o1.ingest.de.sentry.io/2");
});

test("an installed copy reports to our project only, whatever DOSYA_SENTRY_DSN names", () => {
  assert.equal(resolveDsn({ DOSYA_SENTRY_DSN: "https://k@crash.other.example/1" }, true), DEFAULT_SENTRY_DSN);
  assert.equal(isSentryEnabled({ DOSYA_SENTRY_DSN: "https://k@crash.other.example/1" }, true), true);
});

test("an empty DOSYA_SENTRY_DSN switches reporting off, in an installed copy too", () => {
  for (const packaged of [true, false]) {
    assert.equal(resolveDsn({ DOSYA_SENTRY_DSN: "" }, packaged), null);
    assert.equal(resolveDsn({ DOSYA_SENTRY_DSN: "   " }, packaged), null);
    assert.equal(isSentryEnabled({ DOSYA_SENTRY_DSN: "", DOSYA_SENTRY_DEV: "1" }, packaged), false);
  }
});

test("packaged builds report; dev runs do not unless DOSYA_SENTRY_DEV=1", () => {
  assert.equal(isSentryEnabled({}, true), true);
  assert.equal(isSentryEnabled({}, false), false);
  assert.equal(isSentryEnabled({ DOSYA_SENTRY_DEV: "1" }, false), true);
  assert.equal(isSentryEnabled({ DOSYA_SENTRY_DEV: "0" }, false), false);
});

test("scrubEvent keeps only the opaque user id and drops the hostname", () => {
  const event = scrubEvent({
    user: { id: "usr_abc", email: "a@example.com", username: "firat", ip_address: "1.2.3.4" },
    server_name: "Firats-MacBook-Pro",
    message: "boom",
  });
  assert.deepEqual(event.user, { id: "usr_abc" });
  assert.equal("server_name" in event, false);
  assert.equal(event.message, "boom");
});

test("scrubEvent removes a user block that has no id at all", () => {
  const event = scrubEvent({ user: { email: "a@example.com" } });
  assert.equal(event.user, undefined);
});

test("scrubEvent leaves an event with no user untouched", () => {
  assert.deepEqual(scrubEvent({ message: "x" }), { message: "x" });
});

test("scrubEvent keeps the screen and the path of an address, not what was searched for", () => {
  const event = scrubEvent({
    message: "GET https://api.dosya.dev/api/search?q=passport failed",
    request: { url: "app://bundle/index.html#/search?q=passport%20scan" },
  });
  assert.deepEqual(event, {
    message: "GET https://api.dosya.dev/api/search failed",
    request: { url: "app://bundle/index.html#/search" },
  });
});

test("while usage data is off only errors leave, and the note of how a run ended", () => {
  const leaves = (usageDataOn: boolean, ...types: string[]): boolean =>
    prepareEnvelope([{}, types.map((type) => [{ type }, {}])], usageDataOn) !== null;
  for (const type of ["event", "session", "feedback"]) assert.equal(leaves(false, type), true, type);
  assert.equal(leaves(false, "event", "attachment"), true);
  for (const type of ["transaction", "span", "profile", "profile_chunk", "log", "trace_metric", "something_new"]) {
    assert.equal(leaves(false, type), false, type);
    assert.equal(leaves(true, type), true, type);
  }
  assert.equal(leaves(false, "transaction", "attachment"), false);
});

test("an envelope is cleaned whatever is in it, and an attached crash file is left alone", () => {
  const minidump = new Uint8Array([63, 113, 61]);
  const envelope = [
    { sent_at: "2026-01-01T00:00:00.000Z" },
    [
      [{ type: "span" }, { description: "GET /api/search?q=passport", data: { "http.query": "?q=passport" } }],
      [{ type: "attachment", filename: "crash.dmp" }, minidump],
    ],
  ];
  assert.deepEqual(prepareEnvelope(envelope, true), [
    { sent_at: "2026-01-01T00:00:00.000Z" },
    [
      [{ type: "span" }, { description: "GET /api/search", data: {} }],
      [{ type: "attachment", filename: "crash.dmp" }, minidump],
    ],
  ]);
});

test("release name is the one the source-map upload uses", () => {
  assert.equal(releaseName("3.1.0"), "dosya-desktop@3.1.0");
});

test("prepareEvent drops an escaped SESSION_EXPIRED - an expected state, not a crash (Sentry 165388967)", () => {
  assert.equal(prepareEvent({ exception: { values: [{ value: "SESSION_EXPIRED" }] } }), null);
  assert.equal(isExpectedState({ exception: { values: [{ value: "SESSION_EXPIRED" }] } }), true);
});

test("prepareEvent keeps and scrubs every other event", () => {
  const event = prepareEvent({ exception: { values: [{ value: "TypeError: boom" }] }, server_name: "host", user: { id: "u", email: "e" } });
  assert.ok(event);
  assert.equal(event.server_name, undefined);
  assert.deepEqual(event.user, { id: "u" });
  assert.equal(isExpectedState({ message: "x" } as never), false);
  assert.equal(isExpectedState({ exception: { values: [{ value: "SESSION_EXPIRED" }, { value: "TypeError: boom" }] } }), false);
});

test("the trail of requests keeps a small file's upload, not the file's name", () => {
  const url = "https://api.dosya.dev/api/upload/file?workspace_id=ws1&file_name=passport.pdf";
  assert.equal(addressNamesFile(url), true);
  assert.deepEqual(
    scrubBreadcrumb({ category: "xhr", data: { method: "PUT", url, status_code: 201 } }),
    { category: "xhr", data: { method: "PUT", url: "https://api.dosya.dev/api/upload/file", status_code: 201 } },
  );
});

test("every other trail entry stays as it is", () => {
  for (const url of ["https://api.dosya.dev/api/files?folder_id=f1", "https://api.dosya.dev/api/upload/init", "https://api.dosya.dev/api/upload/s1/part/2"]) {
    assert.equal(addressNamesFile(url), false, url);
    assert.deepEqual(scrubBreadcrumb({ category: "xhr", data: { url } }), { category: "xhr", data: { url } });
  }
  assert.deepEqual(scrubBreadcrumb({ category: "console", message: "x" }), { category: "console", message: "x" });
});

test("a text loses the file's name from every upload address in it, and nothing else", () => {
  assert.equal(
    withoutFileName('PUT "https://api.dosya.dev/api/upload/file?file_name=a.pdf&workspace_id=ws1" failed, then https://api.dosya.dev/api/upload/file?file_name=b%27c.pdf too'),
    'PUT "https://api.dosya.dev/api/upload/file" failed, then https://api.dosya.dev/api/upload/file too',
  );
  for (const text of ["", "https://api.dosya.dev/api/upload/file", "Access to fetch at 'https://api.dosya.dev/api/files?folder_id=f1' was blocked"]) {
    assert.equal(withoutFileName(text), text);
  }
});
