import { test } from "node:test";
import assert from "node:assert/strict";
import { appliesToRoots, buildRegFile, multiSz } from "./reg-file.ts";

const exe = "C:\\Users\\a\\AppData\\Local\\Programs\\dosya\\dosya.exe";

test("verbs for files and folders upload, folders also sync, all per user", () => {
  const reg = buildRegFile(exe, { upload: "Upload to dosya", sync: "Sync with dosya", share: "Share with dosya…", copyLink: "Copy dosya link" });
  assert.ok(reg.startsWith("Windows Registry Editor Version 5.00\r\n"));
  for (const key of [
    "[HKEY_CURRENT_USER\\Software\\Classes\\*\\shell\\dosya.upload\\command]",
    "[HKEY_CURRENT_USER\\Software\\Classes\\Directory\\shell\\dosya.upload\\command]",
    "[HKEY_CURRENT_USER\\Software\\Classes\\Directory\\shell\\dosya.sync\\command]",
  ]) assert.ok(reg.includes(key), key);
  assert.ok(!reg.includes("HKEY_LOCAL_MACHINE"));
});

test("commands use --dosya-* flags with the quoted exe and %1, escaped for .reg", () => {
  const reg = buildRegFile(exe, { upload: "U", sync: "S", share: "Sh", copyLink: "C" });
  const escaped = exe.replace(/\\/g, "\\\\");
  assert.ok(reg.includes(`@="\\"${escaped}\\" --dosya-upload \\"%1\\""`));
  assert.ok(reg.includes(`@="\\"${escaped}\\" --dosya-sync \\"%1\\""`));
  assert.ok(!reg.includes("dosya://"), "never a link a web page could open");
});

test("labels with quotes and backslashes cannot break out of the value", () => {
  const reg = buildRegFile(exe, { upload: 'Up "load" \\ x', sync: "S", share: "Sh", copyLink: "C" });
  assert.ok(reg.includes('"MUIVerb"="Up \\"load\\" \\\\ x"'));
});

test("titles for the Windows 11 handler are always written; with the modern menu the classic verbs are removed", () => {
  const classic = buildRegFile(exe, { upload: "Yükle", sync: "S", share: "Paylaş", copyLink: "C" });
  assert.ok(classic.includes('[HKEY_CURRENT_USER\\Software\\dosya\\Shell]'));
  assert.ok(classic.includes('"UploadTitle"="Yükle"'));
  const modern = buildRegFile(exe, { upload: "U", sync: "S", share: "Sh", copyLink: "C" }, { classicVerbs: false });
  assert.ok(modern.includes("[-HKEY_CURRENT_USER\\Software\\Classes\\*\\shell\\dosya.upload]"));
  assert.ok(modern.includes("[-HKEY_CURRENT_USER\\Software\\Classes\\Directory\\shell\\dosya.sync]"));
  assert.ok(!modern.includes("\\command]"));
  assert.ok(modern.includes('"SyncTitle"="S"'));
});

test("Roots are a REG_MULTI_SZ in .reg hex(7) form", () => {
  assert.equal(multiSz([]), "hex(7):00,00");
  assert.equal(multiSz(["C:"]), "hex(7):43,00,3a,00,00,00,00,00");
});

test("Share and Copy link exist only inside the dosya folders, one item at a time", () => {
  const roots = ["C:\\Users\\ana\\dosya", "D:\\Synced\\"];
  const reg = buildRegFile(exe, { upload: "U", sync: "S", share: "Sh", copyLink: "C" }, { roots });
  assert.ok(reg.includes("[HKEY_CURRENT_USER\\Software\\Classes\\*\\shell\\dosya.share\\command]"));
  assert.ok(reg.includes("[HKEY_CURRENT_USER\\Software\\Classes\\Directory\\shell\\dosya.copylink\\command]"));
  assert.ok(reg.includes("--dosya-share \\\"%1\\\""));
  assert.ok(reg.includes('"MultiSelectModel"="Single"'));
  assert.equal(
    appliesToRoots(roots),
    'System.ItemPathDisplay:="C:\\Users\\ana\\dosya" OR System.ItemPathDisplay:~<"C:\\Users\\ana\\dosya\\" OR System.ItemPathDisplay:="D:\\Synced" OR System.ItemPathDisplay:~<"D:\\Synced\\"',
  );
  const none = buildRegFile(exe, { upload: "U", sync: "S", share: "Sh", copyLink: "C" }, { roots: [] });
  assert.ok(none.includes("[-HKEY_CURRENT_USER\\Software\\Classes\\*\\shell\\dosya.share]"));
  const modern = buildRegFile(exe, { upload: "U", sync: "S", share: "Sh", copyLink: "C" }, { roots, classicVerbs: false });
  assert.ok(modern.includes("[-HKEY_CURRENT_USER\\Software\\Classes\\Directory\\shell\\dosya.copylink]"));
  assert.ok(modern.includes('"ShareTitle"="Sh"'));
});

test("the Store build writes only the handler's settings", () => {
  const reg = buildRegFile(exe, { upload: "U", sync: "S", share: "Sh", copyLink: "C" }, { roots: ["C:\\x"], settingsOnly: true });
  assert.ok(reg.includes('"Roots"=hex(7):'));
  assert.ok(!reg.includes("Software\\Classes"));
});
