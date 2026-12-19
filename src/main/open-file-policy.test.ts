import { test } from "node:test";
import assert from "node:assert/strict";
import {
  finalExtension,
  needsOpenConfirmation,
  openDecision,
  opensAsProgram,
  OPEN_POLICY_LISTS,
  safeOpenName,
} from "./open-file-policy.ts";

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

/**
 * Bounty 2026-12-12: the decision was the denylist alone, and 27 types the OS
 * runs, installs or mounts were not on it - each opened with no dialog while
 * its analogue (.dmg, .msi, .exe) asked. The decision now fails closed: only
 * a known document type opens without a question.
 */
const REPORTED_27 = [
  "profile.mobileconfig", "x.saver", "Xcode.xip", "Q3-report.sparseimage", "backup.sparsebundle", "disc.cdr",
  "disk.udif", "x.bundle", "x.framework", "x.plugin", "x.qlgenerator", "x.mdimporter", "x.appex", "update.msu",
  "letter.docm", "invoice.xlsm", "deck.pptm", "book.xlsb", "template.dotm", "template.xltm", "template.potm",
  "addin.xlam", "addin.ppam", "data.accdb", "data.accde", "query.iqy", "notes.one",
];

test("every type the 2026-12-12 report found opening silently now asks, as a program", () => {
  assert.equal(REPORTED_27.length, 27);
  for (const n of REPORTED_27) {
    const safe = safeOpenName(n)!;
    assert.equal(needsOpenConfirmation(safe), true, n);
    // On the denylist too, so they keep asking whatever happens to the allowlist.
    assert.equal(opensAsProgram(safe), true, n);
    assert.equal(openDecision(safe), "program", n);
  }
  assert.equal(openDecision("INVOICE.XLSM"), "program");
  assert.equal(openDecision(safeOpenName("report\u202Exslx.xlsm")!), "program");
});

test("the report's controls: what asked before still asks", () => {
  for (const n of ["payload.exe", "update.bat", "installer.msi", "evil.lnk", "a.ps1", "Thing.app", "x.pkg",
    "disk.dmg", "disk.iso", "disk.vhdx", "x.desktop", "x.sh", "a.jar"]) {
    assert.equal(openDecision(safeOpenName(n)!), "program", n);
  }
});

test("a type on neither list fails closed: it asks, as unknown", () => {
  for (const n of ["x.zzz", "future.handler2031", "cert.p12", "ca.cer", "ca.crt", "id.pfx", "app.apk", "app.ipa",
    "x.torrent", "list.m3u8", "page.mhtml", "x.vsix", "x.wsb", "paper.ps", "db.sqlite", "a.b.c.qqq"]) {
    const safe = safeOpenName(n)!;
    assert.equal(openDecision(safe), "unknown", n);
    assert.equal(needsOpenConfirmation(safe), true, n);
    assert.equal(opensAsProgram(safe), false, n);
  }
});

test("ordinary documents, media and archives open without a question", () => {
  for (const n of ["report.pdf", "photo.JPG", "notes.txt", "deck.pptx", "archive.zip", "song.mp3", "movie.mkv",
    "letter.docx", "budget.xlsx", "old.doc", "old.xls", "old.ppt", "text.odt", "sheet.ods", "slides.odp",
    "pic.png", "pic.heic", "shot.CR3", "logo.svg", "clip.mp4", "clip.mov", "voice.m4a", "data.csv", "data.json",
    "README.md", "page.html", "backup.tar.gz", "backup.7z", "Ödev — taslak.docx", "تقرير.pdf"]) {
    const safe = safeOpenName(n)!;
    assert.equal(openDecision(safe), "document", n);
    assert.equal(needsOpenConfirmation(safe), false, n);
  }
});

test("a name without an extension stays a document, as before (no nagging on README)", () => {
  for (const n of ["README", "LICENSE", "Makefile", ".bashrc", ".env", "exe", "trailing."]) {
    assert.equal(openDecision(safeOpenName(n)!), "document", n);
  }
});

test("only the FINAL extension decides, after the name is cleaned", () => {
  assert.equal(openDecision("report.pdf.xlsm"), "program");
  assert.equal(openDecision("report.pdf.zzz"), "unknown");
  assert.equal(openDecision("report.xlsm.pdf"), "document");
  // Trailing dots and invisible characters cannot turn an unknown type into a document.
  assert.equal(openDecision(safeOpenName("x.mobileconfig. . ")!), "program");
  assert.equal(openDecision(safeOpenName("x.zzz\u200b.")!), "unknown");
  assert.equal(openDecision(safeOpenName("x.pdf\u202Ezzz")!), "unknown");
});

test("no extension is on both lists, and the denylist wins if one ever is", () => {
  const both = [...OPEN_POLICY_LISTS.document].filter((e) => OPEN_POLICY_LISTS.program.has(e));
  assert.deepEqual(both, []);
  for (const e of [...OPEN_POLICY_LISTS.program, ...OPEN_POLICY_LISTS.document]) {
    assert.equal(e, e.toLowerCase(), e);
    assert.doesNotMatch(e, /^\.|\s/, e);
  }
  // Nothing that was gated before this change may sit on the document list.
  for (const e of ["exe", "msi", "dmg", "iso", "js", "py", "sh", "lnk", "url", "jar", "cab", "desktop", "html.exe"]) {
    assert.equal(OPEN_POLICY_LISTS.document.has(e), false, e);
  }
});

// Bounty report 2026-12-19 (ct_8jvB): a name that is only a dot and an
// extension is dispatched by Windows through that extension, stem or not.
test("a bare '.exe'-style name is judged by its extension", () => {
  for (const n of [".exe", ".bat", ".cmd", ".lnk", ".url", ".hta", ".vbs", ".msi", ".reg", ".scr", ".EXE"]) {
    assert.equal(openDecision(n), "program", n);
    assert.equal(opensAsProgram(n), true, n);
    assert.equal(needsOpenConfirmation(n), true, n);
  }
  assert.equal(openDecision(".zzz"), "unknown");
  assert.equal(needsOpenConfirmation(".zzz"), true);
  for (const n of [".bashrc", ".env", ".gitignore", ".pdf", "README", ".tmux.conf"]) {
    assert.equal(needsOpenConfirmation(n), false, n);
  }
  // Every program extension, written as "." + ext.
  for (const ext of OPEN_POLICY_LISTS.program) assert.equal(openDecision(`.${ext}`), "program", ext);
});
