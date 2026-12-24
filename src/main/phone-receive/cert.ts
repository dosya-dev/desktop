import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";

/**
 * The receiver's own TLS certificate.
 *
 * A phone on the same Wi-Fi talks to this computer over HTTPS, but no
 * authority can vouch for "the laptop at 192.168.1.7". The certificate is
 * self-signed instead and its SHA-256 travels in the QR code, so the phone
 * accepts exactly this one and nothing else on the network can stand in for it.
 *
 * Node can sign but not build a certificate, and shelling out to openssl is
 * not possible on Windows. The few DER structures a minimal X.509 v3
 * certificate needs are written out here.
 */

function der(tag: number, ...parts: Uint8Array[]): Buffer {
  const body = Buffer.concat(parts);
  const n = body.length;
  const length = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

const SEQUENCE = 0x30;
/** ecdsa-with-SHA256, 1.2.840.10045.4.3.2 */
const ECDSA_SHA256 = der(SEQUENCE, der(0x06, Buffer.from([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])));
/** commonName, 2.5.4.3 */
const COMMON_NAME = der(0x06, Buffer.from([0x55, 0x04, 0x03]));

const nameOf = (cn: string) =>
  der(SEQUENCE, der(0x31, der(SEQUENCE, COMMON_NAME, der(0x0c, Buffer.from(cn, "utf8")))));

/** GeneralizedTime, which covers years after 2049 where UTCTime does not. */
const timeOf = (d: Date) => der(0x18, Buffer.from(`${d.toISOString().replace(/[-:T]/g, "").slice(0, 14)}Z`, "ascii"));

export interface Identity {
  /** PKCS#8 PEM. Never leaves this computer. */
  key: string;
  cert: string;
}

function buildCertificate(publicKey: KeyObject, privateKey: KeyObject, now: Date): Buffer {
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40; // positive, and no leading zero byte
  const from = new Date(now.getTime() - 24 * 3600 * 1000);
  const to = new Date(now);
  to.setUTCFullYear(to.getUTCFullYear() + 20);
  const name = nameOf("dosya");
  const body = der(
    SEQUENCE,
    der(0xa0, der(0x02, Buffer.from([2]))), // v3
    der(0x02, serial),
    ECDSA_SHA256,
    name,
    der(SEQUENCE, timeOf(from), timeOf(to)),
    name,
    publicKey.export({ type: "spki", format: "der" }),
  );
  const signature = sign("sha256", body, privateKey);
  return der(SEQUENCE, body, ECDSA_SHA256, der(0x03, Buffer.from([0]), signature));
}

export function createIdentity(now = new Date()): Identity {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const cert = buildCertificate(publicKey, privateKey, now).toString("base64").match(/.{1,64}/g)!.join("\n");
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${cert}\n-----END CERTIFICATE-----\n`,
  };
}

/** SHA-256 of the certificate as it travels in the QR code. */
export function fingerprint(certPem: string): string {
  const raw = Buffer.from(certPem.replace(/-----[^-]+-----|\s/g, ""), "base64");
  return createHash("sha256").update(raw).digest("base64url");
}
