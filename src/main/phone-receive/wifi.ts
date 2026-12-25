import { execFile } from "node:child_process";
import { networkInterfaces } from "node:os";

/**
 * Whether this computer talks to the phone over 2.4 GHz Wi-Fi, which is ten
 * times slower than 5 GHz in practice. Only ever used for a hint, so every
 * doubt (a cable, a sandbox, a system in another language) is a "no".
 */

/** `system_profiler SPAirPortDataType`: the interface, then the network it is on. */
export function macIsSlowBand(out: string, iface: string): boolean {
  const start = out.search(new RegExp(`^ {8}${iface.replace(/[^\w]/g, "")}:$`, "m"));
  if (start < 0) return false;
  const current = /Current Network Information:([\s\S]*?)(?:Other Local Wi-Fi Networks:|$)/.exec(out.slice(start))?.[1] ?? "";
  return /^\s*Channel: \d+ \(2GHz/m.test(current);
}

/** `netsh wlan show interfaces`. Windows translates the labels, so only the value is read. */
export const windowsIsSlowBand = (out: string): boolean => /:\s*2[.,]4\s*GHz\s*$/m.test(out);

/** `iw dev <iface> link`: "freq: 2437" (newer versions add ".0"). */
export const linuxIsSlowBand = (out: string): boolean => /^\s*freq:\s*24\d\d(\.\d+)?\s*$/m.test(out);

const run = (file: string, args: string[]) => new Promise<string>((resolve) => {
  execFile(file, args, { timeout: 15_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => resolve(err ? "" : stdout));
});

/** `address`: the one of ours that the phone is connected to. */
export async function isOnSlowBand(address: string): Promise<boolean> {
  const iface = Object.entries(networkInterfaces()).find(([, list]) => list?.some((a) => a.address === address))?.[0];
  if (!iface) return false;
  if (process.platform === "darwin") return macIsSlowBand(await run("/usr/sbin/system_profiler", ["SPAirPortDataType"]), iface);
  if (process.platform === "win32") {
    // The adapter's name is the interface's: a cable has no section of its own.
    // Not from %SystemRoot%, which whoever starts the app can set. Windows on
    // another drive only misses the hint.
    const out = await run("C:\\Windows\\System32\\netsh.exe", ["wlan", "show", "interfaces"]);
    return out.split(/\r?\n\s*\r?\n/).some((part) => part.includes(iface) && windowsIsSlowBand(part));
  }
  return linuxIsSlowBand(await run("iw", ["dev", iface, "link"]));
}
