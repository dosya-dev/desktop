import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { chunkEdges, findChunkCycles } from "./check-chunk-cycles.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "check-chunk-cycles.mjs");

function fixture(files) {
  const dir = mkdtempSync(join(tmpdir(), "chunks-"));
  for (const [name, src] of Object.entries(files)) writeFileSync(join(dir, name), src);
  return dir;
}

test("imports, side-effect imports and re-exports are all edges", () => {
  assert.deepEqual([...chunkEdges('import{a as b}from"./a.js";', "x.js")], ["a.js"]);
  assert.deepEqual([...chunkEdges('import"./side.js";', "x.js")], ["side.js"]);
  assert.deepEqual([...chunkEdges('export{a as b}from"./re.js";', "x.js")], ["re.js"]);
  assert.deepEqual([...chunkEdges('export * from "./star.js";', "x.js")], ["star.js"]);
  assert.deepEqual([...chunkEdges('export * as ns from "./ns.js";', "x.js")], ["ns.js"]);
  assert.deepEqual([...chunkEdges('const m = import("./lazy.js");', "x.js")], [], "dynamic import is not an edge");
});

test("a cycle closed only by a re-export fails", () => {
  const dir = fixture({
    "a.js": 'import{x}from"./b.js";console.log(x);',
    "b.js": 'export{y as x}from"./a.js";',
  });
  try {
    assert.deepEqual(findChunkCycles(dir).cycles, [["a.js", "b.js", "a.js"]]);
    assert.throws(() => execFileSync(process.execPath, [SCRIPT, dir], { stdio: "pipe" }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("acyclic chunks pass", () => {
  const dir = fixture({
    "a.js": 'import{x}from"./b.js";export*from"./c.js";',
    "b.js": 'export const x=1;',
    "c.js": 'export const z=import("./a.js");',
  });
  try {
    assert.deepEqual(findChunkCycles(dir).cycles, []);
    const out = execFileSync(process.execPath, [SCRIPT, dir], { encoding: "utf8" });
    assert.match(out, /3 chunks, no cycles/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
