// @vitest-environment node
//
// vitest: remote-client.ts uses TS parameter properties (see vitest.config.ts).
//
// Strix pentest 2026-12-01, F17 (session fixation): the sync client fell back
// to a parent-domain session cookie (".dosya.dev") when the API host had none,
// and any sibling host can set one of those. It now sends only the API host's
// own cookie (session-cookie.ts isApiSessionCookie).
import { describe, expect, it } from "vitest";
import { RemoteClient } from "./remote-client";
import { NULL_ENV } from "./env-provider";

function clientWith(cookies: { name: string; value: string; domain: string }[]) {
  return new RemoteClient("https://api.dosya.dev", { ...NULL_ENV, getSessionCookies: async () => cookies } as any) as any;
}

describe("sync client session cookie", () => {
  it("never sends a parent-domain cookie, even when the API host has none", async () => {
    const c = clientWith([{ name: "dosya_session", value: "planted", domain: ".dosya.dev" }]);
    expect(await c.getSessionCookie()).toBeNull();
  });

  it("sends the API host's own cookie, preferring __Host- over a planted parent-domain one", async () => {
    const c = clientWith([
      { name: "dosya_session", value: "planted", domain: ".dosya.dev" },
      { name: "dosya_session", value: "legacy", domain: "api.dosya.dev" },
      { name: "__Host-dosya_session", value: "real", domain: "api.dosya.dev" },
    ]);
    expect(await c.getSessionCookie()).toBe("__Host-dosya_session=real");
  });

  it("falls back to the host's legacy cookie, not a sibling's", async () => {
    const c = clientWith([
      { name: "__Host-dosya_session", value: "sibling", domain: "app.dosya.dev" },
      { name: "dosya_session", value: "legacy", domain: "api.dosya.dev" },
    ]);
    expect(await c.getSessionCookie()).toBe("dosya_session=legacy");
  });
});
