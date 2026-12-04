import { execFile } from "child_process";
import { writeFile } from "fs/promises";
import { longPath } from "./sync/paths.ts";

/**
 * Windows "Mark of the Web" for a file this app fetched from dosya.dev.
 *
 * A browser download carries a `Zone.Identifier` stream saying it came from
 * the internet, and SmartScreen, Office Protected View and the macro block
 * all key off it. Files the app wrote itself had none, so a teammate's
 * uploaded .exe or macro document opened from the app ran with no warning
 * (bounty 2026-12-04). Every path that writes a server file somewhere the
 * user then opens marks it here first.
 *
 * macOS has the same idea in the `com.apple.quarantine` attribute, which
 * makes Gatekeeper check an app or script before it first runs; browsers set
 * it on every download, so the app does too.
 *
 * Volumes without alternate data streams or extended attributes (FAT32,
 * exFAT, some network shares) cannot hold the mark; that is not an error
 * worth failing the download for.
 */
export function zoneIdentifier(hostUrl: string): string {
  let origin = "";
  try {
    origin = new URL(hostUrl).origin;
  } catch {
    // An unparseable base still gets ZoneId=3, just without the host line.
  }
  const lines = ["[ZoneTransfer]", "ZoneId=3"];
  if (origin && origin !== "null") lines.push(`HostUrl=${origin}/`);
  return lines.join("\r\n") + "\r\n";
}

/**
 * The quarantine value browsers write: flags 0081 (downloaded, not yet
 * approved), the time in hex seconds, and the agent name.
 */
export function quarantineValue(nowMs: number = Date.now()): string {
  return `0081;${Math.floor(nowMs / 1000).toString(16)};dosya;`;
}

function setQuarantineAttr(path: string, value: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/xattr", ["-w", "com.apple.quarantine", value, path], { timeout: 5000 }, (err) =>
      err ? reject(err) : resolve());
  });
}

export async function markFromInternet(
  filePath: string,
  hostUrl: string,
  platform: string = process.platform,
  // The stream name is 16 characters longer than the file's, so the long-path
  // prefix is decided on the full name, not inherited from the file path.
  write: (path: string, data: string) => Promise<void> = (p, d) => writeFile(longPath(p), d, "utf8"),
  quarantine: (path: string, value: string) => Promise<void> = setQuarantineAttr,
): Promise<boolean> {
  try {
    if (platform === "win32") {
      await write(`${filePath}:Zone.Identifier`, zoneIdentifier(hostUrl));
      return true;
    }
    if (platform === "darwin") {
      await quarantine(filePath, quarantineValue());
      return true;
    }
  } catch {
    // No streams or attributes on this volume; see the note above.
  }
  return false;
}
