# Sync bench 2026-12-28T07-56-31 — scale small

small (1/10 of the asked sizes). 3 runs per scenario. NOT the packaged build: real SyncEngine + RemoteClient under vite-node in a 1 GiB-heap child (packaged build cannot be pointed at a local API, see src/main/dev-env.ts). Server: scripts/sync-bench/fake-api.ts on 127.0.0.1 (loopback; no real network, no D1/R2 — D1 writes and R2 ops are modelled counts).

Machine: Apple M2, 8 cores, 16 GB, darwin 24.6.0, node v22.20.0.

| Scenario | Wall | CPU | Peak RSS | Loop p99 | Read | Hashed | Sent | Received | Requests | R2 ops | Verified | Failed runs |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| s4b-rename-folder-8k | 10.2 s (worst 10.9 s, spread 4.9 s, n=3) | 2.6 s (worst 2.6 s, spread 0.1 s, n=3) | 134 MB (worst 216 MB, spread 87 MB, n=3) | 82.7 ms (worst 149 ms, spread 96.7 ms, n=3) | 7.8 MB (worst 7.8 MB, spread 0 MB, n=3) | 7.8 MB (worst 7.8 MB, spread 0 MB, n=3) | 0 MB (worst 0 MB, spread 0 MB, n=3) | 0.4 MB (worst 0.4 MB, spread 0 MB, n=3) | 2,023 (worst 2,023, spread 0, n=3) | 0 (worst 0, spread 0, n=3) | yes | 0 |

## Extra measurements

### s4b-rename-folder-8k
- filesInFolder: 1,000 (worst 1,000, spread 0, n=3)
- fileBytes: 8,192 (worst 8,192, spread 0, n=3)
- questionsAnswered: 0 (worst 0, spread 0, n=3)
- reuploadedMb: 0 (worst 0, spread 0, n=3)
- r2Puts: 0 (worst 0, spread 0, n=3)
- fileMoves: 1,000 (worst 1,000, spread 0, n=3)
- fileDeletes: 0 (worst 0, spread 0, n=3)
- hashedMb: 7.8 (worst 7.8, spread 0, n=3)

## Stage timings (median run, ms busy / count)

### s4b-rename-folder-8k (run 1)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runReconcile | 1 | 7603 | 7603 | 0 |
| engine.executeActions | 1 | 5559 | 5559 | 0 |
| client.getFileIntegrity | 1000 | 2475 | 2475 | 0 |
| poller.fetchSnapshot | 1 | 36 | 36 | 0 |
| engine.notePendingPaths | 1 | 31 | 31 | 0 |
| client.fetchSnapshotFast | 1 | 16 | 16 | 0 |
| engine.flushSyncFlags | 1 | 0 | 0 | 0 |

Requests by route (median run):

- files.move: 1000
- files.get: 1000
- folders.create: 11
- folders.sync-flag: 11
- snapshot.delta: 1
