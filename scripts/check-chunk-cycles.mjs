#!/usr/bin/env node
// Fails the build when two renderer chunks import each other (directly or
// through others). A cycle between eagerly loaded chunks makes evaluation
// order depend on which one the browser reaches first, and a module can read
// another chunk's binding before it is initialized: the window then dies at
// boot ("Cannot access 'y' before initialization", 2026-11-27). Static
// `import ... from "./x.js"` and re-export `export ... from "./x.js"` edges
// count (a re-export loads its target exactly like an import); dynamic
// import() cannot cause it.
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const staticEdge = /(?:^|[;}\s])(?:import|export)\s*(?:[\w$*{}\s,]+from\s*)?["']\.\/([^"']+\.js)["']/g;

/** The sibling chunks one chunk's source loads statically. */
export function chunkEdges(src, self) {
  const to = new Set();
  for (const m of src.matchAll(staticEdge)) if (m[1] !== self) to.add(m[1]);
  return to;
}

/** Every import cycle among the .js chunks in `dir`, each as a path ending where it began. */
export function findChunkCycles(dir) {
  const files = readdirSync(dir).filter((f) => f.endsWith(".js"));
  const edges = new Map();
  for (const f of files) edges.set(f, chunkEdges(readFileSync(join(dir, f), "utf8"), f));

  const WHITE = 0, GREY = 1, BLACK = 2;
  const color = new Map(files.map((f) => [f, WHITE]));
  const cycles = [];
  function visit(f, stack) {
    color.set(f, GREY);
    stack.push(f);
    for (const t of edges.get(f) ?? []) {
      if (!edges.has(t)) continue;
      if (color.get(t) === GREY) cycles.push([...stack.slice(stack.indexOf(t)), t]);
      else if (color.get(t) === WHITE) visit(t, stack);
    }
    stack.pop();
    color.set(f, BLACK);
  }
  for (const f of files) if (color.get(f) === WHITE) visit(f, []);
  return { files, cycles };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const dir = resolve(process.argv[2] ?? "out/renderer/assets");
  if (!existsSync(dir)) {
    console.error(`check-chunk-cycles: ${dir} does not exist`);
    process.exit(1);
  }
  const { files, cycles } = findChunkCycles(dir);
  if (cycles.length) {
    console.error("check-chunk-cycles: renderer chunks import each other:");
    for (const c of cycles) console.error("  " + c.join(" -> "));
    console.error("Fix the manualChunks rules in scripts/renderer-chunks.ts.");
    process.exit(1);
  }
  console.log(`check-chunk-cycles: ${files.length} chunks, no cycles`);
}
