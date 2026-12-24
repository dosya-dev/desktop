import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign, X509Certificate, type KeyObject } from "node:crypto";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import tls from "node:tls";
import { promisify } from "node:util";
import { HttpsProxyAgent } from "https-proxy-agent";

import { keepCertificateChecks } from "./dev-env.ts";

/**
 * A company network that signs every https connection again with an authority
 * of its own, seen from an installed copy. The connections are real, on this
 * machine only. "Installed on this computer" is a stand-in list: a test must
 * not put anything into the certificate store of the machine it runs on.
 */

// A developer's own shell may switch the checks off for this whole process.
delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
// "localhost" is one address here. With ::1 as a second one, a busy machine
// gives up on the first after 250 ms and fails on the other.
dns.setDefaultResultOrder("ipv4first");
net.setDefaultAutoSelectFamily(false);

// ── Certificates, written by hand: Node reads them but cannot make them ──

const der = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  const n = body.length;
  const size = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
};
const seq = (...parts: Buffer[]): Buffer => der(0x30, ...parts);
const oid = (hex: string): Buffer => der(0x06, Buffer.from(hex, "hex"));
const TRUE = der(0x01, Buffer.from([0xff]));
const ECDSA_WITH_SHA256 = seq(oid("2a8648ce3d040302"));
const commonName = (cn: string): Buffer => seq(der(0x31, seq(oid("550403"), der(0x0c, Buffer.from(cn)))));
const time = (ms: number): Buffer => der(0x17, Buffer.from(`${new Date(ms).toISOString().replace(/[-:T]/g, "").slice(2, 14)}Z`));
/** Basic constraints: this certificate may sign others. */
const MAY_SIGN = seq(oid("551d13"), TRUE, der(0x04, seq(TRUE)));
/** Subject alternative name: the one server this certificate is for. */
const forHost = (host: string): Buffer => seq(oid("551d11"), der(0x04, seq(der(0x82, Buffer.from(host)))));

const DAY = 24 * 60 * 60 * 1000;
const newKey = () => generateKeyPairSync("ec", { namedCurve: "P-256" });

function certificate(c: { subject: string; key: KeyObject; issuer: string; signedWith: KeyObject; extension: Buffer; ends?: number }): string {
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.concat([Buffer.from([1]), randomBytes(8)])),
    ECDSA_WITH_SHA256,
    commonName(c.issuer),
    seq(time(Date.now() - 30 * DAY), time(c.ends ?? Date.now() + 30 * DAY)),
    commonName(c.subject),
    c.key.export({ type: "spki", format: "der" }),
    der(0xa3, seq(c.extension)),
  );
  const signed = seq(tbs, ECDSA_WITH_SHA256, der(0x03, Buffer.from([0]), sign("sha256", tbs, c.signedWith)));
  return ["-----BEGIN CERTIFICATE-----", ...signed.toString("base64").match(/.{1,64}/g)!, "-----END CERTIFICATE-----", ""].join("\n");
}

/** An authority, and the certificates it hands out: for this machine unless told otherwise. */
function authority(name: string) {
  const own = newKey();
  const root = certificate({ subject: name, key: own.publicKey, issuer: name, signedWith: own.privateKey, extension: MAY_SIGN });
  const server = (o: { host?: string; ends?: number } = {}): https.ServerOptions => {
    const key = newKey();
    const leaf = certificate({
      subject: "dosya test server",
      key: key.publicKey,
      issuer: name,
      signedWith: own.privateKey,
      extension: forHost(o.host ?? "localhost"),
      ends: o.ends,
    });
    // Such a proxy sends its authority along, which is the case Node names SELF_SIGNED_CERT_IN_CHAIN.
    return { key: key.privateKey.export({ type: "pkcs8", format: "pem" }), cert: leaf + root };
  };
  return { root, server };
}

// ── Servers and the ways the app reaches them ──

const servers: http.Server[] = [];
async function listen(server: http.Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `localhost:${(server.address() as AddressInfo).port}`;
}
const site = async (options: https.ServerOptions): Promise<string> =>
  `https://${await listen(https.createServer(options, (_req, res) => res.end("hello")))}/`;

/** The company proxy as the system settings name it: https goes through it in a tunnel. */
const companyProxy = (): Promise<string> =>
  listen(http.createServer().on("connect", (req: http.IncomingMessage, client: net.Socket) => {
    const [host, port] = String(req.url).split(":");
    const target = net.connect(Number(port), host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      target.pipe(client).pipe(target);
    });
    target.on("error", () => client.destroy());
    client.on("error", () => target.destroy());
  }));

/** The status of the answer, or why there was none. */
const get = (url: string, agent: http.Agent): Promise<string> =>
  new Promise((done) => {
    https.get(url, { agent }, (res) => res.resume().on("end", () => done(String(res.statusCode))))
      .on("error", (err: NodeJS.ErrnoException) => done(err.code ?? err.message));
  });
const viaFetch = (url: string): Promise<string> =>
  fetch(url).then(
    async (res) => (await res.text(), String(res.status)),
    (err: Error & { cause?: { code?: string } }) => err.cause?.code ?? err.message,
  );

const agents: http.Agent[] = [];
const kept = <A extends http.Agent>(agent: A): A => (agents.push(agent), agent);
after(() => {
  for (const agent of agents) agent.destroy();
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
});

const NOT_IN_THIS_NODE = typeof tls.setDefaultCACertificates === "function" ? false : "this Node cannot change its list of authorities";

test("behind a company proxy, the certificates installed on this computer are accepted and all others still refused", { skip: NOT_IN_THIS_NODE }, async () => {
  const company = authority("Example Company Proxy");
  const stranger = authority("Somebody Else");
  const url = await site(company.server());
  // Made before the change, like the agents the sync client keeps for the whole run.
  const direct = kept(new https.Agent({ keepAlive: true }));
  const proxied = kept(new HttpsProxyAgent(`http://${await companyProxy()}`, { keepAlive: true }));
  const everyWay = async (to: string) => ({ direct: await get(to, direct), proxied: await get(to, proxied), fetch: await viaFetch(to) });
  const all = (answer: string) => ({ direct: answer, proxied: answer, fetch: answer });

  assert.deepEqual(await everyWay(url), all("SELF_SIGNED_CERT_IN_CHAIN"));

  const trusted = () => new Set(tls.getCACertificates("default").map((pem) => new X509Certificate(pem).fingerprint256));
  const publicAuthorities = trusted();
  const env: Record<string, string | undefined> = { NODE_TLS_REJECT_UNAUTHORIZED: "0" };
  keepCertificateChecks(true, env, {
    getCACertificates: (type) => (type === "system" ? [company.root] : tls.getCACertificates(type)),
    setDefaultCACertificates: tls.setDefaultCACertificates,
  });

  assert.deepEqual(await everyWay(url), all("200"));
  assert.deepEqual(await everyWay(await site(stranger.server())), all("SELF_SIGNED_CERT_IN_CHAIN"));
  assert.deepEqual(await everyWay(await site(company.server({ ends: Date.now() - DAY }))), all("CERT_HAS_EXPIRED"));
  assert.deepEqual(await everyWay(await site(company.server({ host: "other.example" }))), all("ERR_TLS_CERT_ALTNAME_INVALID"));

  assert.deepEqual(trusted(), publicAuthorities.add(new X509Certificate(company.root).fingerprint256));
});

/**
 * The sync engine is a process of its own and inherits this environment. Node
 * reads NODE_USE_SYSTEM_CA when a process starts, so a real one is started.
 */
test("a process started afterwards trusts them as well", { skip: NOT_IN_THIS_NODE }, async (t) => {
  const listed = async (env: Record<string, string | undefined>): Promise<{ system: number; trusted: number }> => {
    const script = `const tls = require("node:tls");
      const now = new Set(tls.getCACertificates("default"));
      const system = tls.getCACertificates("system");
      console.log(JSON.stringify({ system: system.length, trusted: system.filter((c) => now.has(c)).length }));`;
    const { stdout } = await promisify(execFile)(process.execPath, ["-e", script], { env: env as NodeJS.ProcessEnv });
    return JSON.parse(stdout);
  };
  const { NODE_USE_SYSTEM_CA: _own, NODE_OPTIONS: _options, ...machine } = process.env;

  const untouched: Record<string, string | undefined> = { ...machine };
  keepCertificateChecks(true, untouched);
  const ordinary = await listed(untouched);
  if (ordinary.trusted === ordinary.system) return t.skip("this machine has no certificates of its own");

  const env: Record<string, string | undefined> = { ...machine, NODE_TLS_REJECT_UNAUTHORIZED: "0" };
  keepCertificateChecks(true, env, { getCACertificates: () => [], setDefaultCACertificates: () => {} });
  const engine = await listed(env);
  assert.equal(engine.trusted, engine.system);
});
