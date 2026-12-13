import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * sensitive-path.ts is a copy of the CLI's policy (its header says why). This
 * keeps the two from drifting: everything from SENSITIVE_DIRS down must be
 * the CLI file verbatim, and both must answer the same on every name either
 * table lists. Skipped where apps/cli is not checked out (the public desktop
 * mirror carries apps/desktop only).
 */
const DESKTOP = fileURLToPath(new URL("./sensitive-path.ts", import.meta.url));
const CLI = fileURLToPath(new URL("../../../../cli/src/sync/sensitive-path.ts", import.meta.url));
const skip = existsSync(CLI) ? false : "apps/cli is not checked out here";

/** The source from the SENSITIVE_DIRS doc comment to the end of the file. */
function policyBody(path: string): string {
  const src = readFileSync(path, "utf8");
  const at = src.indexOf("/**\n * A directory anywhere in the path");
  assert.ok(at >= 0, `no SENSITIVE_DIRS block in ${path}`);
  return src.slice(at);
}

test("the desktop copy is the CLI policy verbatim", { skip }, () => {
  assert.equal(policyBody(DESKTOP), policyBody(CLI),
    "apps/desktop/src/main/sync/sensitive-path.ts drifted from apps/cli/src/sync/sensitive-path.ts: copy the CLI file's body again");
});

test("both copies answer the same on every listed name", { skip }, async () => {
  const desktop = await import("./sensitive-path.ts");
  const cli = await import(CLI);
  // Every quoted name in either table, as a folder above a file, as a file,
  // and as a folder being created.
  const names = new Set<string>();
  for (const m of policyBody(DESKTOP).replace(/^\s*\/\/.*$/gm, "").matchAll(/"([^"\n]+)"/g)) names.add(m[1]);
  assert.ok(names.size > 100, "table names were not found");
  for (const n of names) {
    for (const p of [`${n}/x`, `a/${n}`, n]) {
      assert.equal(desktop.sensitiveDownloadPathReason(p), cli.sensitiveDownloadPathReason(p), p);
      assert.equal(
        desktop.sensitiveDownloadPathReason(p, { directory: true }),
        cli.sensitiveDownloadPathReason(p, { directory: true }),
        `${p} (folder)`,
      );
    }
  }
});
