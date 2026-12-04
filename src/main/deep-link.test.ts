import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { macProtocolRepairNeeded } from "./deep-link.ts";

/**
 * macOS keeps whichever app last asked Launch Services for a scheme. The
 * dosya.dev Cyberduck profile listed `dosya` under Schemes until 2026-11-12, so
 * every Mac that loaded it sent dosya://auth/callback to Cyberduck, and the
 * app never noticed because it trusted Info.plist. A packaged launch now
 * claims the scheme back; a dev launch must not, because registering the bare
 * Electron binary would break the link worse than any other app could.
 */
describe("macProtocolRepairNeeded", () => {
  it("repairs a packaged app that lost the scheme to another app", () => {
    assert.equal(macProtocolRepairNeeded({ isPackaged: true, isDefaultClient: false }), true);
  });
  it("leaves a packaged app alone when it already holds the scheme", () => {
    assert.equal(macProtocolRepairNeeded({ isPackaged: true, isDefaultClient: true }), false);
  });
  it("never registers an unpackaged Electron binary", () => {
    assert.equal(macProtocolRepairNeeded({ isPackaged: false, isDefaultClient: false }), false);
    assert.equal(macProtocolRepairNeeded({ isPackaged: false, isDefaultClient: true }), false);
  });
});
