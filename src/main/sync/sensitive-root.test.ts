import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync, rmSync, realpathSync } from "fs";
import { join } from "path";
import { homedir, tmpdir } from "os";
import { sensitiveMoveReason, sensitiveRootLocation, sensitiveWriteReason } from "./sensitive-root.ts";
import { sensitiveRootReason } from "./sensitive-path.ts";

// Bounty report 2026-12-20 (ct_D1Uy): a pair root replaced by a symlink to
// ~/.ssh after pairing. The lexical check passed it, the sync walk followed
// it, and collaborator files landed in ~/.ssh.
test("a pair root that is a symlink to .ssh is a sensitive location", { skip: process.platform === "win32" }, () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "dosya-root-")));
  try {
    mkdirSync(join(home, ".ssh"));
    symlinkSync(join(home, ".ssh"), join(home, "linkroot"));
    const link = join(home, "linkroot");
    // The bare lexical check the report beat.
    assert.equal(sensitiveRootReason(link), null);
    assert.match(String(sensitiveRootLocation(link)), /\.ssh/);
    // Inside the linked folder too.
    mkdirSync(join(home, ".ssh", "sub"));
    assert.match(String(sensitiveRootLocation(join(link, "sub"))), /\.ssh/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a plain root, a missing root and a link to a plain folder stay allowed", { skip: process.platform === "win32" }, () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "dosya-root-")));
  try {
    mkdirSync(join(home, "Documents"));
    symlinkSync(join(home, "Documents"), join(home, "docs-link"));
    assert.equal(sensitiveRootLocation(join(home, "Documents")), null);
    assert.equal(sensitiveRootLocation(join(home, "docs-link")), null);
    assert.equal(sensitiveRootLocation(join(home, "not-there")), null);
    assert.match(String(sensitiveRootLocation(join(home, ".ssh"))), /\.ssh/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// A root of <repo>/.github makes a plain workflows/ci.yml a live workflow, and
// a root of <vault>/.obsidian makes a plain plugins/x/main.js run in the notes
// app. Neither half is sensitive alone.
test("a location split between the pair root and the server's path is sensitive", () => {
  for (const [root, path] of [
    ["/home/me/site/.github", "workflows/ci.yml"],
    ["/home/me/site/.github", "actions/setup/action.yml"],
    ["/Users/me/Library", "LaunchAgents/x.plist"],
    ["/data/Start Menu/Programs", "Startup/x.lnk"],
    ["/home/me/vault/.obsidian", "plugins/x/main.js"],
    ["/home/me/vault/.obsidian", "community-plugins.json"],
    // Each half alone is still judged as before.
    ["/home/me/.ssh", "authorized_keys"],
    ["/home/me/site", ".vscode/tasks.json"],
  ]) {
    assert.notEqual(sensitiveWriteReason(root, path), null, `${root} + ${path}`);
  }
  assert.notEqual(sensitiveWriteReason("/home/me/site/.github", "workflows", { directory: true }), null);
  assert.equal(sensitiveWriteReason("/home/me/site/.github", "workflows"), null);
});

test("cloud folders, projects with an ordinary name and the files beside a run stay allowed", () => {
  for (const [root, path] of [
    ["/Users/me/Library/CloudStorage/Dosya-me", "Scripts/build.sh"],
    ["/Users/me/Library/CloudStorage/Dosya-me/Work", "workflows/ci.yml"],
    ["/Users/me/code/library", "scripts/build.sh"],
    ["/Users/me/code/library", "services/api.ts"],
    ["/Users/me/code/powershell", "Modules/Tools/Tools.psm1"],
    ["/home/me/site/.github", "ISSUE_TEMPLATE/bug.md"],
    ["/home/me/vault/.obsidian", "themes/Minimal/theme.css"],
    ["/home/me/vault/.obsidian", "workspace.json"],
    ["/home/me/dosya", "notes.txt"],
  ]) {
    assert.equal(sensitiveWriteReason(root, path), null, `${root} + ${path}`);
    assert.equal(sensitiveWriteReason(root, path, { directory: true }), null, `${root} + ${path} (folder)`);
  }
});

test("the folder a pair root links to is judged together with the path", { skip: process.platform === "win32" }, () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "dosya-root-")));
  try {
    mkdirSync(join(home, "site", ".github"), { recursive: true });
    symlinkSync(join(home, "site", ".github"), join(home, "ci"));
    assert.match(String(sensitiveWriteReason(join(home, "ci"), "workflows/ci.yml")), /\.github\/workflows/);
    assert.equal(sensitiveWriteReason(join(home, "ci"), "CODEOWNERS"), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// A rename on the server that only takes a protected file along with the
// folder around it brings nothing new: the file is here already.
test("a protected file may follow its folder, and nothing else may become one", () => {
  const root = "/home/me/dosya";
  for (const [from, to] of [
    ["Notes/.obsidian/plugins/x/main.js", "Wiki/.obsidian/plugins/x/main.js"],
    [".obsidian/community-plugins.json", "Archive/Notes/.obsidian/community-plugins.json"],
    ["a/.env", "b/.env"],
    ["old/.vscode/settings.json", "new/.vscode/settings.json"],
    ["notes.txt", "todo.txt"],
  ]) {
    assert.equal(sensitiveMoveReason(root, from, to), null, `${from} -> ${to}`);
  }
  for (const [from, to] of [
    ["notes.txt", ".bashrc"],
    ["x/main.js", ".obsidian/plugins/x/main.js"],
    [".obsidian/plugins/a/main.js", ".obsidian/plugins/b/main.js"],
    [".obsidian-old/plugins/x/main.js", ".obsidian/plugins/x/main.js"],
    ["old/.vscode/x/tasks.json", "new/.vscode/tasks.json"],
  ]) {
    assert.equal(sensitiveMoveReason(root, from, to), sensitiveWriteReason(root, to), `${from} -> ${to}`);
    assert.notEqual(sensitiveMoveReason(root, from, to), null, `${from} -> ${to}`);
  }
});

test("nothing moves under a root that is a protected place itself, or into the home folder", { skip: process.platform === "win32" }, () => {
  assert.notEqual(sensitiveMoveReason("/home/me/site/.github", "workflows/ci.yml", "workflows/release.yml"), null);
  assert.notEqual(sensitiveMoveReason("/home/me/vault/.obsidian", "plugins/a/.env", "plugins/b/.env"), null);
  assert.notEqual(sensitiveMoveReason(homedir(), "backup/.bashrc", ".bashrc"), null);
  assert.equal(sensitiveMoveReason(homedir(), "code/a/.env", "code/b/.env"), null);
  const base = realpathSync(mkdtempSync(join(tmpdir(), "dosya-root-")));
  try {
    symlinkSync(homedir(), join(base, "link"));
    assert.notEqual(sensitiveMoveReason(join(base, "link"), "backup/.bashrc", ".bashrc"), null);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
