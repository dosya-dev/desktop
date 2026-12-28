/**
 * Sync-engine audit, Phase 3 follow-ups: the bench (scripts/sync-bench) showed
 * two things the unit harness could not, because FakeCloud's sync-flag call is
 * a no-op while the real server bumps `updated_at` on it
 * (apps/api/src/lib/repo-d1/files.ts setSyncFlag) and the real upload answer
 * carries no updated_at (apps/api/src/lib/upload/body-pipeline.ts uploadedFile).
 *
 * These tests make FakeCloud behave like the real server in exactly those two
 * ways and record what the engine then does. Tests named DOCUMENTS assert the
 * current behaviour, which the audit flags, not the wanted one.
 * Not part of the app's test suite (see vitest.audit.config.ts).
 */
import { rename, readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeCloud, LivePair, sleep, until } from "./live-pair.testing";

let live: LivePair | null = null;
afterEach(async () => { await live?.close(); live = null; });

/** Make the pair's client answer like production: upload answers carry no updated_at, the sync flag bumps updated_at into the NEXT second. */
function likeProduction(cloud: FakeCloud): (engine: any) => void {
  return (engine) => {
    const c = engine.client;
    const bump = (id: string) => { const f = cloud.files.get(id); if (f) f.updatedAt = Math.floor(Date.now() / 1000) + 1; };
    const upload = c.uploadFile.bind(c);
    c.uploadFile = async (...a: any[]) => { const r = await upload(...a); delete r.updatedAt; return r; };
    c.setFileSyncFlag = async (id: string) => bump(id);
    c.batchSetFileSyncFlags = async (ids: string[]) => ids.forEach(bump);
  };
}
const fetches = (cloud: FakeCloud) => cloud.calls.filter((c) => c.startsWith("fetch")).length;

describe("sync-flag echo (MEASURED in the bench, reproduced here)", () => {
  it("two-way does NOT download its own upload back when the sync flag bumps updated_at (S1, FIXED by remoteContentChanged)", async () => {
    const cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    live.prepare = likeProduction(cloud);
    await live.save("a.txt", "hello");
    await live.start();
    await live.idle();
    expect(cloud.find("a.txt")?.bytes.toString()).toBe("hello");
    await sleep(1100); // the flag's second has come
    await live.nextPoll();
    await live.twoMoreCycles();
    // Rule 10: 0 fetches in the whole test, the only file was written here. Before the fix the row
    // looked "remotely changed" (planner.ts compared updatedAt) and was fetched again.
    expect(fetches(cloud)).toBe(0);
    expect(cloud.calls.filter((c) => c.startsWith("send")).length).toBe(1); // but it is not sent again (no loop)
    expect((await live.disk())["a.txt"]).toBe("hello");
  });

  it("without the bump (FakeCloud as shipped) nothing is fetched back", async () => {
    const cloud = new FakeCloud();
    live = await LivePair.create(cloud, "two-way");
    await live.save("a.txt", "hello");
    await live.start();
    await live.idle();
    await sleep(1100);
    await live.nextPoll();
    await live.twoMoreCycles();
    expect(fetches(cloud)).toBe(0);
  });

  it("PROBE: folder rename with a delta poll landing mid-way (bench saw 41 of 100 old files come back)", async () => {
    const outcomes: string[] = [];
    for (const delayMs of [0, 400]) {
      const cloud = new FakeCloud();
      live = await LivePair.create(cloud, "two-way", { pair: { pollIntervalMs: 600_000 } });
      live.prepare = likeProduction(cloud);
      for (let i = 0; i < 60; i++) await live.save(`photos/d${i % 3}/p${i}.txt`, `photo ${i}`);
      await live.start();
      await live.idle();
      await sleep(1100);
      await rename(join(live.root, "photos"), join(live.root, "shots"));
      await sleep(delayMs);
      live.rt.poller.triggerNow();
      await live.idle();
      await live.twoMoreCycles();
      await live.nextPoll();
      await live.twoMoreCycles();
      const top = (await readdir(live.root)).sort();
      const serverOld = [...cloud.files.values()].filter((f) => { let d = cloud.folders.get(f.folderId); while (d && d.parent_id && d.parent_id !== "root") d = cloud.folders.get(d.parent_id); return d?.name === "photos"; }).length;
      const disk = await live.disk();
      const notices = [...(live.rt.notices?.keys() ?? [])].join("+");
      const serverPaths = [...cloud.files.values()].map((f) => { const segs = [f.name]; let d = cloud.folders.get(f.folderId); while (d) { segs.unshift(d.name); d = d.parent_id ? cloud.folders.get(d.parent_id) : undefined; } return segs.join("/"); });
      const oldPaths = serverPaths.filter((p) => p.includes("/photos/") || p.startsWith("photos/")).length;
      outcomes.push(`delay ${delayMs} ms: notices=${notices} serverOldPaths=${oldPaths} pendingDeletion=${!!live.rt.pendingDeletion} sample=${serverPaths.slice(0, 2).join(" ")}`);
      outcomes.push(`delay ${delayMs} ms: disk top=${top.join(",")} oldOnDisk=${Object.keys(disk).filter((p) => p.startsWith("photos/")).length} newOnDisk=${Object.keys(disk).filter((p) => p.startsWith("shots/")).length} serverOld=${serverOld} serverTotal=${cloud.files.size} sends=${cloud.calls.filter((c) => c.startsWith("send")).length} fetches=${fetches(cloud)}`);
      await live.close(); live = null;
    }
    console.log("[audit] rename probe:\n" + outcomes.join("\n"));
    expect(outcomes.length).toBe(4);
  }, 120_000);

  it("PROBE: a single-file rename and a folder rename — which one uses the move API?", async () => {
    const out: string[] = [];
    for (const kind of ["file", "folder"] as const) {
      const cloud = new FakeCloud();
      live = await LivePair.create(cloud, "two-way", { pair: { pollIntervalMs: 600_000 } });
      const batches: string[] = [];
      live.prepare = (engine) => { likeProduction(cloud)(engine); const orig = engine.handleLocalChanges.bind(engine); engine.handleLocalChanges = (pairId: string, events: any[]) => { batches.push(events.map((e) => `${e.type}:${e.path.split("/").slice(-2).join("/")}`).join(",")); return orig(pairId, events); }; };
      for (let i = 0; i < 6; i++) await live.save(`photos/p${i}.txt`, `photo number ${i} with some bytes to make it bigger than nothing`);
      await live.start();
      await live.idle();
      await sleep(1100);
      const sends0 = cloud.calls.filter((c) => c.startsWith("send")).length;
      if (kind === "file") await rename(join(live.root, "photos/p0.txt"), join(live.root, "photos/q0.txt"));
      else await rename(join(live.root, "photos"), join(live.root, "shots"));
      await live.idle();
      await live.twoMoreCycles();
      const calls = cloud.calls.slice(0);
      out.push(`${kind} rename batches: ${batches.join("  ||  ")}`);
      out.push(`${kind} rename: sends=${cloud.calls.filter((c) => c.startsWith("send")).length - sends0} renames=${calls.filter((c) => c.startsWith("rename")).length} moves=${calls.filter((c) => c === "").length} deletes=${calls.filter((c) => c.startsWith("delete")).length} fetches=${fetches(cloud)} notices=${[...(live.rt.notices?.keys() ?? [])].join("+")} serverFiles=${cloud.files.size}`);
      await live.close(); live = null;
    }
    console.log("[audit] move API probe:\n" + out.join("\n"));
    expect(out.length).toBe(4); // two lines per kind
  }, 120_000);
});
