/**
 * Sync-engine audit, Phase 8: what the fuzz harness (scripts/sync-fuzz) found,
 * pinned deterministically. Tests named DOCUMENTS assert today's behaviour,
 * which is wrong; they flip when the fix lands.
 * Not part of the app's test suite: the `.audit.ts` suffix keeps both runners (vitest include list, `npm run test:unit` glob) away; run with `npx vitest run --config vitest.audit.config.ts`.
 */
import { afterEach, describe, expect, it } from "vitest";
import { FakeCloud, LivePair } from "./live-pair.testing";

let live: LivePair | null = null;
afterEach(async () => { await live?.close(); live = null; });

describe("F22: a folder another device created has no folder row here", () => {
  it("an edit inside a folder that arrived by download uploads (fuzz seed 1; FIXED by remoteFolderIdAt)", async () => {
    const cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    await live.start();
    await live.idle();
    // Another device makes a folder with a file in it; this one downloads it.
    cloud.putAt("docs/a.txt", "v1");
    await live.nextPoll();
    expect((await live.disk())["docs/a.txt"]).toBe("v1");
    // The user edits the downloaded file here.
    await live.save("docs/a.txt", "v2");
    await live.idle();
    await live.twoMoreCycles();
    // Before the fix the upload waited for a folder row that never came ("Parent folder "docs" is not on the server yet").
    expect(cloud.tree()["docs/a.txt"]).toBe("v2");
    expect(live.errors()).toEqual([]);
  });

  it("the same after a restart, when the folder arrives in the initial reconcile (always worked: the first sync seeds folder rows)", async () => {
    const cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    await live.start();
    await live.idle();
    await live.engine.stop();
    cloud.putAt("docs/a.txt", "v1");
    await live.start();
    await live.idle();
    expect((await live.disk())["docs/a.txt"]).toBe("v1");
    await live.save("docs/a.txt", "v2");
    await live.idle();
    await live.twoMoreCycles();
    expect(cloud.tree()["docs/a.txt"]).toBe("v2");
    expect(live.errors()).toEqual([]);
  });

  it("a NEW file in a folder that arrived by download uploads into that folder", async () => {
    const cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    await live.start();
    await live.idle();
    cloud.putAt("docs/a.txt", "v1");
    await live.nextPoll();
    await live.save("docs/b.txt", "new");
    await live.idle();
    await live.twoMoreCycles();
    expect(cloud.tree()).toEqual({ "docs/a.txt": "v1", "docs/b.txt": "new" });
    expect(live.errors()).toEqual([]);
  });
});
