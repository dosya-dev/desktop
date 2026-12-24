import { test } from "node:test";
import assert from "node:assert/strict";
import { proxyFromChromium } from "./proxy-list.ts";

test("one entry answers with that proxy, or none", () => {
  assert.equal(proxyFromChromium("DIRECT"), null);
  assert.equal(proxyFromChromium("PROXY 10.0.0.5:8080"), "http://10.0.0.5:8080");
  assert.equal(proxyFromChromium("HTTPS proxy.corp:443"), "https://proxy.corp:443");
  assert.equal(proxyFromChromium("PROXY [fd00::1]:8080"), "http://[fd00::1]:8080");
  for (const kind of ["SOCKS", "SOCKS4", "SOCKS5"]) assert.equal(proxyFromChromium(`${kind} 127.0.0.1:1080`), null);
  for (const junk of ["", " ", ";", "PROXY", "PROXY ", "nonsense"]) assert.equal(proxyFromChromium(junk), null, JSON.stringify(junk));
});

test("a proxy script that names fallbacks answers with the first one we can use", () => {
  assert.equal(proxyFromChromium("PROXY 10.0.0.5:8080;DIRECT"), "http://10.0.0.5:8080");
  assert.equal(proxyFromChromium("PROXY 10.0.0.5:8080; PROXY 10.0.0.6:8080; DIRECT"), "http://10.0.0.5:8080");
  assert.equal(proxyFromChromium("SOCKS5 127.0.0.1:1080;PROXY 10.0.0.5:8080"), "http://10.0.0.5:8080");
  assert.equal(proxyFromChromium("DIRECT;PROXY 10.0.0.5:8080"), null);
  assert.equal(proxyFromChromium("SOCKS5 127.0.0.1:1080;DIRECT;PROXY 10.0.0.5:8080"), null);
  for (const answer of ["PROXY a:1;DIRECT", "https b:2 ; DIRECT;"]) assert.doesNotThrow(() => new URL(proxyFromChromium(answer)!));
});
