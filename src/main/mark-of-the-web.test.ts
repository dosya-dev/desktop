import { test } from "node:test";
import assert from "node:assert/strict";
import { markFromInternet, quarantineValue, zoneIdentifier } from "./mark-of-the-web.ts";

test("the mark is the internet zone with only the API origin as host", () => {
  assert.equal(zoneIdentifier("https://api.dosya.dev/api/files/x/download?t=secret"),
    "[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=https://api.dosya.dev/\r\n");
  assert.equal(zoneIdentifier("not a url"), "[ZoneTransfer]\r\nZoneId=3\r\n");
});

test("windows writes the Zone.Identifier stream next to the file", async () => {
  const writes: Array<[string, string]> = [];
  const ok = await markFromInternet("C:\\Users\\a\\Downloads\\setup.exe", "https://api.dosya.dev", "win32",
    async (p, d) => { writes.push([p, d]); });
  assert.equal(ok, true);
  assert.deepEqual(writes, [["C:\\Users\\a\\Downloads\\setup.exe:Zone.Identifier", zoneIdentifier("https://api.dosya.dev")]]);
});

test("macOS sets the quarantine attribute Gatekeeper checks", async () => {
  assert.match(quarantineValue(0x6000_0000 * 1000), /^0081;60000000;dosya;$/);
  const set: Array<[string, string]> = [];
  const ok = await markFromInternet("/Users/a/Downloads/tool.app", "https://api.dosya.dev", "darwin",
    async () => { throw new Error("no streams on macOS"); }, async (p, v) => { set.push([p, v]); });
  assert.equal(ok, true);
  assert.equal(set.length, 1);
  assert.equal(set[0][0], "/Users/a/Downloads/tool.app");
  assert.match(set[0][1], /^0081;[0-9a-f]+;dosya;$/);
});

test("macOS quarantine for real: the attribute lands on the file", { skip: process.platform !== "darwin" }, async () => {
  const { mkdtemp, writeFile: wf, rm } = await import("fs/promises");
  const { execFileSync } = await import("child_process");
  const { join } = await import("path");
  const { tmpdir } = await import("os");
  const dir = await mkdtemp(join(tmpdir(), "motw-"));
  const file = join(dir, "a.sh");
  await wf(file, "echo hi\n");
  assert.equal(await markFromInternet(file, "https://api.dosya.dev", "darwin"), true);
  assert.match(execFileSync("/usr/bin/xattr", ["-p", "com.apple.quarantine", file], { encoding: "utf8" }), /^0081;[0-9a-f]+;dosya;/);
  await rm(dir, { recursive: true, force: true });
});

test("linux writes nothing, and a volume without streams does not fail the download", async () => {
  let called = false;
  assert.equal(await markFromInternet("/tmp/a", "https://api.dosya.dev", "linux", async () => { called = true; }, async () => { called = true; }), false);
  assert.equal(called, false);
  assert.equal(await markFromInternet("/Volumes/USB/a", "https://api.dosya.dev", "darwin", undefined, async () => { throw new Error("ENOTSUP"); }), false);
  assert.equal(await markFromInternet("E:\\a.exe", "https://api.dosya.dev", "win32", async () => { throw new Error("EINVAL"); }), false);
});
