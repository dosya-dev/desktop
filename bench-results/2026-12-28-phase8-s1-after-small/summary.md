# Sync bench 2026-12-28T05-06-40 — scale small

small (1/10 of the asked sizes). 1 runs per scenario. NOT the packaged build: real SyncEngine + RemoteClient under vite-node in a 1 GiB-heap child (packaged build cannot be pointed at a local API, see src/main/dev-env.ts). Server: scripts/sync-bench/fake-api.ts on 127.0.0.1 (loopback; no real network, no D1/R2 — D1 writes and R2 ops are modelled counts).

Machine: Apple M2, 8 cores, 16 GB, darwin 24.6.0, node v22.20.0.

| Scenario | Wall | CPU | Peak RSS | Loop p99 | Read | Hashed | Sent | Received | Requests | R2 ops | Verified | Failed runs |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| s1-first-sync-small-files | 64.6 s (worst 64.6 s, spread 0 s, n=1) | 24.1 s (worst 24.1 s, spread 0 s, n=1) | 177 MB (worst 177 MB, spread 0 MB, n=1) | 118 ms (worst 118 ms, spread 0 ms, n=1) | 9.8 MB (worst 9.8 MB, spread 0 MB, n=1) | 19.5 MB (worst 19.5 MB, spread 0 MB, n=1) | 9.9 MB (worst 9.9 MB, spread 0 MB, n=1) | 5.6 MB (worst 5.6 MB, spread 0 MB, n=1) | 20,205 (worst 20,205, spread 0, n=1) | 10,000 (worst 10,000, spread 0, n=1) | yes | 0 |
| s2-restart-unchanged | 13.2 s (worst 13.2 s, spread 0 s, n=1) | 2.7 s (worst 2.7 s, spread 0 s, n=1) | 172 MB (worst 172 MB, spread 0 MB, n=1) | 354 ms (worst 354 ms, spread 0 ms, n=1) | 0 MB (worst 0 MB, spread 0 MB, n=1) | 0 MB (worst 0 MB, spread 0 MB, n=1) | 0 MB (worst 0 MB, spread 0 MB, n=1) | 2.2 MB (worst 2.2 MB, spread 0 MB, n=1) | 5 (worst 5, spread 0, n=1) | 0 (worst 0, spread 0, n=1) | yes | 0 |
| s3-one-edit-latency | 3.4 s (worst 3.4 s, spread 0 s, n=1) | 0.1 s (worst 0.1 s, spread 0 s, n=1) | 85 MB (worst 85 MB, spread 0 MB, n=1) | 34.2 ms (worst 34.2 ms, spread 0 ms, n=1) | 0 MB (worst 0 MB, spread 0 MB, n=1) | 0 MB (worst 0 MB, spread 0 MB, n=1) | 0 MB (worst 0 MB, spread 0 MB, n=1) | 0 MB (worst 0 MB, spread 0 MB, n=1) | 3 (worst 3, spread 0, n=1) | 1 (worst 1, spread 0, n=1) | yes | 0 |
| s5-bulk-change | 5.8 s (worst 5.8 s, spread 0 s, n=1) | 1.5 s (worst 1.5 s, spread 0 s, n=1) | 121 MB (worst 121 MB, spread 0 MB, n=1) | 91.1 ms (worst 91.1 ms, spread 0 ms, n=1) | 0.5 MB (worst 0.5 MB, spread 0 MB, n=1) | 1 MB (worst 1 MB, spread 0 MB, n=1) | 0.5 MB (worst 0.5 MB, spread 0 MB, n=1) | 0.2 MB (worst 0.2 MB, spread 0 MB, n=1) | 1,001 (worst 1,001, spread 0, n=1) | 500 (worst 500, spread 0, n=1) | yes | 0 |
| s4-rename-folder | 8.3 s (worst 8.3 s, spread 0 s, n=1) | 2.9 s (worst 2.9 s, spread 0 s, n=1) | 143 MB (worst 143 MB, spread 0 MB, n=1) | 51.8 ms (worst 51.8 ms, spread 0 ms, n=1) | 1 MB (worst 1 MB, spread 0 MB, n=1) | 2 MB (worst 2 MB, spread 0 MB, n=1) | 1 MB (worst 1 MB, spread 0 MB, n=1) | 0.6 MB (worst 0.6 MB, spread 0 MB, n=1) | 3,023 (worst 3,023, spread 0, n=1) | 2,000 (worst 2,000, spread 0, n=1) | yes | 0 |

## Extra measurements

### s1-first-sync-small-files
- files: 10,000 (worst 10,000, spread 0, n=1)
- filesPerSec: 155 (worst 155, spread 0, n=1)
- startMs: 5,678 (worst 5,678, spread 0, n=1)

### s2-restart-unchanged
- stopMs: 118 (worst 118, spread 0, n=1)
- startMs: 4,299 (worst 4,299, spread 0, n=1)
- requestsTotal: 5 (worst 5, spread 0, n=1)

### s3-one-edit-latency
- saveToCommitMs: 2,180 (worst 2,180, spread 0, n=1)

### s5-bulk-change
- changed: 500 (worst 500, spread 0, n=1)
- saveToLastCommitMs: 4,735 (worst 4,735, spread 0, n=1)
- changedBytesMb: 0.5 (worst 0.5, spread 0, n=1)

### s4-rename-folder
- filesInFolder: 1,000 (worst 1,000, spread 0, n=1)
- reuploadedMb: 1 (worst 1, spread 0, n=1)
- r2Puts: 1,000 (worst 1,000, spread 0, n=1)

## Stage timings (median run, ms busy / count)

### s1-first-sync-small-files (run 1)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runInitialReconcile | 1 | 54787 | 54787 | 0 |
| engine.executeActions | 2 | 46652 | 46652 | 0 |
| engine.uploadLocalFile | 10000 | 46429 | 139073 | 0 |
| client.uploadFile | 10000 | 35963 | 71647 | 0 |
| engine.flushSyncFlags | 2 | 6375 | 6375 | 0 |
| client.setFileSyncFlag | 10000 | 6361 | 50817 | 0 |
| engine.runReconcile | 1 | 2734 | 2734 | 0 |
| poller.fetchSnapshot | 2 | 1442 | 1442 | 0 |
| client.fetchSnapshotFast | 2 | 236 | 236 | 0 |

Requests by route (median run):

- upload.one-shot: 10000
- files.sync-flag: 10000
- folders.create: 100
- folders.sync-flag: 100
- snapshot.delta: 2
- me: 1
- workspace: 1
- snapshot.full: 1

### s2-restart-unchanged (run 1)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runInitialReconcile | 1 | 4904 | 4904 | 0 |
| engine.runReconcile | 1 | 3414 | 3414 | 0 |
| poller.fetchSnapshot | 2 | 654 | 654 | 0 |
| client.fetchSnapshotFast | 2 | 637 | 637 | 0 |
| engine.executeActions | 2 | 3 | 3 | 0 |
| engine.flushSyncFlags | 2 | 0 | 0 | 0 |

Requests by route (median run):

- snapshot.full: 2
- me: 1
- workspace: 1
- snapshot.delta: 1

### s3-one-edit-latency (run 1)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runReconcile | 1 | 38 | 38 | 0 |
| engine.executeActions | 1 | 24 | 24 | 0 |
| engine.uploadLocalFile | 1 | 21 | 21 | 0 |
| client.uploadFile | 1 | 13 | 13 | 0 |
| poller.fetchSnapshot | 1 | 7 | 7 | 0 |
| client.fetchSnapshotFast | 1 | 7 | 7 | 0 |
| engine.flushSyncFlags | 1 | 3 | 3 | 0 |
| client.setFileSyncFlag | 1 | 3 | 3 | 0 |
| engine.notePendingPaths | 1 | 1 | 1 | 0 |

Requests by route (median run):

- snapshot.delta: 1
- upload.one-shot: 1
- files.sync-flag: 1

### s5-bulk-change (run 1)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runReconcile | 1 | 2698 | 2698 | 0 |
| engine.executeActions | 1 | 2393 | 2393 | 0 |
| engine.uploadLocalFile | 500 | 2321 | 6946 | 0 |
| client.uploadFile | 500 | 1954 | 3689 | 0 |
| engine.flushSyncFlags | 1 | 181 | 181 | 0 |
| client.setFileSyncFlag | 500 | 180 | 1542 | 0 |
| poller.fetchSnapshot | 1 | 5 | 5 | 0 |
| client.fetchSnapshotFast | 1 | 5 | 5 | 0 |
| engine.notePendingPaths | 1 | 3 | 3 | 0 |

Requests by route (median run):

- upload.one-shot: 500
- files.sync-flag: 500
- snapshot.delta: 1

### s4-rename-folder (run 1)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runReconcile | 1 | 4499 | 4499 | 0 |
| engine.executeActions | 1 | 3866 | 3866 | 0 |
| engine.uploadLocalFile | 1000 | 2523 | 7545 | 0 |
| client.uploadFile | 1000 | 2020 | 4015 | 0 |
| engine.flushSyncFlags | 1 | 195 | 195 | 0 |
| client.setFileSyncFlag | 1000 | 195 | 1538 | 0 |
| poller.fetchSnapshot | 1 | 22 | 22 | 0 |
| engine.notePendingPaths | 1 | 18 | 18 | 0 |
| client.fetchSnapshotFast | 1 | 10 | 10 | 0 |

Requests by route (median run):

- upload.one-shot: 1000
- files.delete: 1000
- files.sync-flag: 1000
- folders.create: 11
- folders.sync-flag: 11
- snapshot.delta: 1
