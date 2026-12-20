import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync, rmSync, realpathSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { sensitiveRootLocation } from "./sensitive-root.ts";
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
