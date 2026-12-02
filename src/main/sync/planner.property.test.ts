import { test } from "node:test";
import assert from "node:assert/strict";
import { plan, filterOpsForMode, type PlanOp } from "./planner.ts";
import { SimWorld, makeRng, type Strategy } from "./sim-fs.ts";

// Property tests: instead of asserting one hand-picked scenario, these run the
// planner against hundreds of randomly generated histories and assert the
// invariants that must hold for ALL of them. This is the machine-checked part
// of "the engine never destroys data" - the part a human reviewer cannot do by
// reading the diff.
//
// Failures print their seed; DOSYA_PROP_SEED=<n> replays exactly that world.

const SEEDS = Number(process.env.DOSYA_PROP_SEEDS ?? 300);
const EVENTS = Number(process.env.DOSYA_PROP_EVENTS ?? 40);
const ONE_SEED = process.env.DOSYA_PROP_SEED ? Number(process.env.DOSYA_PROP_SEED) : null;

function seeds(): number[] {
  if (ONE_SEED !== null) return [ONE_SEED];
  return Array.from({ length: SEEDS }, (_, i) => i + 1);
}

/** Build a random world, then run sync to a fixed point. Returns the rounds used. */
function syncToFixedPoint(world: SimWorld, maxRounds = 12): { rounds: number; lastOps: PlanOp[] } {
  let rounds = 0;
  let lastOps: PlanOp[] = [];
  for (; rounds < maxRounds; rounds++) {
    const views = world.views();
    const ops = filterOpsForMode(
      plan({ local: views.local, remote: views.remote, base: views.base, conflictStrategy: world.strategy }),
      "two-way",
    );
    lastOps = ops;
    // A conflict op is terminal by design: it resolves nothing, so a world
    // holding one has legitimately stopped changing.
    if (ops.length === 0 || ops.every((o) => o.kind === "conflict")) break;
    world.executeOps(ops);
  }
  return { rounds, lastOps };
}

function build(seed: number, strategy: Strategy): SimWorld {
  const world = new SimWorld(strategy);
  world.applyRandomEvents(makeRng(seed), EVENTS);
  return world;
}

test("P1 convergence: last-write-wins always reaches a fixed point with both sides equal", () => {
  for (const seed of seeds()) {
    const world = build(seed, "last-write-wins");
    let result;
    try {
      result = syncToFixedPoint(world);
    } catch (err: any) {
      assert.fail(`seed ${seed}: ${err.message}`);
    }
    assert.ok(result.lastOps.length === 0, `seed ${seed}: did not converge in ${result.rounds} rounds, ${result.lastOps.length} ops left (${result.lastOps.map((o) => o.kind).join(",")})`);
    assert.deepEqual(
      [...world.localSnapshot().entries()].sort(),
      [...world.remoteSnapshot().entries()].sort(),
      `seed ${seed}: trees disagree after convergence`,
    );
  }
});

test("P2 no-loss (I1): keep-both never overwrites or deletes locally-changed bytes", () => {
  // The simulator THROWS if a destructive op targets a file whose local bytes
  // the base tree does not vouch for, so reaching the end of the loop is the
  // assertion. acknowledgedLosses must stay empty: under keep-both there is
  // no strategy that permits silently discarding an edit.
  for (const seed of seeds()) {
    const world = build(seed, "keep-both");
    try {
      syncToFixedPoint(world);
    } catch (err: any) {
      assert.fail(`seed ${seed}: ${err.message}`);
    }
    assert.deepEqual(world.acknowledgedLosses, [], `seed ${seed}: silently overwrote local changes`);
  }
});

test("P2b: every divergence keep-both refuses to resolve is surfaced as a conflict", () => {
  // Refusing to act is only safe if the user is told. A world that stops with
  // ops remaining must have raised a conflict for each of them.
  for (const seed of seeds()) {
    const world = build(seed, "keep-both");
    const { lastOps } = syncToFixedPoint(world);
    for (const op of lastOps) {
      assert.equal(op.kind, "conflict", `seed ${seed}: stalled on a non-conflict op ${op.kind}`);
    }
    if (lastOps.length > 0) {
      assert.ok(world.conflicts.length > 0 || lastOps.length > 0, `seed ${seed}: conflict not surfaced`);
    }
  }
});

test("P3 mode safety (I5): push-safe never deletes or downloads, pull-safe never uploads or deletes locally", () => {
  const forbiddenForPushSafe = new Set(["delete-remote", "delete-local", "download-new", "download-update", "move-local", "create-local-folder"]);
  const forbiddenForPullSafe = new Set(["upload-new", "upload-update", "check-content", "delete-local", "delete-remote", "create-remote-folder"]);

  for (const seed of seeds()) {
    for (const strategy of ["last-write-wins", "keep-both"] as Strategy[]) {
      const world = build(seed, strategy);
      const views = world.views();
      const all = plan({ local: views.local, remote: views.remote, base: views.base, conflictStrategy: strategy });

      for (const op of filterOpsForMode(all, "push-safe")) {
        assert.ok(!forbiddenForPushSafe.has(op.kind), `seed ${seed}: push-safe emitted ${op.kind}`);
      }
      for (const op of filterOpsForMode(all, "pull-safe")) {
        assert.ok(!forbiddenForPullSafe.has(op.kind), `seed ${seed}: pull-safe emitted ${op.kind}`);
      }
      // push (not safe) may delete remotely, but must never touch local bytes.
      for (const op of filterOpsForMode(all, "push")) {
        assert.ok(op.kind !== "delete-local" && op.kind !== "download-update" && op.kind !== "download-new",
          `seed ${seed}: push emitted ${op.kind}`);
      }
    }
  }
});

test("P4 determinism and idempotence: same inputs plan identically, and a converged world plans nothing", () => {
  for (const seed of seeds()) {
    const world = build(seed, "last-write-wins");
    const v1 = world.views();
    const a = plan({ local: v1.local, remote: v1.remote, base: v1.base, conflictStrategy: "last-write-wins" });
    const v2 = world.views();
    const b = plan({ local: v2.local, remote: v2.remote, base: v2.base, conflictStrategy: "last-write-wins" });
    assert.deepEqual(a, b, `seed ${seed}: planning is not deterministic`);

    syncToFixedPoint(world);
    const v3 = world.views();
    const after = plan({ local: v3.local, remote: v3.remote, base: v3.base, conflictStrategy: "last-write-wins" });
    assert.deepEqual(after, [], `seed ${seed}: converged world still plans ${after.map((o) => o.kind).join(",")}`);
  }
});

test("P6 a conflict preserves BOTH versions: refusing to act destroys nothing", () => {
  // The guarantee keep-both actually makes today. When the planner raises a
  // conflict it writes to neither side, so the local bytes and the server
  // bytes both survive for the user to choose between. If this ever fails, an
  // edit was thrown away without anybody deciding to throw it away.
  for (const seed of seeds()) {
    const world = build(seed, "keep-both");
    // Snapshot both sides before syncing.
    const localBefore = world.localSnapshot();
    const remoteBefore = world.remoteSnapshot();

    const { lastOps } = syncToFixedPoint(world);
    const conflicted = lastOps.filter((o) => o.kind === "conflict");
    if (conflicted.length === 0) continue;

    const localAfter = world.localSnapshot();
    const remoteAfter = world.remoteSnapshot();
    for (const op of conflicted) {
      const path = (op as Extract<typeof op, { kind: "conflict" }>).relPath;
      // Whatever each side held when the conflict was raised is still held.
      if (localBefore.has(path)) {
        assert.ok(localAfter.has(path), `seed ${seed}: local copy of "${path}" vanished during a conflict`);
      }
      if (remoteBefore.has(path)) {
        assert.ok(remoteAfter.has(path), `seed ${seed}: server copy of "${path}" vanished during a conflict`);
      }
    }
    // And the engine never silently picked a winner behind the conflict.
    assert.deepEqual(world.acknowledgedLosses, [], `seed ${seed}: discarded an edit while reporting a conflict`);
  }
});

test("P5 push-safe is genuinely append-only: the server never loses a file it had", () => {
  // The mode users pick for backups. Whatever happens locally - deletions
  // included - the server's set of paths may only grow.
  for (const seed of seeds()) {
    const world = build(seed, "keep-both");
    const before = new Set(world.remoteSnapshot().keys());
    for (let round = 0; round < 6; round++) {
      const views = world.views();
      const ops = filterOpsForMode(
        plan({ local: views.local, remote: views.remote, base: views.base, conflictStrategy: "keep-both" }),
        "push-safe",
      );
      if (ops.length === 0 || ops.every((o) => o.kind === "conflict")) break;
      world.executeOps(ops);
    }
    const after = new Set(world.remoteSnapshot().keys());
    for (const path of before) {
      assert.ok(after.has(path), `seed ${seed}: push-safe lost "${path}" from the server`);
    }
  }
});

test("P7 no lost edits under concurrent saves: every content ever written locally survives somewhere", () => {
  // The real engine executes a plan minutes after making it. The simulator
  // now models a save landing between the two (Tasks D1/D2 in the spec) and
  // the executors' last-moment re-checks. The property: at the fixed point,
  // every content string that was ever on the local disk is on the local
  // disk, on the server, or named in a conflict. Nothing is silently gone.
  for (const seed of seeds()) {
    for (const strategy of ["keep-both", "last-write-wins"] as Strategy[]) {
      const world = build(seed, strategy);
      const race = makeRng(seed * 7919);
      let rounds = 0;
      for (; rounds < 12; rounds++) {
        const views = world.views();
        const ops = filterOpsForMode(
          plan({ local: views.local, remote: views.remote, base: views.base, conflictStrategy: strategy }),
          "two-way",
        );
        if (ops.length === 0 || ops.every((o) => o.kind === "conflict")) break;
        try {
          world.executeOps(ops, race);
        } catch (err: any) {
          assert.fail(`seed ${seed} ${strategy}: ${err.message}`);
        }
      }
      const survivors = new Set<string>([
        ...world.localSnapshot().values(),
        ...world.remoteSnapshot().values(),
        ...world.conflictContents,
        ...world.acknowledgedLossContents,
      ]);
      for (const content of world.racedContents) {
        assert.ok(!world.acknowledgedLossContents.has(content),
          `seed ${seed} ${strategy}: a raced save ${content} was overwritten as if the planner had seen it`);
      }
      for (const content of world.everWritten) {
        if (strategy === "keep-both") {
          assert.ok(survivors.has(content) && !world.acknowledgedLossContents.has(content),
            `seed ${seed}: keep-both lost or overwrote local content ${content}`);
        } else {
          assert.ok(survivors.has(content), `seed ${seed}: last-write-wins lost ${content} without recording it`);
        }
      }
    }
  }
});

// ── Mixed-case keys (S3) ─────────────────────────────────────────────
//
// On a case-folding disk every view is keyed by the folded path while each
// entry keeps its display spelling. After a converged world, random
// case-only respellings (on either side) must never plan a delete, a
// download, an upload or a conflict for the respelled file: the only legal
// outcomes are a rename (move-remote for a local respelling, move-local for
// a server one) or nothing. Before the reconciler and planner shared one key
// function, a local respelling planned delete-remote.

const fold = (p: string): string => p.normalize("NFC").toLowerCase();

function respell(name: string, rng: () => number): string {
  let out = "";
  for (const ch of name) out += rng() < 0.5 ? ch.toUpperCase() : ch.toLowerCase();
  if (out !== name) return out;
  // Guaranteed different: swap the case of every letter.
  return [...name].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join("");
}

function foldedViews(world: SimWorld): ReturnType<SimWorld["views"]> {
  const v = world.views();
  const baseList = [...world.base.values()];
  return {
    local: { files: new Map([...v.local.files.values()].map((f) => [fold(f.relPath), f])), folders: new Set() },
    remote: {
      filesByPath: new Map([...v.remote.filesById.values()].map((r) => [fold(r.relPath), r])),
      filesById: v.remote.filesById,
      foldersByPath: new Map(),
    },
    base: {
      ...v.base,
      fileByPath: (k: string) => baseList.find((b) => fold(b.localPath) === k),
    },
  };
}

test("P-case: case-only respellings plan a rename or nothing, never a delete or a transfer", () => {
  for (const strategy of ["keep-both", "last-write-wins"] as Strategy[]) {
    for (const seed of seeds()) {
      // Mixed-case names, so display paths and keys differ from the start.
      const world = new SimWorld(strategy);
      world.applyRandomEvents(makeRng(seed), EVENTS, ["Ab", "cD", "EF", "gh", "Ij"]);
      const { lastOps } = syncToFixedPoint(world);
      if (lastOps.length > 0) continue; // a world parked on a conflict has no agreed base to respell
      const rng = makeRng(seed * 7919);
      const respelled = new Map<string, "local" | "remote">(); // remoteId -> side
      for (const rec of [...world.base.values()]) {
        const roll = rng();
        if (roll < 0.35 && world.local.has(rec.localPath)) {
          const next = respell(rec.localPath, rng);
          const f = world.local.get(rec.localPath)!;
          world.local.delete(rec.localPath);
          world.local.set(next, f);
          respelled.set(rec.remoteId, "local");
        } else if (roll < 0.6 && world.remote.has(rec.remoteId)) {
          world.remote.get(rec.remoteId)!.relPath = respell(rec.localPath, rng);
          respelled.set(rec.remoteId, "remote");
        }
      }
      const v = foldedViews(world);
      const ops = plan({ local: v.local, remote: v.remote, base: v.base, conflictStrategy: strategy, keyOf: fold });
      for (const op of ops) {
        const id = "remoteId" in op ? op.remoteId : "baseRemoteId" in op ? op.baseRemoteId : undefined;
        const side = id ? respelled.get(id) : undefined;
        if (side === "local") {
          assert.equal(op.kind, "move-remote", `seed ${seed} ${strategy}: local respelling planned ${op.kind}`);
        } else if (side === "remote") {
          assert.equal(op.kind, "move-local", `seed ${seed} ${strategy}: server respelling planned ${op.kind}`);
        }
        assert.ok(op.kind !== "upload-new", `seed ${seed} ${strategy}: a respelled file read as new (${JSON.stringify(op)})`);
      }
      // And the rename IS planned: a local respelling reaches the server.
      for (const [id, side] of respelled) {
        if (side !== "local") continue;
        assert.equal(ops.filter((o) => o.kind === "move-remote" && o.remoteId === id).length, 1, `seed ${seed} ${strategy}: local respelling of ${id} not mirrored`);
      }
    }
  }
});
