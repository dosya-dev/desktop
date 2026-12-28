# Sync-engine benchmark (audit Phase 3)

Repeatable measurements of the desktop sync engine, saved as JSON. Not part of
the app, not part of the test suite, changes no application code.

## What runs

- `worker.ts`: one "device" = the real `SyncEngine` + real `RemoteClient`
  (HTTP), in a child process with the packaged utility process's heap ceiling
  (`--max-old-space-size=1024`). It wraps engine/client methods to time each
  pipeline stage, counts bytes read from disk and bytes hashed, samples RSS,
  CPU and event-loop delay, and answers status/metrics requests over IPC.
- `fake-api.ts`: an in-process stand-in for api.dosya.dev on 127.0.0.1. It
  implements the routes the engine uses (snapshot full/delta with tombstones,
  one-shot and resumable uploads, manifest + commit, presigned-style blob
  GET/PUT with Range/If-Range, sync flags that bump `updated_at` like the real
  server, rename/move/delete, folders) and counts requests, bytes and storage
  operations. It can drop a connection mid-upload or go offline.
- `bench.ts`: generates the trees, runs the scenarios N times, verifies disk vs
  server (sizes + sha256) after each, and writes
  `bench-results/<timestamp>-<scale>/results.json` and `summary.md`.

## Run

```sh
cd apps/desktop
node node_modules/vite-node/vite-node.mjs scripts/sync-bench/bench.ts \
  --scale full --runs 5 --idle-min 30 --out bench-results \
  --work /path/with/20GB/free            # trees, blobs and device state live here
# --scale smoke|small|full   --only big-tree-chain,raw-chain,video-chain,two-device-chain,raw-baseline,rename-chain
# --poll 30000  (engine poll interval, ms)   BENCH_VERBOSE=1 shows worker stderr
```

Scenario chains (each chain is repeated `--runs` times, every step is a
separate measurement): big-tree-chain = first sync of many small files →
restart unchanged → one edit → bulk change → folder rename; raw-chain = first
sync of 50 MB files → metadata-only touch; video-chain = one large file →
touch → network loss at 50 % → app kill at 50 %; two-device-chain = second
device pulls → edit latency A→server→B (×3) → reconnect after offline edits on
both sides → idle (30 min on run 1, 3 min after); raw-baseline = same bytes
PUT straight to the blob store, no engine; rename-chain = first sync of
1,000 files of 8 KiB in one folder → rename the folder (the big-tree rename
uses 1 KB files, which sit under the planner's 4 KiB rename floor and are
re-sent by design; this chain measures the two-way move path, and its driver
answers the mass-deletion question an engine without move detection asks).

## What it is not

- Not the packaged Electron build: a packaged build only talks to
  https://api.dosya.dev (`src/main/dev-env.ts`), so it cannot be pointed at
  this server without a code change.
- Not a network: loopback. Wall times are CPU/disk/protocol costs, not
  bandwidth. Request and byte counts transfer to production; seconds do not.
- D1 row counts are a model (one write per metadata route), not measured.
