import { test } from "node:test";
import assert from "node:assert/strict";
import {
  fullyDecode,
  isWindowsNetworkOrDevicePath,
  probeDirectory,
  validateSyncDeepLinkPath,
} from "./deep-link-path.ts";

/**
 * Run with `npm run test:unit`. The `path` of a dosya://sync deep link is
 * attacker-chosen (any web page can navigate to the scheme). The Windows rules
 * are exercised on every OS through the injected platform.
 */

/** A probe that records every path it is asked about and says "directory". */
function recordingProbe() {
  const seen: string[] = [];
  return {
    seen,
    isDirectory: (p: string) => {
      seen.push(p);
      return true;
    },
  };
}

test("Windows network and device paths are refused before the filesystem is touched", async () => {
  const attacks = [
    "//10.255.255.1/share",
    "\\\\10.255.255.1\\share",
    "/\\10.255.255.1\\share",
    "\\/10.255.255.1/share",
    "//attacker.example/share/folder",
    "\\\\?\\UNC\\10.0.0.1\\share",
    "\\\\?\\C:\\Users\\me",
    "\\\\.\\C:\\Users\\me",
    "\\\\.\\pipe\\x",
    "//host@SSL@443/dav", // WebDAV redirector
    "\\\\host@80\\dav",
    // Refused in every encoding, whoever would decode them again.
    "%2F%2F10.255.255.1%2Fshare",
    "%5C%5C10.255.255.1%5Cshare",
    "%255C%255C10.255.255.1%255Cshare",
  ];
  for (const raw of attacks) {
    const probe = recordingProbe();
    assert.equal(await validateSyncDeepLinkPath(raw, probe.isDirectory, "win32"), null, raw);
    assert.deepEqual(probe.seen, [], `filesystem probed for ${raw}`);
  }
});

test("Windows local folders still pass, resolved", async () => {
  const probe = recordingProbe();
  assert.equal(
    await validateSyncDeepLinkPath("C:\\Users\\me\\Documents", probe.isDirectory, "win32"),
    "C:\\Users\\me\\Documents",
  );
  assert.equal(
    await validateSyncDeepLinkPath("C:/Users/me/My Photos", probe.isDirectory, "win32"),
    "C:\\Users\\me\\My Photos",
  );
  assert.equal(
    await validateSyncDeepLinkPath("D:\\work\\.\\repo", probe.isDirectory, "win32"),
    "D:\\work\\repo",
  );
  assert.deepEqual(probe.seen, [
    "C:\\Users\\me\\Documents",
    "C:\\Users\\me\\My Photos",
    "D:\\work\\repo",
  ]);
});

test("on macOS/Linux a leading double slash is just a local path", async () => {
  // POSIX has no UNC: //host/share is /host/share on the local disk.
  const probe = recordingProbe();
  assert.equal(await validateSyncDeepLinkPath("//host/share", probe.isDirectory, "darwin"), "/host/share");
  assert.equal(
    await validateSyncDeepLinkPath("/Users/john/Documents", probe.isDirectory, "linux"),
    "/Users/john/Documents",
  );
});

test("traversal, control characters, relative and malformed input are refused", async () => {
  for (const platform of ["win32", "darwin"] as const) {
    const cases = [
      "",
      "relative/path",
      "/Users/john/../../etc",
      "/Users/john/%2E%2E/etc",
      "/Users/john/%252E%252E/etc",
      "C:\\Users\\..\\Windows",
      "/Users/john\u0000/../etc",
      "/Users/%00john",
      "/" + "a".repeat(1001),
    ];
    for (const raw of cases) {
      const probe = recordingProbe();
      assert.equal(await validateSyncDeepLinkPath(raw, probe.isDirectory, platform), null, `${platform} ${raw}`);
      assert.deepEqual(probe.seen, [], `${platform} probed ${raw}`);
    }
  }
});

test("a path that is not an existing directory is refused, sync or async probe", async () => {
  assert.equal(await validateSyncDeepLinkPath("/nope", () => false, "linux"), null);
  assert.equal(await validateSyncDeepLinkPath("/nope", async () => false, "linux"), null);
  assert.equal(await validateSyncDeepLinkPath("/yes", async () => true, "linux"), "/yes");
});

test("isWindowsNetworkOrDevicePath", () => {
  assert.equal(isWindowsNetworkOrDevicePath("\\\\server\\share"), true);
  assert.equal(isWindowsNetworkOrDevicePath("//server/share"), true);
  assert.equal(isWindowsNetworkOrDevicePath("\\\\?\\UNC\\s\\x"), true);
  assert.equal(isWindowsNetworkOrDevicePath("C:\\Users"), false);
  assert.equal(isWindowsNetworkOrDevicePath("\\Users"), false);
  assert.equal(isWindowsNetworkOrDevicePath("C:\\\\double"), false);
});

test("fullyDecode collapses layers and refuses malformed or endless encodings", () => {
  assert.equal(fullyDecode("%252F"), "/");
  assert.equal(fullyDecode("plain"), "plain");
  assert.equal(fullyDecode("%E0%A4%A"), null);
  let deep = "/";
  for (let i = 0; i < 8; i++) deep = encodeURIComponent(deep);
  assert.equal(fullyDecode(deep), null);
});

test("probeDirectory answers from stat and never waits past its deadline", async () => {
  const dir = { isDirectory: () => true };
  const file = { isDirectory: () => false };
  assert.equal(await probeDirectory("/d", async () => dir), true);
  assert.equal(await probeDirectory("/f", async () => file), false);
  assert.equal(await probeDirectory("/x", async () => { throw new Error("ENOENT"); }), false);

  // A stat that never settles (a hung network or disk) gives up at the deadline.
  const started = Date.now();
  assert.equal(await probeDirectory("/hang", () => new Promise(() => {}), 50), false);
  assert.ok(Date.now() - started < 1000);
});

test("a percent sign in a folder's name is part of the name", async () => {
  for (const path of ["/Users/john/50% done", "/Users/john/a%20b", "/Users/john/report%2520final"]) {
    const probe = recordingProbe();
    assert.equal(await validateSyncDeepLinkPath(path, probe.isDirectory, "darwin"), path);
    assert.deepEqual(probe.seen, [path]);
  }
});
