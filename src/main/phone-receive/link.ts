import { networkInterfaces } from "node:os";

/** What the QR code says. The phone app opens it; the token never goes to a website. */
export function pairingLink(p: { hosts: string[]; port: number; fingerprint: string; token: string; name: string }): string {
  const q = new URLSearchParams({ v: "1", h: p.hosts.join(","), p: String(p.port), f: p.fingerprint, t: p.token, n: p.name });
  return `dosya://send-to-computer?${q.toString().replace(/\+/g, "%20")}`;
}

const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/;
/** Networks that exist only inside this computer, or that lead away from the room. */
const VIRTUAL = /^(utun|tun|tap|wg|docker|br-|veth|vmnet|vboxnet|vEthernet|virbr|awdl|llw|bridge)/i;

/**
 * This computer's addresses on the local network. It can have several (cable
 * and Wi-Fi), and only the phone can tell which it reaches, so all are offered.
 */
export function localAddresses(interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): string[] {
  const found: string[] = [];
  for (const [name, list] of Object.entries(interfaces)) {
    if (VIRTUAL.test(name)) continue;
    for (const a of list ?? []) {
      if (a.family === "IPv4" && !a.internal && PRIVATE.test(a.address)) found.push(a.address);
    }
  }
  // Self-assigned addresses last: they work only on a direct link.
  return found.sort((a, b) => Number(a.startsWith("169.254.")) - Number(b.startsWith("169.254."))).slice(0, 6);
}
