/**
 * The proxy to use from what Chromium answers for an address, or null for a
 * direct connection. A proxy script can name fallbacks ("PROXY a:8080; DIRECT").
 * The first entry we can use counts. SOCKS is not one of them.
 */
export function proxyFromChromium(answer: string): string | null {
  for (const entry of answer.split(";")) {
    const [, kind, address] = /^\s*(DIRECT|PROXY|HTTPS)(?:\s+(\S+))?\s*$/i.exec(entry) ?? [];
    if (!kind) continue;
    if (kind.toUpperCase() === "DIRECT") return null;
    if (address) return `${kind.toUpperCase() === "HTTPS" ? "https" : "http"}://${address}`;
  }
  return null;
}
