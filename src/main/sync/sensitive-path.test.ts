import { test } from "node:test";
import assert from "node:assert/strict";
import { sensitiveDownloadPathReason, sensitiveRootReason } from "./sensitive-path.ts";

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
    "report.pdf", "notes/vimrc.txt", "src/index.ts", ".env.example", ".gitignore", "project/.eslintrc",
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

// A case-insensitive APFS volume folds names with full Unicode case folding,
// not toLowerCase(): long s, sharp s and the "fi" ligature open the ASCII name.
test("sees through Unicode case-folding aliases of protected names", () => {
  for (const p of [
    ".ſsh/config", ".ßh/authorized_keys", ".ẞh/authorized_keys", ".zſhrc",
    ".conﬁg/app/x.conf", ".vſcode/tasks.json", ".Kube/config",
  ]) {
    assert.notEqual(sensitiveDownloadPathReason(p), null, JSON.stringify(p));
  }
  assert.notEqual(sensitiveDownloadPathReason(".ſsh", { directory: true }), null);
  assert.equal(sensitiveDownloadPathReason("straße/notes.txt"), null);
});

// Bounty reports 2026-12-15. The first group was claimed as desktop-only drift
// and was already covered; the rest are new on both sides.
test("refuses the 2026-12-15 auto-run names", () => {
  for (const p of [
    ".opencode/plugin/x.ts", "opencode.json", ".codex/hooks.json", ".gemini/settings.json",
    ".windsurf/rules/x.md", ".hg/hgrc", ".hgrc", ".nvim.lua",
    ".ipython/profile_default/startup/00.py", ".julia/config/startup.jl", ".xonshrc",
    ".jupyter/jupyter_notebook_config.py", "jupyter_server_config.py", "jupyter_lab_config.py",
    ".vnc/xstartup", ".procmailrc", ".mailcap", ".fetchmailrc", ".muttrc", ".gnuplot",
    ".mozilla/firefox/abc.default/user.js", ".atom/init.coffee", ".doom.d/config.el",
    ".githooks/pre-commit", ".lefthook.yml", "lefthook.yml", ".pre-commit-config.yaml",
    ".continue/config.json", ".roo/mcp.json", ".kiro/settings/mcp.json", "dosya.code-workspace",
    ".terraformrc", "terraform.rc",
    ".github/workflows/ci.yml", ".gitlab-ci.yml", ".circleci/config.yml",
    ".nvm/nvm.sh", ".sdkman/bin/sdkman-init.sh", "ansible.cfg", ".ansible.cfg",
    ".GITHUB/Workflows/ci.yml", ".nvm​/nvm.sh", "Ansible.cfg.",
  ]) {
    assert.notEqual(sensitiveDownloadPathReason(p), null, JSON.stringify(p));
  }
  for (const p of ["notes.txt", "src/index.ts", "workflows.md", ".github/ISSUE_TEMPLATE/bug.md", "package.json"]) {
    assert.equal(sensitiveDownloadPathReason(p), null, p);
  }
});

// Bounty report 2026-12-16 (ct_8VtS): JVM build launchers and editors that
// read a per-workspace file, and every `.env.<suffix>` spelling.
test("refuses the 2026-12-16 build-launcher and editor names", () => {
  for (const p of [
    ".bazelrc", "project/.bazelrc", ".bsp/sbt.json", ".helix/languages.toml", ".sbtopts", ".sbtrc",
    ".jvmopts", ".mill-jvm-opts", ".jj/repo/config.toml", ".dir-locals.el",
    ".env.prod", ".env.vault", "api/.env.dev", ".BAZELRC", ".bsp\u200B/sbt.json", ".helix.",
  ]) {
    assert.notEqual(sensitiveDownloadPathReason(p), null, JSON.stringify(p));
  }
  for (const p of [".bsp", ".helix"]) {
    assert.notEqual(sensitiveDownloadPathReason(p, { directory: true }), null, p);
  }
  for (const p of ["notes.txt", "README.md", "src/.env.example", ".env.sample", ".env.template", "build.sbt", "bsp/notes.txt"]) {
    assert.equal(sensitiveDownloadPathReason(p), null, p);
  }
});

// Bounty reports 2026-12-19/20: more auto-loaded names, and the root itself.
test("names reported 2026-12-19/20 are refused", () => {
  for (const p of [".pylintrc", "pylintrc", ".mkshrc", ".yashrc", ".wezterm.lua", ".alacritty.toml", ".claude.json",
    "authorized_keys", "lefthook.yaml", "Jenkinsfile", ".drone.yml", ".hammerspoon/init.lua", ".stack/config.yaml", ".opam/x"]) {
    assert.notEqual(sensitiveDownloadPathReason(p), null, p);
  }
});

test("a sync root inside a sensitive folder is itself sensitive", () => {
  assert.notEqual(sensitiveRootReason("/home/u/.ssh"), null);
  assert.notEqual(sensitiveRootReason("C:\\Users\\u\\.ssh"), null);
  assert.equal(sensitiveRootReason("/Users/u/dosya"), null);
  assert.equal(sensitiveRootReason("C:\\Users\\u\\dosya"), null);
});
