import { test } from "node:test";
import assert from "node:assert/strict";
import { confirmedBy, promptFor } from "./dangerous-actions.ts";

/**
 * Bounty (desktop 3.1.10): app:factory-reset, app:set-launch-at-login and
 * updater:install acted on a bare IPC call from a renderer that also runs
 * remote script. The main process now asks in a native dialog first; these
 * pin the dialog's shape: Cancel first (the default and what Esc/close means),
 * the action second, copy from shipped catalog strings.
 */

const t = (key: string, values?: Record<string, string | number>) => (values ? `${key}(${JSON.stringify(values)})` : key);

test("factory reset names what it deletes and offers Cancel first", () => {
  const p = promptFor({ kind: "factory-reset" }, t);
  assert.equal(p.message, "settings.heading.resetAppDataQuestionSentenceCase");
  assert.equal(p.detail, "settings.description.signsYouOutRemovesAllLocalAppDataIncluding");
  assert.deepEqual(p.buttons, ["common.cancel", "settings.action.resetAndRestart"]);
});

test("launch at login asks with the standard title", () => {
  const p = promptFor({ kind: "launch-at-login" }, t);
  assert.equal(p.message, "common.heading.areYouSure");
  assert.deepEqual(p.buttons, ["common.cancel", "sync.label.launchAtLogin"]);
});

test("install update names the version when it is known", () => {
  assert.match(promptFor({ kind: "install-update", version: "3.1.11" }, t).detail, /3\.1\.11/);
  assert.equal(promptFor({ kind: "install-update" }, t).detail, "about.action.restartToUpdate");
  assert.deepEqual(promptFor({ kind: "install-update" }, t).buttons, ["common.cancel", "profile.action.installRestart"]);
});

test("only the action button confirms; Cancel and closing the dialog never do", () => {
  assert.equal(confirmedBy(1), true);
  assert.equal(confirmedBy(0), false);
  assert.equal(confirmedBy(-1), false);
});

// Strix #5: file:open asks before handing a program to the OS, naming the
// cleaned file name so the real extension is visible.
test("open program names the file and offers Cancel first", () => {
  const p = promptFor({ kind: "open-program", fileName: "reportfdp.exe" }, t);
  assert.match(p.message, /^native\.heading\.openProgramFileName/);
  assert.match(p.message, /reportfdp\.exe/);
  assert.equal(p.detail, "native.description.thisFileCanRunAsAProgramOnYour");
  assert.deepEqual(p.buttons, ["common.cancel", "native.action.openAnyway"]);
});

// Bounty 2026-12-12: a type on neither policy list asks too, but the dialog
// must not claim it "can run as a program" - we do not know what it is.
test("open unknown type names the file, and says it is unrecognised rather than a program", () => {
  const p = promptFor({ kind: "open-unknown-type", fileName: "data.zzz" }, t);
  assert.match(p.message, /^native\.heading\.openProgramFileName/);
  assert.match(p.message, /data\.zzz/);
  assert.equal(p.detail, "native.description.dosyaDoesNotRecognizeThisTypeOfFileSome");
  assert.notEqual(p.detail, promptFor({ kind: "open-program", fileName: "data.zzz" }, t).detail);
  assert.deepEqual(p.buttons, ["common.cancel", "native.action.openAnyway"]);
});

// Bounty 2026-12-12: sync:confirm-pending-deletion applied a held mass
// deletion on a bare IPC call. The native dialog names the pair's folder and
// the number of files, and Cancel (first, default) decides nothing.
test("confirm pending deletion names the folder and the file count, Cancel first", () => {
  const p = promptFor({ kind: "confirm-pending-deletion", localPath: "/Users/a/Photos", count: 1234, direction: "local" }, t);
  assert.match(p.message, /^sync\.description\.dosyaPausedThisFolderFileDisappearedLocallyDeleteIt/);
  assert.match(p.message, /"count":1234/);
  assert.ok(p.detail.startsWith("/Users/a/Photos\n\n"));
  assert.match(p.detail, /sync\.description\.thisUsuallyMeansADriveWasUnpluggedOrA$/);
  assert.deepEqual(p.buttons, ["common.cancel", "sync.action.deleteFromTheCloudToo"]);
});

// Audit S3b: a mass deletion that arrived from the server asks the other way
// round - delete from this computer too? - with its own strings.
test("confirm a server-side deletion asks about this computer, Cancel first", () => {
  const p = promptFor({ kind: "confirm-pending-deletion", localPath: "/Users/a/Docs", count: 12, direction: "remote" }, t);
  assert.match(p.message, /^sync\.description\.dosyaPausedThisFolderFileWasDeletedInTheCloud/);
  assert.match(p.message, /"count":12/);
  assert.ok(p.detail.startsWith("/Users/a/Docs\n\n"));
  assert.match(p.detail, /sync\.description\.thisUsuallyMeansSomeoneDeletedAFolderOnAnother$/);
  assert.deepEqual(p.buttons, ["common.cancel", "sync.action.deleteFromThisComputerToo"]);
});

// Bounty 2026-12-13: a pair writes code-running paths from the server only
// after this native dialog. It names the pair's folder; Cancel is first.
test("allow sensitive sync names the folder, says what it allows, Cancel first", () => {
  const p = promptFor({ kind: "allow-sensitive-sync", localPath: "/Users/a/Code" }, t);
  assert.equal(p.message, "sync.heading.allowFilesThatCanRunCodeFromTheServer");
  assert.ok(p.detail.startsWith("/Users/a/Code\n\n"));
  assert.match(p.detail, /sync\.description\.filesLikeVscodeTasksJsonNpmrcAndShellStartup$/);
  assert.deepEqual(p.buttons, ["common.cancel", "sync.action.allowTheseFiles"]);
});
