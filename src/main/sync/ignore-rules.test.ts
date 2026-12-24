import { test } from "node:test";
import assert from "node:assert/strict";
import {
  foldName, hasProtectedSegment, icloudStandInFor, icloudStandInName, ignoreReason, isProtectedName, isRemotePathIgnored,
  pathIgnoreTest, shouldIgnoreEntry, windowsUnsafePath, windowsUnsafeSegment,
  REMOTE_FOLDS_CASE,
} from "./ignore-rules.ts";

// The 2026-08 /usr report: the engine used to hard-code Linux system names
// (bin, lib, tmp, ...) matched at ANY depth, so syncing /usr silently dropped
// /usr/bin and friends, and a project's own bin/ folder never synced. Those
// names now live in the pair's visible excludedPatterns as "/bin"-style
// absolute entries; the engine keeps only technical rules.

test("system directory names are no longer ignored by bare name", () => {
  for (const name of ["bin", "sbin", "lib", "lib32", "lib64", "tmp", "boot", "snap", "mnt"]) {
    assert.equal(shouldIgnoreEntry(name, true, [], `/usr/${name}`), false, name);
  }
});

test("absolute patterns match only their exact path", () => {
  assert.equal(shouldIgnoreEntry("bin", true, ["/bin"], "/bin"), true);
  assert.equal(shouldIgnoreEntry("bin", true, ["/bin"], "/usr/bin"), false);
  assert.equal(shouldIgnoreEntry("bin", true, ["/bin/"], "/bin"), true);
  // Without an absolute path to compare (defensive callers), never matches.
  assert.equal(shouldIgnoreEntry("bin", true, ["/bin"]), false);
});

test("virtual filesystems are always skipped, at their real mount point only", () => {
  assert.equal(ignoreReason("proc", true, [], "/proc"), "virtual filesystem (always skipped)");
  assert.equal(ignoreReason("sys", true, [], "/sys"), "virtual filesystem (always skipped)");
  assert.equal(ignoreReason("proc", true, [], "/home/u/proc"), null);
  // A FILE named like one is not a mount point.
  assert.equal(ignoreReason("proc", false, [], "/proc"), null);
});

test("the modal's chips are the single source of truth", () => {
  // No hidden engine duplicate: removing the chip really syncs the folder.
  assert.equal(shouldIgnoreEntry("node_modules", true, [], "/p/node_modules"), false);
  assert.equal(shouldIgnoreEntry(".DS_Store", false, [], "/p/.DS_Store"), false);
  // With the chip present, name patterns still match at any depth.
  assert.equal(shouldIgnoreEntry("node_modules", true, ["node_modules"], "/p/a/b/node_modules"), true);
});

test("technical rules stay engine-level and carry their reason", () => {
  assert.equal(ignoreReason("photo.jpg.dosya-sync-tmp", false, []), "internal temp file");
  assert.equal(ignoreReason("~$report.docx", false, []), "transient lock file");
  assert.equal(ignoreReason(".~lock.report.odt#", false, []), "transient lock file");
  assert.equal(ignoreReason("notes.txt~", false, []), "editor backup file");
  // Directory names ending in ~ are real folders, same rule as before.
  assert.equal(ignoreReason("archive~", true, []), null);
});

test("pattern skips name the pattern, for the Activity log", () => {
  assert.equal(ignoreReason("app.log", false, ["*.log"], "/p/app.log"), 'excluded by pattern "*.log"');
  assert.equal(ignoreReason("bin", true, ["/bin"], "/bin"), 'excluded by pattern "/bin"');
});

test("AppleDouble sidecars (._*) are ignored by default - they are metadata, not the user's files", () => {
  // Field report 2026-09-02 (desktop #10): macOS writes "._photo.jpg" beside
  // files on non-HFS volumes (SMB, FAT, exFAT). Syncing them clutters every
  // other device with unreadable 4 KB files and they change on every touch.
  assert.equal(ignoreReason("._photo.jpg", false, []), "AppleDouble metadata file");
  assert.equal(shouldIgnoreEntry("._.DS_Store", false, [], "/Volumes/usb/._.DS_Store"), true);
  // A real file that merely starts with a dot and underscore elsewhere is fine.
  assert.equal(ignoreReason("_.txt", false, []), null);
  assert.equal(ignoreReason(".hidden", false, []), null);
  // Directories named that way are real folders.
  assert.equal(ignoreReason("._cache", true, []), null);
});

// Bounty 2026-11-07, recheck 2026-11-11: removing the ".git" chip (or a remote
// pass that never consulted it) let a workspace member write
// .git/hooks/pre-commit into a local repository. Git metadata is now a
// built-in rule that no exclude list can lift.
test(".git is always ignored, as a folder or a file, in any spelling", () => {
  assert.equal(ignoreReason(".git", true, [], "/p/.git"), "Git metadata (never synced)");
  // A .git FILE redirects Git to another metadata directory.
  assert.equal(shouldIgnoreEntry(".git", false, [], "/p/.git"), true);
  for (const alias of [".GIT", ".Git", ".g\u200Bit", ".git\uFEFF"]) {
    assert.equal(isProtectedName(alias), true, JSON.stringify(alias));
    assert.equal(shouldIgnoreEntry(alias, true, []), true, JSON.stringify(alias));
  }
  assert.equal(isProtectedName(".github"), false);
  assert.equal(isProtectedName("git"), false);
  assert.equal(hasProtectedSegment("src/.git/hooks/pre-commit"), true);
  assert.equal(hasProtectedSegment("src\\.GIT\\config"), true);
  assert.equal(hasProtectedSegment(".github/workflows/ci.yml"), false);
});

// Strix pentest 2026-12-01, F19: FAT, exFAT and NTFS fold `.git.`, `.git `,
// `.git::$INDEX_ALLOCATION` and the 8.3 name `GIT~1` onto `.git` wherever the
// volume is mounted (Linux's exfat/vfat drivers drop trailing dots too), so
// the protected-name gate matches them on every platform, not only win32.
test(".git aliases a FAT/exFAT/NTFS volume collapses are protected on every platform", () => {
  for (const alias of [".git.", ".GIT ", ".git. .", ".git::$INDEX_ALLOCATION", ".git:x", "GIT~1", "git~12", "Git~1.abc"]) {
    assert.equal(isProtectedName(alias), true, JSON.stringify(alias));
    assert.equal(hasProtectedSegment(`${alias}/hooks/pre-commit`), true, JSON.stringify(alias));
  }
  assert.equal(isRemotePathIgnored("GIT~1/hooks/pre-commit", false, [], "/root", false), true);
  assert.equal(isRemotePathIgnored(".git./hooks/pre-commit", false, [], "/root", false), true);
  for (const name of [".github", "gitlab~1", "digit~1", "notes~1.txt", ".", "~1"]) {
    assert.equal(isProtectedName(name), false, JSON.stringify(name));
  }
});

test("remote paths under .git are ignored with an empty exclude list", () => {
  assert.equal(isRemotePathIgnored(".git/hooks/pre-commit", false, [], "/root", false), true);
  assert.equal(isRemotePathIgnored("repo/.Git/config", false, [], "/root", false), true);
  assert.equal(isRemotePathIgnored("repo/src/main.ts", false, [], "/root", false), false);
});

test("case-folded excludes use NFC and full case folding", () => {
  // U+212A KELVIN SIGN lower-cases to k; U+017F LONG S only folds via upper case.
  assert.equal(foldName("\u212Aey"), "key");
  assert.equal(foldName("\u017Fecret"), "secret");
  assert.equal(shouldIgnoreEntry("\u212Aeys", true, ["keys"], "/p/\u212Aeys", true), true);
  assert.equal(shouldIgnoreEntry("\u017Fecrets", true, ["secrets"], "/p/x", true), true);
  // An NFD name meets an NFC pattern whether or not the filesystem folds case.
  const nfd = "cafe\u0301";
  assert.equal(shouldIgnoreEntry(nfd, true, ["caf\u00E9"], "/p/x", true), true);
  assert.equal(shouldIgnoreEntry(nfd, true, ["caf\u00E9"], "/p/x", false), true);
  // Case-sensitive filesystems keep case distinct for user patterns.
  assert.equal(shouldIgnoreEntry("Keys", true, ["keys"], "/p/x", false), false);
});

test("Windows alias spellings are refused on win32 only", () => {
  const refused = ["GIT~1", "PROGRA~1", "a:b.txt", ".git::$INDEX_ALLOCATION", ".git.", ".git ", "CON", "con.txt", "NUL.tar.gz", "COM1", "lpt9.log", "AUX "];
  for (const segment of refused) {
    assert.notEqual(windowsUnsafeSegment(segment, "win32"), null, segment);
    assert.equal(windowsUnsafeSegment(segment, "darwin"), null, segment);
    assert.equal(windowsUnsafeSegment(segment, "linux"), null, segment);
  }
  for (const segment of ["report.txt", "backup~2024.txt", "console.log", "COM10", ".gitignore", "notes~"]) {
    assert.equal(windowsUnsafeSegment(segment, "win32"), null, segment);
  }
  assert.match(windowsUnsafePath("GIT~1/hooks/pre-commit", "win32") ?? "", /GIT~1.*short/);
  assert.match(windowsUnsafePath("docs\\a:b.txt", "win32") ?? "", /reserves/);
  assert.equal(windowsUnsafePath("GIT~1/hooks/pre-commit", "darwin"), null);
});

test("the sync root's trash folder is never scanned, watched or written from the server", () => {
  assert.ok(ignoreReason(".dosya-trash", true));
  assert.ok(ignoreReason(".DOSYA-TRASH", true));
  assert.equal(isRemotePathIgnored(".dosya-trash/a.txt", false, [], "/u/Docs", true), true);
  assert.equal(isRemotePathIgnored("sub/.dosya-trash", true, [], "/u/Docs", false), true);
});

test("remote paths meet excludes case-folded whatever the OS, since the sync volume may fold case", () => {
  // Linux with an exFAT, vfat or SMB sync root folds case although FOLDS_CASE
  // is false there: NODE_MODULES/x would land in the excluded node_modules
  // (bounty 2026-12-04).
  const excludes = ["node_modules", "__pycache__", ".venv", ".env*"];
  for (const p of ["NODE_MODULES/leftpad/index.js", "app/__PYCACHE__/m.pyc", ".VENV/lib/x.pth", ".ENV", ".Env.local"]) {
    assert.equal(isRemotePathIgnored(p, false, excludes, "/mnt/nas/proj", REMOTE_FOLDS_CASE), true, p);
  }
  assert.equal(isRemotePathIgnored("src/Node_Modules.md", false, excludes, "/mnt/nas/proj", REMOTE_FOLDS_CASE), false);
});

// ── Patterns with a slash or a wildcard ─────────────────────────────

const ROOT = "/Users/me/Docs";

/** The files a pattern leaves out, on this computer or as they are named on the server. */
function leftOut(patterns: string[], files: string[], side: "here" | "server" = "here", root = ROOT): string[] {
  return files.filter((f) => isRemotePathIgnored(f, false, patterns, root, side === "server"));
}

function onPlatform<T>(platform: string, run: () => T): T {
  const real = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...real, value: platform });
  try { return run(); } finally { Object.defineProperty(process, "platform", real); }
}

test("one secret file, spelled the ways people spell it", () => {
  const top = "secret.txt";
  const sub = "sub/secret.txt";
  const spellings: [pattern: string, leavesOut: string[], onServer?: string[]][] = [
    ["secret.txt", [top, sub]],
    ["./secret.txt", [top]],
    ["**/secret.txt", [top, sub]],
    ["sub/secret.txt", [sub]],
    ["secret.txt  ", [top, sub]],
    ["*.txt", [top, sub]],
    ["*secret*", [top, sub]],
    ["sub", [sub]],
    ["sub/", [sub]],
    ["sub/*", [sub]],
    ["sub/**", [sub]],
    ["**/sub/**", [sub]],
    // A leading slash is a path on this computer, as in the default "/tmp".
    ["/secret.txt", []],
    ["/sub/secret.txt", []],
    ["/sub", []],
    ["/sub/", []],
    // A plain name is compared letter by letter with what is on the disk.
    ["SECRET.TXT", [], [top, sub]],
    // Not a language of its own: these are names, however odd.
    ["\\secret.txt", []],
    ["secret.txt # my note", []],
    ["secret[.]txt", []],
    ["secret.{txt,md}", []],
    ["!secret.txt", []],
  ];
  assert.equal(spellings.length, 22);
  for (const [pattern, here, onServer] of spellings) {
    assert.deepEqual(leftOut([pattern], [top, sub]), here, `${pattern}, here`);
    assert.deepEqual(leftOut([pattern], [top, sub], "server"), onServer ?? here, `${pattern}, server`);
  }
});

test("a pattern with a slash says where in the synced folder", () => {
  const cache = ["private/cache/a.txt", "private/cache/deep/b.txt"];
  const near = ["private/a.txt", "private/cached/a.txt", "private/cache.txt", "other/private/cache/a.txt", "cache/a.txt"];
  for (const pattern of ["private/cache/", "private/cache", "./private/cache/", "private//cache/", "private/./cache", "Private/Cache/"]) {
    assert.deepEqual(leftOut([pattern], [...cache, ...near]), cache, pattern);
    assert.equal(shouldIgnoreEntry("cache", true, [pattern], `${ROOT}/private/cache`, false, "private/cache"), true, pattern);
    assert.equal(shouldIgnoreEntry("private", true, [pattern], `${ROOT}/private`, false, "private"), false, pattern);
  }
  // What is in the folder, but not the folder.
  assert.deepEqual(leftOut(["private/cache/**"], [...cache, ...near]), cache);
  assert.equal(shouldIgnoreEntry("cache", true, ["private/cache/**"], `${ROOT}/private/cache`, false, "private/cache"), false);

  const files = ["a.tmp", "subfolder/a.tmp", "subfolder/B.TMP", "subfolder/a.tmp.txt", "subfolder/deep/a.tmp", "x/subfolder/a.tmp"];
  assert.deepEqual(leftOut(["subfolder/*.tmp"], files), ["subfolder/a.tmp", "subfolder/B.TMP"]);
  assert.deepEqual(leftOut(["subfolder/**/*.tmp"], files), ["subfolder/a.tmp", "subfolder/B.TMP", "subfolder/deep/a.tmp"]);
  assert.deepEqual(leftOut(["**/subfolder/*.tmp"], files), ["subfolder/a.tmp", "subfolder/B.TMP", "x/subfolder/a.tmp"]);

  assert.deepEqual(leftOut(["node_modules/"], ["node_modules/a.js", "app/node_modules/x/b.js", "app/node_modules.md", "app/my_node_modules/c.js"]),
    ["node_modules/a.js", "app/node_modules/x/b.js"]);
  // An NFD name on the disk, an NFC one in the list.
  assert.deepEqual(leftOut(["B\u00FCro/geheim/"], ["Bu\u0308ro/geheim/a.txt"]), ["Bu\u0308ro/geheim/a.txt"]);
});

test("a wildcard works anywhere in a name", () => {
  const files = ["my-secret-notes.txt", "sub/Secret.txt", "app.min.js", "app.js", "foo-1-bar", "foobar", "foo-bar.txt", "photo_1.jpg", "photo_12.jpg"];
  assert.deepEqual(leftOut(["*secret*"], files), ["my-secret-notes.txt", "sub/Secret.txt"]);
  assert.deepEqual(leftOut(["*.min.*"], files), ["app.min.js"]);
  assert.deepEqual(leftOut(["foo*bar"], files), ["foo-1-bar", "foobar"]);
  assert.deepEqual(leftOut(["photo_?.jpg"], files), ["photo_1.jpg"]);
});

test("a pattern that names nothing leaves nothing out", () => {
  const files = ["a.txt", "Makefile", "sub/b.txt", "sub/deep/c.txt", ".profile"];
  const nothing = [
    "", " ", "\t", "/", "//", "///", "./", ".", "..", "../", "././", "\\", ".\\", "\\\\", "*", "**", "***", "*.*", "?*", "*/", "**/", "*/*", "**/*", "./*", "./**", "*/**",
    "/*", "/**", "/Users/**", "/Users/me/**", ROOT, `${ROOT}/`, `${ROOT}/*`, `${ROOT}/**`, `${ROOT}/**/*`, "C:\\", "C:\\*", "C:\\**", "c:/", "/Users", "/Users/me",
  ];
  for (const platform of ["darwin", "linux", "win32"]) {
    onPlatform(platform, () => {
      for (const pattern of nothing) {
        for (const root of [ROOT, "/", "C:\\Users\\me\\Docs", "C:\\"]) {
          for (const side of ["here", "server"] as const) {
            assert.deepEqual(leftOut([pattern], files, side, root), [], `${JSON.stringify(pattern)} on ${platform} in ${root}, ${side}`);
          }
        }
      }
      // A list with something else in it that a person edited by hand.
      assert.deepEqual(leftOut([null, 7, {}, "a.txt"] as unknown as string[], files), ["a.txt"]);
    });
  }
});

test("a path on this computer: the whole path as before, and with wildcards below the synced folder", () => {
  const files = ["private/a.tmp", "private/b.txt", "private/deep/c.tmp", "tmp/d.txt", "bin/e"];
  assert.deepEqual(leftOut([`${ROOT}/private`], files), files.slice(0, 3));
  assert.deepEqual(leftOut([`${ROOT}/private/`], files), files.slice(0, 3));
  assert.deepEqual(leftOut([`${ROOT}/private/*.tmp`], files), ["private/a.tmp"]);
  assert.deepEqual(leftOut(["/tmp", "/bin", "/lib"], files), []);
  assert.deepEqual(leftOut(["/tmp", "/bin", "/lib"], files, "here", "/"), ["tmp/d.txt", "bin/e"]);
  // The server's PRIVATE lands in this computer's private where the disk folds case.
  assert.deepEqual(leftOut([`${ROOT}/private`], ["PRIVATE/a.txt"], "server"), ["PRIVATE/a.txt"]);
  assert.deepEqual(leftOut([`${ROOT}/private`], ["PRIVATE/a.txt"]), []);
});

test("on Windows a backslash is a slash, and a path starts with a drive or a server", () => {
  const files = ["private/cache/a.txt", "private/b.txt", "subfolder/c.tmp", "app/node_modules/d.js"];
  const cases: [pattern: string, leavesOut: string[]][] = [
    ["private\\cache\\", ["private/cache/a.txt"]],
    ["private\\\\cache", ["private/cache/a.txt"]],
    [".\\private", ["private/cache/a.txt", "private/b.txt"]],
    ["subfolder\\*.tmp", ["subfolder/c.tmp"]],
    ["node_modules\\", ["app/node_modules/d.js"]],
    ["C:\\Users\\me\\Docs\\private", ["private/cache/a.txt", "private/b.txt"]],
    ["c:\\users\\ME\\docs\\Private\\", ["private/cache/a.txt", "private/b.txt"]],
    ["C:/Users/me/Docs/subfolder/*.tmp", ["subfolder/c.tmp"]],
    ["D:\\Users\\me\\Docs\\private", []],
    ["\\private", []], // "\\x" is the top of the drive there, like "/x"
    ["/bin", []],
  ];
  onPlatform("win32", () => {
    for (const [pattern, expected] of cases) assert.deepEqual(leftOut([pattern], files, "here", "C:\\Users\\me\\Docs"), expected, pattern);
    assert.deepEqual(leftOut(["\\\\nas\\Share\\private"], files, "here", "\\\\nas\\share"), ["private/cache/a.txt", "private/b.txt"]);
    assert.deepEqual(leftOut(["\\\\nas\\share\\*\\cache"], files, "here", "\\\\nas\\share"), ["private/cache/a.txt"]);
  });
  // Elsewhere it is a character of the name.
  for (const platform of ["darwin", "linux"]) {
    onPlatform(platform, () => {
      assert.deepEqual(leftOut(["private\\cache"], ["private/cache/a.txt", "private\\cache"]), ["private\\cache"]);
    });
  }
});

test("plain names, endings, beginnings and full paths leave out exactly what they always did", () => {
  // The rules as they were before a slash meant anything.
  const before = (name: string, absPath: string, pattern: string, fold: boolean): boolean => {
    if (pattern.startsWith("/")) return absPath === (pattern.length > 1 && pattern.endsWith("/") ? pattern.slice(0, -1) : pattern);
    const [n, p] = fold ? [foldName(name), foldName(pattern)] : [name.normalize("NFC"), pattern.normalize("NFC")];
    return n === p || (p.startsWith("*.") && n.endsWith(p.slice(1))) || (p.endsWith("*") && !p.startsWith("*") && n.startsWith(p.slice(0, -1)));
  };
  const patterns = [
    "node_modules", ".git", ".env", ".env.local", ".DS_Store", "Thumbs.db", "__pycache__", "*.tmp", "*.swp", "*.log", ".Trash", "$RECYCLE.BIN",
    "desktop.ini", "*.part", "/bin", "/tmp", "/lost+found", "/Users/me/Docs/tmp", "/Users/me/Docs/sub/", "test_*", ".env*", "Cache", "a b", "[draft]", "caf\u00E9", "*.tar.gz", "*.",
  ];
  const names = [
    "node_modules", "Node_Modules", "node_modules.md", ".env", ".ENV", ".env.local", ".envrc", "a.tmp", "A.TMP", "tmp", "bin", "sub", "test_", "test_1", "Test_1", "my_test_1",
    "cache", "Cache", "a b", "[draft]", "d", "cafe\u0301", "x.tar.gz", "x.gz", "ends.", "$RECYCLE.BIN", "lost+found", "desktop.ini", "x.log.txt",
  ];
  let checked = 0;
  for (const pattern of patterns) {
    for (const name of names) {
      for (const dir of ["", "sub2/"]) {
        for (const root of [ROOT, ""]) {
          for (const fold of [false, true]) {
            const abs = `${root}/${dir}${name}`;
            if (pattern === ".git" || (fold && pattern.startsWith("/"))) continue; // never synced at all; tested above
            assert.equal(shouldIgnoreEntry(name, true, [pattern], abs, fold, `${dir}${name}`), before(name, abs, pattern, fold), `${pattern} and ${abs}, fold ${fold}`);
            checked++;
          }
        }
      }
    }
  }
  assert.ok(checked > 5_000, String(checked));
});

test("before a watcher has looked, only what holds for files and folders alike counts", () => {
  const judge = pathIgnoreTest(ROOT, ["private", "docs/*.tmp"]);
  assert.equal(judge("archive~", undefined), null); // a folder may be called that
  assert.equal(judge("archive~", true), null);
  assert.equal(judge("archive~", false), "editor backup file");
  assert.equal(judge("private", undefined), 'excluded by pattern "private"');
  assert.equal(judge("private/._x", undefined), 'excluded by pattern "private"');
  assert.equal(judge("docs/a.tmp", undefined), 'excluded by pattern "docs/*.tmp"');
  assert.equal(judge("", true), null); // the synced folder itself
  assert.equal(judge("../elsewhere", undefined), null);
});

test("the answers for folders are kept without changing any of them", () => {
  const judge = pathIgnoreTest(ROOT, ["b", "x/y/"]);
  const paths = ["a/b/c/d", "a/b", "a", "a/c/b/e", "a/c/f", "a/c", "x/y/z", "x/y", "x/yy/z", "x", "/a/b/", "a//b//c", "b"];
  for (const round of [1, 2]) {
    for (const p of round === 1 ? paths : [...paths].reverse()) {
      for (const isDir of [true, false]) {
        assert.equal(judge(p, isDir), pathIgnoreTest(ROOT, ["b", "x/y/"])(p, isDir), `${p} ${isDir}`);
      }
    }
  }
  assert.equal(judge("a/b/c/d", false), 'excluded by pattern "b"');
  assert.equal(judge("a/c/f", false), null);
});

test("a pattern full of wildcards is answered at once", () => {
  const started = Date.now();
  const name = "a".repeat(255);
  const deep = Array.from({ length: 60 }, () => "aaaa").join("/");
  assert.deepEqual(leftOut([`${"*a".repeat(120)}*b`, `${"**/a*/".repeat(60)}b`, `${"?*".repeat(100)}b`], [name, deep]), []);
  assert.ok(Date.now() - started < 1_000, `${Date.now() - started} ms`);
});

test("what iCloud leaves behind for a file it took off the disk is not a file of its own", () => {
  assert.equal(icloudStandInFor(".photo.jpg.icloud"), "photo.jpg");
  assert.equal(icloudStandInFor("..hidden.icloud"), ".hidden");
  assert.equal(icloudStandInFor(icloudStandInName("Ünal ß.pages")), "Ünal ß.pages");
  for (const own of [".icloud", "..icloud", "x.icloud", ".photo.jpg", "photo.icloud.jpg"]) assert.equal(icloudStandInFor(own), null, own);
  assert.match(ignoreReason(".photo.jpg.icloud", false)!, /iCloud/);
  assert.equal(ignoreReason(".photo.jpg.icloud", true), null);
  assert.equal(ignoreReason("x.icloud", false), null);
});
