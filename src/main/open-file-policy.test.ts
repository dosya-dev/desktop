import { test } from "node:test";
import assert from "node:assert/strict";
import { finalExtension, opensAsProgram, safeOpenName } from "./open-file-policy.ts";

/**
 * Strix #5 (CWE-78): file:open wrote the download under the caller's name and
 * handed it to shell.openPath. `report\u202Efdp.exe` reads as "reportexe.pdf"
 * in the list and RAN on Windows, with no dialog. These pin the two decisions
 * the handler now makes in the main process.
 */

test("the PoC name: the bidi override is stripped, and the real .exe is a program", () => {
  const name = safeOpenName("report\u202Efdp.exe");
  assert.equal(name, "reportfdp.exe");
  assert.equal(opensAsProgram(name!), true);
  assert.equal(safeOpenName("photo\u202Egnp.exe"), "photognp.exe");
});

test("every name the retest showed reaching shell.openPath is now a program", () => {
  for (const n of ["update.bat", "x.cmd", "payload.exe", "invoice.pdf.exe", "installer.msi", "run.scr", "evil.lnk", "evil.hta",
    "a.ps1", "a.vbs", "a.js", "a.jar", "a.reg", "a.appref-ms", "a.url", "a.com",
    "Thing.app", "x.command", "x.pkg", "x.fileloc", "x.desktop", "x.AppImage", "x.sh", "disk.iso", "disk.vhdx"]) {
    const safe = safeOpenName(n)!;
    assert.equal(opensAsProgram(safe), true, n);
  }
});

test("documents and media are not programs", () => {
  for (const n of ["report.pdf", "photo.JPG", "notes.txt", "deck.pptx", "song.mp3", "movie.mkv", "archive.zip", "README", ".bashrc", "exe"]) {
    assert.equal(opensAsProgram(safeOpenName(n)!), false, n);
  }
});

test("disguises that change the effective extension are undone before the check", () => {
  // Windows drops trailing dots and spaces: "x.exe. " is x.exe.
  assert.equal(safeOpenName("x.exe. . "), "x.exe");
  assert.equal(opensAsProgram(safeOpenName("x.exe. . ")!), true);
  // Zero-width and other invisible characters inside the extension.
  assert.equal(safeOpenName("a.e\u200bxe"), "a.exe");
  assert.equal(safeOpenName("a.\u2066exe\u2069"), "a.exe");
  assert.equal(safeOpenName("a\u061c.exe\ufeff"), "a.exe");
  // An alternate-data-stream name cannot address a stream any more.
  assert.equal(safeOpenName("evil.txt:payload.exe"), "evil.txt_payload.exe");
  assert.equal(opensAsProgram(safeOpenName("evil.txt:payload.exe")!), true);
  // Case does not hide an extension.
  assert.equal(opensAsProgram("SETUP.EXE"), true);
});

test("the name is always one segment, and traversal still collapses", () => {
  assert.equal(safeOpenName("../../../etc/evil.bat"), "evil.bat");
  assert.equal(safeOpenName("C:\\Windows\\Temp\\evil.bat"), "evil.bat");
  assert.equal(safeOpenName("\\\\server\\share\\x.pdf"), "x.pdf");
  for (const bad of ["", ".", "..", "dir/", "dir\\", "\u202e", " . ", "\u200b\u200b"]) {
    assert.equal(safeOpenName(bad), null, JSON.stringify(bad));
  }
});

test("reserved Windows device names are defused", () => {
  assert.equal(safeOpenName("CON"), "_CON");
  assert.equal(safeOpenName("nul.txt"), "_nul.txt");
  assert.equal(safeOpenName("COM1.pdf"), "_COM1.pdf");
  assert.equal(safeOpenName("console.txt"), "console.txt");
});

test("Windows-special characters are replaced, ordinary Unicode is kept", () => {
  assert.equal(safeOpenName('a<b>c"d|e?f*.txt'), "a_b_c_d_e_f_.txt");
  assert.equal(safeOpenName("Ödev — taslak.docx"), "Ödev — taslak.docx");
  assert.equal(safeOpenName("تقرير.pdf"), "تقرير.pdf");
});

test("finalExtension", () => {
  assert.equal(finalExtension("a.tar.GZ"), "gz");
  assert.equal(finalExtension(".bashrc"), "");
  assert.equal(finalExtension("noext"), "");
  assert.equal(finalExtension("trailing."), "");
});
