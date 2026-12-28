// @vitest-environment node
/**
 * The delta cursor follows the server's clock (the listing's Date header),
 * not this computer's: a client ahead of the server used to miss every
 * change made in the gap until the next full listing (sync-engine audit, S2).
 *
 * A main-process suite: it runs in the node environment, where node:sqlite
 * (index-db.ts, in remote-client's import graph) stays external. Under the
 * default jsdom/client pipeline vitest 4 refuses to bundle that built-in.
 */
import { describe, expect, it } from "vitest";
import { RemotePoller } from "./remote-poller";
import { serverTimeOf } from "./remote-client";
import type { SyncPair } from "./types";

const pair: SyncPair = {
  id: "p", workspaceId: "ws", workspaceName: "W", remoteFolderId: "root", remoteFolderName: "Root",
  localPath: "/tmp/x", selectiveFolders: [], excludedPatterns: [], region: "auto", pollIntervalMs: 60_000,
  syncMode: "two-way", conflictStrategy: "keep-both", enabled: true, createdAt: 1,
};
const empty = { files: [], folders: [], deleted: { files: [], folders: [] }, truncated: false, foldersComplete: true };

describe("the delta cursor and the server's clock", () => {
  it("the next `since` is the server's time minus the overlap, and the skew is recorded", async () => {
    const serverNow = Math.floor(Date.now() / 1000) + 600; // the server is 10 minutes ahead
    const sinces: (number | undefined)[] = [];
    const client: any = {
      fetchSnapshotFast: async (_ws: string, _root: string | null, since?: number) => { sinces.push(since); return { ...empty, serverNow }; },
      rateBudget: { remaining: Infinity, resetAt: 0 },
    };
    const poller: any = new RemotePoller(client, pair);
    await poller.fetchSnapshot();
    await poller.fetchSnapshot();
    expect(sinces[0]).toBeUndefined(); // the first listing is a full one
    expect(sinces[1]).toBe(serverNow - 2);
    expect(poller.clockSkewS).toBeGreaterThanOrEqual(598);
    expect(poller.clockSkewS).toBeLessThanOrEqual(601);
  });

  it("without a server time (an older answer) the cursor is this computer's clock, as before", async () => {
    const sinces: (number | undefined)[] = [];
    const client: any = {
      fetchSnapshotFast: async (_ws: string, _root: string | null, since?: number) => { sinces.push(since); return { ...empty }; },
      rateBudget: { remaining: Infinity, resetAt: 0 },
    };
    const poller: any = new RemotePoller(client, pair);
    const before = Math.floor(Date.now() / 1000);
    await poller.fetchSnapshot();
    await poller.fetchSnapshot();
    expect(sinces[1]).toBeGreaterThanOrEqual(before - 2);
    expect(sinces[1]).toBeLessThanOrEqual(before + 1);
    expect(poller.clockSkewS).toBe(0);
  });

  it("reads the Date header as whole seconds and ignores a missing or broken one", () => {
    expect(serverTimeOf({ date: "Mon, 28 Dec 2026 04:00:00 GMT" })).toBe(Date.UTC(2026, 11, 28, 4) / 1000);
    expect(serverTimeOf({})).toBeUndefined();
    expect(serverTimeOf({ date: "yesterday-ish" })).toBeUndefined();
  });
});
