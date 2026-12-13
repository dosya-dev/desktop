import { test } from "node:test";
import assert from "node:assert/strict";
import { sensitiveDownloadPathReason } from "./sensitive-path.ts";

// Bounty report 2026-12-13 (ct_4zjE): the names the report planted in a
// desktop sync root, all of which used to be written silently.
test("flags every path the desktop sync report named", () => {
  for (const p of [
    ".vscode/tasks.json", ".cursor/mcp.json", ".claude/settings.json", ".husky/pre-commit",
    ".mcp.json", ".envrc", ".npmrc", ".yarnrc.yml", ".pnpmfile.cjs", ".bunfig.toml", "bunfig.toml",
    ".gdbinit", ".vimrc",
    // A sync root that is Documents on Windows.
    "WindowsPowerShell/Microsoft.PowerShell_profile.ps1", "WindowsPowerShell/profile.ps1",
    "PowerShell/Microsoft.PowerShell_profile.ps1", "PowerShell/Modules/Evil/Evil.psm1",
    // The same names deeper in the tree, and in other spellings.
    "project/.vscode/tasks.json", "app/bunfig.toml", ".VSCode/tasks.json", ".npmrc.", ".envrc ",
    ".npmrc::$DATA", ".vscode\\tasks.json",
  ]) {
    assert.notEqual(sensitiveDownloadPathReason(p), null, p);
  }
});

test("leaves ordinary files alone", () => {
  for (const p of [
    "report.pdf", "notes/vimrc.txt", "src/index.ts", ".env", ".gitignore", "project/.eslintrc",
    "bunfig.toml.example", "Documents/PowerShell/build.ps1", "Library/Books/a.epub", "library/scripts.md",
  ]) {
    assert.equal(sensitiveDownloadPathReason(p), null, p);
  }
});

// The sync engine creates empty server folders too. A folder that IS an
// auto-loaded run (PowerShell/Modules) is refused as a folder; as a file name
// it is not (a file called Modules is not a module).
test("a folder that is itself an auto-loaded run is flagged only as a folder", () => {
  for (const p of ["PowerShell/Modules", "Documents/PowerShell/Modules", "Library/LaunchAgents", "Start Menu/Programs/Startup"]) {
    assert.notEqual(sensitiveDownloadPathReason(p, { directory: true }), null, p);
    assert.equal(sensitiveDownloadPathReason(p), null, p);
  }
  for (const p of [".vscode", "a/.claude", ".husky"]) {
    assert.notEqual(sensitiveDownloadPathReason(p, { directory: true }), null, p);
  }
  for (const p of ["PowerShell", "Library", "Modules", "Photos/2026"]) {
    assert.equal(sensitiveDownloadPathReason(p, { directory: true }), null, p);
  }
});

test("an empty path is not sensitive", () => {
  assert.equal(sensitiveDownloadPathReason(""), null);
  assert.equal(sensitiveDownloadPathReason("/"), null);
});

// Bounty report 2026-12-13 (ct_eV9b): HFS+ ignores zero-width and bidi
// controls, so `.vscode​/tasks.json` opens the real `.vscode` there.
test("sees through Unicode ignorable characters, for files and folders", () => {
  for (const p of [
    ".vscode​/tasks.json", ".vscode‮/tasks.json", ".husky​/pre-commit",
    ".claude​/settings.json", ".npmrc​", "﻿.bashrc", ".bashrc.​",
  ]) {
    assert.notEqual(sensitiveDownloadPathReason(p), null, JSON.stringify(p));
  }
  assert.notEqual(sensitiveDownloadPathReason(".cursor​", { directory: true }), null);
  assert.equal(sensitiveDownloadPathReason("notes​.txt"), null);
});
