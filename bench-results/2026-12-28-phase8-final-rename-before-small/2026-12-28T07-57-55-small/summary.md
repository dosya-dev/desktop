# Sync bench 2026-12-28T07-57-55 — scale small

small (1/10 of the asked sizes). 3 runs per scenario. NOT the packaged build: real SyncEngine + RemoteClient under vite-node in a 1 GiB-heap child (packaged build cannot be pointed at a local API, see src/main/dev-env.ts). Server: scripts/sync-bench/fake-api.ts on 127.0.0.1 (loopback; no real network, no D1/R2 — D1 writes and R2 ops are modelled counts).

Machine: Apple M2, 8 cores, 16 GB, darwin 24.6.0, node v22.20.0.

| Scenario | Wall | CPU | Peak RSS | Loop p99 | Read | Hashed | Sent | Received | Requests | R2 ops | Verified | Failed runs |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| s4b-rename-folder-8k | 16 s (worst 17.6 s, spread 9 s, n=3) | 3.8 s (worst 4 s, spread 0.9 s, n=3) | 122 MB (worst 165 MB, spread 48 MB, n=3) | 177 ms (worst 179 ms, spread 95.2 ms, n=3) | 7.8 MB (worst 7.8 MB, spread 0 MB, n=3) | 15.6 MB (worst 15.6 MB, spread 0 MB, n=3) | 7.8 MB (worst 7.8 MB, spread 0 MB, n=3) | 0.6 MB (worst 0.6 MB, spread 0 MB, n=3) | 2,026 (worst 2,026, spread 0, n=3) | 2,000 (worst 2,000, spread 0, n=3) | yes | 0 |

## Extra measurements

### s4b-rename-folder-8k
- filesInFolder: 1,000 (worst 1,000, spread 0, n=3)
- fileBytes: 8,192 (worst 8,192, spread 0, n=3)
- questionsAnswered: 1 (worst 1, spread 0, n=3)
- reuploadedMb: 7.8 (worst 7.8, spread 0, n=3)
- r2Puts: 1,000 (worst 1,000, spread 0, n=3)
- fileMoves: 0 (worst 0, spread 0, n=3)
- fileDeletes: 0 (worst 0, spread 0, n=3)
- hashedMb: 15.6 (worst 15.6, spread 0, n=3)

## Stage timings (median run, ms busy / count)

### s4b-rename-folder-8k (run 3)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runReconcile | 2 | 11689 | 11689 | 0 |
| engine.executeActions | 1 | 9068 | 9068 | 0 |
| engine.uploadLocalFile | 1000 | 8977 | 26759 | 0 |
| client.uploadFile | 1000 | 6482 | 11916 | 0 |
| engine.flushSyncFlags | 1 | 634 | 634 | 0 |
| client.setFileSyncFlag | 1000 | 633 | 4769 | 0 |
| poller.fetchSnapshot | 2 | 340 | 340 | 0 |
| engine.notePendingPaths | 1 | 29 | 29 | 0 |
| client.fetchSnapshotFast | 2 | 17 | 17 | 0 |

Requests by route (median run):

- upload.one-shot: 1000
- files.sync-flag: 1000
- folders.create: 11
- folders.sync-flag: 11
- snapshot.delta: 2
- files.batch-delete: 2
