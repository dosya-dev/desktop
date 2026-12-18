/**
 * What the app calls the machine it runs on, for copy such as "On this Mac":
 * a Mac on macOS, a PC on Windows, a computer on Linux and anywhere unknown.
 *
 * main.tsx stamps the main process's `process.platform` on <html> before the
 * first render (data-platform), so this is synchronous and right from the
 * first paint. navigator.platform is only the fallback for a window that
 * never went through main.tsx (tests, a detached page).
 */
export type DeviceKind = "mac" | "pc" | "computer";

export function deviceKind(
  platform: string | undefined = typeof document !== "undefined" ? document.documentElement.dataset.platform : undefined,
): DeviceKind {
  const p = platform || (typeof navigator !== "undefined" ? navigator.platform : "");
  if (p === "darwin" || /^mac/i.test(p)) return "mac";
  if (p === "win32" || /^win/i.test(p)) return "pc";
  return "computer";
}
