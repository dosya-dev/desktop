import nodePath from "path";

/**
 * Validation for the folder path carried by a `dosya://sync?path=...` deep
 * link.
 *
 * The link is attacker-reachable: any web page can navigate to a custom scheme,
 * so whatever comes out of here is untrusted input that ends up naming a
 * directory the app will offer to sync. The previous check was a literal
 * `folderPath.includes("..")` plus `isAbsolute`, which:
 *
 *  - missed double-encoded traversal (`%252E%252E` survives the single decode
 *    URLSearchParams performs and reaches the check as the harmless-looking
 *    literal `%2E%2E`); such a link is refused, but the path itself is taken as
 *    it was sent, decoded once, or a folder called "50%25" would become another,
 *  - missed Windows separators inside otherwise-clean segments,
 *  - never normalised, so the value handed to the renderer could still contain
 *    traversal segments, and
 *  - accepted paths that do not exist or are not directories at all.
 *
 *  - accepted Windows network paths (`//host/share`, `\\host\share`,
 *    `\\?\UNC\...`, `//host@SSL@443/dav`). Those are absolute and contain no
 *    `..`, so they reached the existence probe, and on Windows a `stat` of a UNC
 *    path opens an SMB (or WebDAV) connection to the named host and answers an
 *    authentication challenge with the user's NTLM credentials. The probe is
 *    also synchronous on the main process, so the app froze until the
 *    connection timed out. A sync deep link only ever names a local folder (the
 *    macOS Quick Action and Explorer integrations), so network paths are
 *    refused before any filesystem call.
 *
 * Returns the resolved absolute path, or null when the input must be rejected.
 * `isDirectory` is injected so the filesystem probe can be stubbed; `platform`
 * picks the path rules so the Windows rules can be tested on any OS.
 */

const MAX_PATH_CHARS = 1000;
/** Bound on repeated decoding, so a deeply nested encoding can't spin here. */
const MAX_DECODE_PASSES = 5;

/** Decode until the string stops changing, so multi-layer encodings collapse. */
export function fullyDecode(input: string): string | null {
  let current = input;
  for (let i = 0; i < MAX_DECODE_PASSES; i++) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      // Malformed percent-escape - refuse rather than guess.
      return null;
    }
    if (next === current) return current;
    current = next;
  }
  // Still changing after several passes: pathological input, refuse.
  return null;
}

/**
 * True for anything Windows would treat as a network or device path: UNC
 * (`\\server\share`, `//server/share`, any mix of slash directions), the
 * `\\?\` and `\\.\` namespaces (which include `\\?\UNC\server\share`),
 * and the WebDAV redirector form `\\server@SSL@443\path`. All of them begin
 * with two separators; a local drive path (`C:\...`) never does.
 */
/** How long the existence probe may take before the link is dropped. */
export const DIRECTORY_PROBE_TIMEOUT_MS = 3000;

/**
 * Asynchronous "is this an existing directory?" with a deadline. The stat runs
 * on libuv's thread pool, so a slow or hung filesystem never blocks the main
 * process; past the deadline the answer is "no" and the link is dropped.
 */
export function probeDirectory(
  p: string,
  stat: (p: string) => Promise<{ isDirectory(): boolean }>,
  timeoutMs = DIRECTORY_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((done) => {
    const timer = setTimeout(() => done(false), timeoutMs);
    stat(p).then(
      (st) => { clearTimeout(timer); done(st.isDirectory()); },
      () => { clearTimeout(timer); done(false); },
    );
  });
}

export function isWindowsNetworkOrDevicePath(p: string): boolean {
  return /^[\\/]{2}/.test(p);
}

export async function validateSyncDeepLinkPath(
  rawPath: string,
  isDirectory: (p: string) => boolean | Promise<boolean>,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  const isWindows = platform === "win32";
  const { isAbsolute, resolve, normalize } = isWindows ? nodePath.win32 : nodePath.posix;

  if (!rawPath || rawPath.length > MAX_PATH_CHARS) return null;

  // The link was decoded when it was read, so a "%" left in here belongs to the
  // folder's name. What it would spell if decoded again must be harmless too.
  const again = fullyDecode(rawPath);
  if (again !== null && again !== rawPath && !isPlainLocalPath(again, isWindows, isAbsolute)) return null;
  if (!isPlainLocalPath(rawPath, isWindows, isAbsolute)) return null;

  // normalize() first collapses any remaining oddities (`.` segments, repeated
  // separators); resolve() then produces the absolute form actually used.
  const resolved = resolve(normalize(rawPath));
  if (!isAbsolute(resolved)) return null;
  // Belt and braces: whatever normalisation did, the path handed to the probe
  // must still be a local one.
  if (isWindows && isWindowsNetworkOrDevicePath(resolved)) return null;

  // The strongest gate: a sync source that is not an existing directory is
  // never legitimate, whatever it spells.
  if (!(await isDirectory(resolved))) return null;

  return resolved;
}

function isPlainLocalPath(path: string, isWindows: boolean, isAbsolute: (p: string) => boolean): boolean {
  // A NUL truncates the path in some native calls, so "safe.txt\0/../../etc"
  // can validate as one thing and act as another. Other control characters
  // have no business in a path the user picked.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f]/.test(path)) return false;

  // Network paths go before ANY filesystem access: on Windows even a failed
  // stat of one connects out to the named host with the user's credentials.
  if (isWindows && isWindowsNetworkOrDevicePath(path)) return false;

  if (!isAbsolute(path)) return false;

  // Reject traversal on the SEGMENTS, so it catches both separators on every
  // platform rather than relying on a substring match.
  const segments = path.split(/[/\\]+/);
  return !segments.some((s) => s === "..");
}
