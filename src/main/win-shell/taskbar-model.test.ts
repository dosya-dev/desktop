import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildJumpList,
  parseShellArgs,
  isEmptyRequest,
  quoteArg,
  taskbarOverlay,
  taskbarProgress,
  MAX_JUMP_FOLDERS,
  type TaskbarSyncInput,
} from "./taskbar-model.ts";

const pair = (status: string, i = 0) => ({
  pairId: `p${i}`, status, localPath: `C:\\Users\\a\\Folder ${i}`, workspaceName: "Team", remoteFolderName: "Docs",
});
const sync = (over: Partial<TaskbarSyncInput> = {}): TaskbarSyncInput => ({
  globalPaused: false, pairs: [pair("idle")], activeTransfers: [], fileErrorCount: 0, ...over,
});

test("no badge when nothing is set up or everything is fine", () => {
  assert.equal(taskbarOverlay(null), null);
  assert.equal(taskbarOverlay(sync({ pairs: [] })), null);
  assert.equal(taskbarOverlay(sync()), null);
});

test("badge picks the most urgent state: attention, then offline, then paused", () => {
  assert.equal(taskbarOverlay(sync({ pairs: [pair("paused"), pair("offline", 1), pair("needs-confirmation", 2)] })), "error");
  assert.equal(taskbarOverlay(sync({ pairs: [pair("paused"), pair("offline", 1)] })), "offline");
  assert.equal(taskbarOverlay(sync({ globalPaused: true })), "paused");
  assert.equal(taskbarOverlay(sync({ pairs: [pair("paused"), pair("paused", 1)] })), "paused");
  assert.equal(taskbarOverlay(sync({ pairs: [pair("paused"), pair("idle", 1)] })), null);
});

test("progress sums sync transfers and the upload queue", () => {
  const p = taskbarProgress(
    sync({ activeTransfers: [{ bytesTotal: 100, bytesTransferred: 50 }] }),
    { bytesTotal: 300, bytesDone: 150 },
  );
  assert.deepEqual(p, { mode: "normal", value: 0.5 });
});

test("progress is indeterminate while busy without totals, and clears when idle", () => {
  assert.equal(taskbarProgress(sync({ pairs: [pair("syncing")] }), null).mode, "indeterminate");
  assert.equal(taskbarProgress(sync({ activeTransfers: [{ bytesTotal: 0, bytesTransferred: 0 }] }), null).mode, "indeterminate");
  assert.equal(taskbarProgress(sync(), null).mode, "none");
  assert.equal(taskbarProgress(null, { bytesTotal: 10, bytesDone: 10 }).mode, "none");
});

test("progress shows paused while sync is paused, never above 1", () => {
  const p = taskbarProgress(sync({ globalPaused: true, activeTransfers: [{ bytesTotal: 10, bytesTransferred: 99 }] }), null);
  assert.equal(p.mode, "paused");
  assert.equal(p.value, 1);
});

test("shell args: everything after --dosya-upload is a path until the next flag", () => {
  const r = parseShellArgs(["dosya.exe", "--dosya-upload", "C:\\a.txt", "D:\\b c\\d.png", "--dosya-task=upload"]);
  assert.deepEqual(r.upload, ["C:\\a.txt", "D:\\b c\\d.png"]);
  assert.equal(r.task, "upload");
});

test("shell args: sync folder and unknown tasks", () => {
  assert.equal(parseShellArgs(["x", "--dosya-sync", "C:\\Photos"]).sync, "C:\\Photos");
  assert.equal(parseShellArgs(["x", "--dosya-sync"]).sync, null);
  assert.equal(parseShellArgs(["x", "--dosya-task=format-disk"]).task, null);
  assert.ok(isEmptyRequest(parseShellArgs(["x", "dosya://auth/callback?token=1"])));
});

test("jump list: upload task, pause or resume, and capped folders that open in Explorer", () => {
  const text = {
    tasksTitle: "", upload: "Upload files", pause: "Pause sync", resume: "Resume sync", foldersTitle: "Sync folders",
    folderLabel: (p: { localPath: string }) => p.localPath,
  };
  const pairs = Array.from({ length: MAX_JUMP_FOLDERS + 3 }, (_, i) => pair("idle", i));
  const list = buildJumpList(sync({ pairs }), "C:\\dosya.exe", "C:\\Windows\\explorer.exe", text);
  const folders = list.find((c) => c.type === "custom")!;
  const tasks = list.find((c) => c.type === "tasks")!;
  assert.equal(folders.items.length, MAX_JUMP_FOLDERS);
  assert.equal(folders.items[0].program, "C:\\Windows\\explorer.exe");
  assert.equal(folders.items[0].args, '"C:\\Users\\a\\Folder 0"');
  assert.deepEqual(tasks.items.map((t) => t.args), ["--dosya-task=upload", "--dosya-task=pause-sync"]);
  const paused = buildJumpList(sync({ globalPaused: true }), "e", "x", text).find((c) => c.type === "tasks")!;
  assert.equal(paused.items[1].args, "--dosya-task=resume-sync");
  const none = buildJumpList(null, "e", "x", text);
  assert.deepEqual(none.map((c) => c.type), ["tasks"]);
  assert.equal(none[0].items.length, 1);
});

test("quoteArg follows CommandLineToArgvW", () => {
  assert.equal(quoteArg("C:\\plain"), "C:\\plain");
  assert.equal(quoteArg("C:\\with space\\"), '"C:\\with space\\\\"');
  assert.equal(quoteArg('a"b'), '"a\\"b"');
  assert.equal(quoteArg(""), '""');
});

test("shell args: a list file for long Windows 11 menu selections", () => {
  const r = parseShellArgs(["dosya.exe", "--dosya-upload-list", "C:\\Temp\\dsy1.tmp"]);
  assert.equal(r.uploadList, "C:\\Temp\\dsy1.tmp");
  assert.ok(!isEmptyRequest(r));
});

test("share and copy-link flags carry one path each", () => {
  const r = parseShellArgs(["dosya.exe", "--dosya-share", "C:\\Users\\ana\\dosya\\Q1.pdf"]);
  assert.equal(r.share, "C:\\Users\\ana\\dosya\\Q1.pdf");
  assert.equal(r.copyLink, null);
  assert.ok(!isEmptyRequest(r));
  assert.equal(parseShellArgs(["x", "--dosya-copy-link", "D:\\Synced\\a b.txt"]).copyLink, "D:\\Synced\\a b.txt");
  assert.equal(parseShellArgs(["x", "--dosya-copy-link"]).copyLink, null);
  assert.equal(parseShellArgs(["x", "--dosya-share", "--dosya-task=upload"]).share, null);
});

test("files that could not be synced put a badge on, unless sync is offline or paused", () => {
  assert.equal(taskbarOverlay(sync({ fileErrorCount: 2 })), "error");
  assert.equal(taskbarOverlay(sync({ fileErrorCount: 2, pairs: [pair("offline")] })), "offline");
  assert.equal(taskbarOverlay(sync({ fileErrorCount: 2, globalPaused: true })), "paused");
});
