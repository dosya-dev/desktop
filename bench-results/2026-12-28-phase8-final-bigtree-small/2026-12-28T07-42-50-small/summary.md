# Sync bench 2026-12-28T07-42-50 — scale small

small (1/10 of the asked sizes). 1 runs per scenario. NOT the packaged build: real SyncEngine + RemoteClient under vite-node in a 1 GiB-heap child (packaged build cannot be pointed at a local API, see src/main/dev-env.ts). Server: scripts/sync-bench/fake-api.ts on 127.0.0.1 (loopback; no real network, no D1/R2 — D1 writes and R2 ops are modelled counts).

Machine: Apple M2, 8 cores, 16 GB, darwin 24.6.0, node v22.20.0.

| Scenario | Wall | CPU | Peak RSS | Loop p99 | Read | Hashed | Sent | Received | Requests | R2 ops | Verified | Failed runs |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| s1-first-sync-small-files | 15.7 s (worst 15.7 s, spread 0 s, n=1) | 14.3 s (worst 14.3 s, spread 0 s, n=1) | 219 MB (worst 219 MB, spread 0 MB, n=1) | 72.3 ms (worst 72.3 ms, spread 0 ms, n=1) | 9.8 MB (worst 9.8 MB, spread 0 MB, n=1) | 9.8 MB (worst 9.8 MB, spread 0 MB, n=1) | 12.3 MB (worst 12.3 MB, spread 0 MB, n=1) | 4.8 MB (worst 4.8 MB, spread 0 MB, n=1) | 10,209 (worst 10,209, spread 0, n=1) | 10,000 (worst 10,000, spread 0, n=1) | yes | 0 |
| s2-restart-unchanged | 4.3 s (worst 4.3 s, spread 0 s, n=1) | 2.6 s (worst 2.6 s, spread 0 s, n=1) | 225 MB (worst 225 MB, spread 0 MB, n=1) | 128 ms (worst 128 ms, spread 0 ms, n=1) | 0 MB (worst 0 MB, spread 0 MB, n=1) | 0 MB (worst 0 MB, spread 0 MB, n=1) | 0 MB (worst 0 MB, spread 0 MB, n=1) | 2.2 MB (worst 2.2 MB, spread 0 MB, n=1) | 5 (worst 5, spread 0, n=1) | 0 (worst 0, spread 0, n=1) | yes | 0 |
| s3-one-edit-latency | 3.3 s (worst 3.3 s, spread 0 s, n=1) | 0.1 s (worst 0.1 s, spread 0 s, n=1) | 170 MB (worst 170 MB, spread 0 MB, n=1) | 22.9 ms (worst 22.9 ms, spread 0 ms, n=1) | 0 MB (worst 0 MB, spread 0 MB, n=1) | 0 MB (worst 0 MB, spread 0 MB, n=1) | 0 MB (worst 0 MB, spread 0 MB, n=1) | 0 MB (worst 0 MB, spread 0 MB, n=1) | 3 (worst 3, spread 0, n=1) | 1 (worst 1, spread 0, n=1) | yes | 0 |
| s5-bulk-change | 4.2 s (worst 4.2 s, spread 0 s, n=1) | 1.4 s (worst 1.4 s, spread 0 s, n=1) | 177 MB (worst 177 MB, spread 0 MB, n=1) | 22.3 ms (worst 22.3 ms, spread 0 ms, n=1) | 1 MB (worst 1 MB, spread 0 MB, n=1) | 1.5 MB (worst 1.5 MB, spread 0 MB, n=1) | 0.5 MB (worst 0.5 MB, spread 0 MB, n=1) | 0.2 MB (worst 0.2 MB, spread 0 MB, n=1) | 1,001 (worst 1,001, spread 0, n=1) | 500 (worst 500, spread 0, n=1) | yes | 0 |
| s4-rename-folder | 6.2 s (worst 6.2 s, spread 0 s, n=1) | 2.6 s (worst 2.6 s, spread 0 s, n=1) | 165 MB (worst 165 MB, spread 0 MB, n=1) | 29.5 ms (worst 29.5 ms, spread 0 ms, n=1) | 1 MB (worst 1 MB, spread 0 MB, n=1) | 1 MB (worst 1 MB, spread 0 MB, n=1) | 1.3 MB (worst 1.3 MB, spread 0 MB, n=1) | 0.3 MB (worst 0.3 MB, spread 0 MB, n=1) | 2,025 (worst 2,025, spread 0, n=1) | 2,000 (worst 2,000, spread 0, n=1) | yes | 0 |

## Extra measurements

### s1-first-sync-small-files
- files: 10,000 (worst 10,000, spread 0, n=1)
- filesPerSec: 637 (worst 637, spread 0, n=1)
- startMs: 3,113 (worst 3,113, spread 0, n=1)

### s2-restart-unchanged
- stopMs: 112 (worst 112, spread 0, n=1)
- startMs: 1,537 (worst 1,537, spread 0, n=1)
- requestsTotal: 5 (worst 5, spread 0, n=1)

### s3-one-edit-latency
- saveToCommitMs: 2,111 (worst 2,111, spread 0, n=1)

### s5-bulk-change
- changed: 500 (worst 500, spread 0, n=1)
- saveToLastCommitMs: 2,848 (worst 2,848, spread 0, n=1)
- changedBytesMb: 0.5 (worst 0.5, spread 0, n=1)

### s4-rename-folder
- filesInFolder: 1,000 (worst 1,000, spread 0, n=1)
- reuploadedMb: 1.3 (worst 1.3, spread 0, n=1)
- r2Puts: 1,000 (worst 1,000, spread 0, n=1)

## Stage timings (median run, ms busy / count)

### s1-first-sync-small-files (run 1)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runInitialReconcile | 1 | 11314 | 11314 | 0 |
| engine.executeActions | 2 | 10552 | 10552 | 0 |
| engine.uploadSmallFilesPinned | 1 | 10230 | 10230 | 0 |
| client.uploadToPresignedUrl | 10000 | 5746 | 68092 | 0 |
| engine.runReconcile | 1 | 891 | 891 | 0 |
| poller.fetchSnapshot | 2 | 405 | 405 | 0 |
| client.commitUploads | 2 | 94 | 94 | 0 |
| client.fetchSnapshotFast | 2 | 77 | 77 | 0 |
| client.requestManifest | 2 | 54 | 54 | 0 |
| engine.flushSyncFlags | 2 | 0 | 0 | 0 |

Requests by route (median run):

- r2.put: 10000
- folders.create: 100
- folders.sync-flag: 100
- manifest: 2
- commit: 2
- snapshot.delta: 2
- me: 1
- workspace: 1
- snapshot.full: 1

### s2-restart-unchanged (run 1)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runInitialReconcile | 1 | 1145 | 1145 | 0 |
| engine.runReconcile | 1 | 898 | 898 | 0 |
| poller.fetchSnapshot | 2 | 280 | 280 | 0 |
| client.fetchSnapshotFast | 2 | 275 | 275 | 0 |
| engine.executeActions | 2 | 1 | 1 | 0 |
| engine.flushSyncFlags | 2 | 0 | 0 | 0 |

Requests by route (median run):

- snapshot.full: 2
- me: 1
- workspace: 1
- snapshot.delta: 1

### s3-one-edit-latency (run 1)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runReconcile | 1 | 22 | 22 | 0 |
| engine.executeActions | 1 | 15 | 15 | 0 |
| engine.uploadLocalFile | 1 | 9 | 9 | 0 |
| client.uploadFile | 1 | 5 | 5 | 0 |
| poller.fetchSnapshot | 1 | 3 | 3 | 0 |
| client.fetchSnapshotFast | 1 | 3 | 3 | 0 |
| engine.flushSyncFlags | 1 | 1 | 1 | 0 |
| client.setFileSyncFlag | 1 | 1 | 1 | 0 |
| engine.notePendingPaths | 1 | 0 | 0 | 0 |

Requests by route (median run):

- snapshot.delta: 1
- upload.one-shot: 1
- files.sync-flag: 1

### s5-bulk-change (run 1)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runReconcile | 1 | 794 | 794 | 0 |
| engine.executeActions | 1 | 604 | 604 | 0 |
| engine.uploadLocalFile | 500 | 547 | 1342 | 0 |
| client.uploadFile | 500 | 426 | 726 | 0 |
| engine.flushSyncFlags | 1 | 116 | 116 | 0 |
| client.setFileSyncFlag | 500 | 116 | 908 | 0 |
| poller.fetchSnapshot | 1 | 4 | 4 | 0 |
| client.fetchSnapshotFast | 1 | 3 | 3 | 0 |
| engine.notePendingPaths | 1 | 3 | 3 | 0 |

Requests by route (median run):

- upload.one-shot: 500
- files.sync-flag: 500
- snapshot.delta: 1

### s4-rename-folder (run 1)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runReconcile | 1 | 2337 | 2337 | 0 |
| engine.executeActions | 1 | 2131 | 2131 | 0 |
| engine.uploadSmallFilesPinned | 1 | 958 | 958 | 0 |
| client.uploadToPresignedUrl | 1000 | 521 | 6183 | 0 |
| engine.notePendingPaths | 1 | 16 | 16 | 0 |
| client.commitUploads | 1 | 9 | 9 | 0 |
| client.requestManifest | 1 | 6 | 6 | 0 |
| poller.fetchSnapshot | 1 | 3 | 3 | 0 |
| client.fetchSnapshotFast | 1 | 3 | 3 | 0 |
| engine.flushSyncFlags | 1 | 0 | 0 | 0 |

Requests by route (median run):

- r2.put: 1000
- files.delete: 1000
- folders.create: 11
- folders.sync-flag: 11
- snapshot.delta: 1
- manifest: 1
- commit: 1
