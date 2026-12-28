# Sync bench 2026-12-28T04-54-21 — scale small

small (1/10 of the asked sizes). 1 runs per scenario. NOT the packaged build: real SyncEngine + RemoteClient under vite-node in a 1 GiB-heap child (packaged build cannot be pointed at a local API, see src/main/dev-env.ts). Server: scripts/sync-bench/fake-api.ts on 127.0.0.1 (loopback; no real network, no D1/R2 — D1 writes and R2 ops are modelled counts).

Machine: Apple M2, 8 cores, 16 GB, darwin 24.6.0, node v22.20.0.

| Scenario | Wall | CPU | Peak RSS | Loop p99 | Read | Hashed | Sent | Received | Requests | R2 ops | Verified | Failed runs |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| s1-first-sync-small-files | 420 s (worst 420 s, spread 0 s, n=1) | 101 s (worst 101 s, spread 0 s, n=1) | 203 MB (worst 203 MB, spread 0 MB, n=1) | 133 ms (worst 133 ms, spread 0 ms, n=1) | 9.8 MB (worst 9.8 MB, spread 0 MB, n=1) | 29.3 MB (worst 29.3 MB, spread 0 MB, n=1) | 10 MB (worst 10 MB, spread 0 MB, n=1) | 17.6 MB (worst 17.6 MB, spread 0 MB, n=1) | 30,307 (worst 30,307, spread 0, n=1) | 20,000 (worst 20,000, spread 0, n=1) | yes | 0 |
| s2-restart-unchanged | 10.5 s (worst 10.5 s, spread 0 s, n=1) | 2.4 s (worst 2.4 s, spread 0 s, n=1) | 173 MB (worst 173 MB, spread 0 MB, n=1) | 262 ms (worst 262 ms, spread 0 ms, n=1) | 0 MB (worst 0 MB, spread 0 MB, n=1) | 0 MB (worst 0 MB, spread 0 MB, n=1) | 0 MB (worst 0 MB, spread 0 MB, n=1) | 2.2 MB (worst 2.2 MB, spread 0 MB, n=1) | 5 (worst 5, spread 0, n=1) | 0 (worst 0, spread 0, n=1) | yes | 0 |
| s3-one-edit-latency | 3.3 s (worst 3.3 s, spread 0 s, n=1) | 0.1 s (worst 0.1 s, spread 0 s, n=1) | 84 MB (worst 84 MB, spread 0 MB, n=1) | 27.4 ms (worst 27.4 ms, spread 0 ms, n=1) | 0 MB (worst 0 MB, spread 0 MB, n=1) | 0 MB (worst 0 MB, spread 0 MB, n=1) | 0 MB (worst 0 MB, spread 0 MB, n=1) | 0 MB (worst 0 MB, spread 0 MB, n=1) | 3 (worst 3, spread 0, n=1) | 1 (worst 1, spread 0, n=1) | yes | 0 |
| s5-bulk-change | 5.8 s (worst 5.8 s, spread 0 s, n=1) | 1.5 s (worst 1.5 s, spread 0 s, n=1) | 109 MB (worst 109 MB, spread 0 MB, n=1) | 73.9 ms (worst 73.9 ms, spread 0 ms, n=1) | 0.5 MB (worst 0.5 MB, spread 0 MB, n=1) | 1 MB (worst 1 MB, spread 0 MB, n=1) | 0.5 MB (worst 0.5 MB, spread 0 MB, n=1) | 0.2 MB (worst 0.2 MB, spread 0 MB, n=1) | 1,001 (worst 1,001, spread 0, n=1) | 500 (worst 500, spread 0, n=1) | yes | 0 |
| s4-rename-folder | 74.5 s (worst 74.5 s, spread 0 s, n=1) | 19.5 s (worst 19.5 s, spread 0 s, n=1) | 147 MB (worst 147 MB, spread 0 MB, n=1) | 121 ms (worst 121 ms, spread 0 ms, n=1) | 1 MB (worst 1 MB, spread 0 MB, n=1) | 3.9 MB (worst 3.9 MB, spread 0 MB, n=1) | 1 MB (worst 1 MB, spread 0 MB, n=1) | 3.3 MB (worst 3.3 MB, spread 0 MB, n=1) | 4,040 (worst 4,040, spread 0, n=1) | 3,000 (worst 3,000, spread 0, n=1) | yes | 0 |

## Extra measurements

### s1-first-sync-small-files
- files: 10,000 (worst 10,000, spread 0, n=1)
- filesPerSec: 24 (worst 24, spread 0, n=1)
- startMs: 3,733 (worst 3,733, spread 0, n=1)

### s2-restart-unchanged
- stopMs: 129 (worst 129, spread 0, n=1)
- startMs: 3,635 (worst 3,635, spread 0, n=1)
- requestsTotal: 5 (worst 5, spread 0, n=1)

### s3-one-edit-latency
- saveToCommitMs: 2,181 (worst 2,181, spread 0, n=1)

### s5-bulk-change
- changed: 500 (worst 500, spread 0, n=1)
- saveToLastCommitMs: 4,483 (worst 4,483, spread 0, n=1)
- changedBytesMb: 0.5 (worst 0.5, spread 0, n=1)

### s4-rename-folder
- filesInFolder: 1,000 (worst 1,000, spread 0, n=1)
- reuploadedMb: 1 (worst 1, spread 0, n=1)
- r2Puts: 1,000 (worst 1,000, spread 0, n=1)

## Stage timings (median run, ms busy / count)

### s1-first-sync-small-files (run 1)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.executeActions | 4 | 390625 | 390625 | 0 |
| engine.runReconcile | 71 | 356137 | 356139 | 0 |
| client.downloadFromPresignedUrl | 10000 | 339617 | 1859104 | 0 |
| engine.runInitialReconcile | 1 | 54777 | 54777 | 0 |
| engine.uploadLocalFile | 10000 | 46537 | 139271 | 0 |
| client.uploadFile | 10000 | 36032 | 70459 | 0 |
| engine.flushSyncFlags | 4 | 6043 | 6043 | 0 |
| client.setFileSyncFlag | 10000 | 6035 | 48873 | 0 |
| poller.fetchSnapshot | 84 | 4200 | 4200 | 0 |
| client.fetchSnapshotFast | 84 | 2295 | 2295 | 0 |
| engine.notePendingPaths | 68 | 369 | 369 | 0 |
| client.requestDownloadManifest | 1 | 188 | 188 | 0 |

Requests by route (median run):

- upload.one-shot: 10000
- files.sync-flag: 10000
- r2.get: 10000
- folders.create: 100
- folders.sync-flag: 100
- snapshot.delta: 84
- download-manifest: 20
- me: 1
- workspace: 1
- snapshot.full: 1

### s2-restart-unchanged (run 1)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runInitialReconcile | 1 | 3292 | 3292 | 0 |
| engine.runReconcile | 1 | 2872 | 2872 | 0 |
| poller.fetchSnapshot | 2 | 447 | 447 | 0 |
| client.fetchSnapshotFast | 2 | 442 | 442 | 0 |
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
| engine.runReconcile | 1 | 32 | 32 | 0 |
| engine.executeActions | 1 | 18 | 18 | 0 |
| engine.uploadLocalFile | 1 | 16 | 16 | 0 |
| client.uploadFile | 1 | 12 | 12 | 0 |
| poller.fetchSnapshot | 1 | 8 | 8 | 0 |
| client.fetchSnapshotFast | 1 | 7 | 7 | 0 |
| engine.flushSyncFlags | 1 | 4 | 4 | 0 |
| client.setFileSyncFlag | 1 | 4 | 4 | 0 |
| engine.notePendingPaths | 1 | 1 | 1 | 0 |

Requests by route (median run):

- snapshot.delta: 1
- upload.one-shot: 1
- files.sync-flag: 1

### s5-bulk-change (run 1)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runReconcile | 1 | 2495 | 2495 | 0 |
| engine.executeActions | 1 | 2129 | 2129 | 0 |
| engine.uploadLocalFile | 500 | 2065 | 6169 | 0 |
| client.uploadFile | 500 | 1745 | 3047 | 0 |
| engine.flushSyncFlags | 1 | 240 | 240 | 0 |
| client.setFileSyncFlag | 500 | 239 | 2078 | 0 |
| poller.fetchSnapshot | 1 | 6 | 6 | 0 |
| client.fetchSnapshotFast | 1 | 6 | 6 | 0 |
| engine.notePendingPaths | 1 | 4 | 4 | 0 |

Requests by route (median run):

- upload.one-shot: 500
- files.sync-flag: 500
- snapshot.delta: 1

### s4-rename-folder (run 1)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runReconcile | 12 | 68338 | 68338 | 0 |
| engine.executeActions | 4 | 65059 | 65059 | 0 |
| client.downloadFromPresignedUrl | 2000 | 58900 | 320998 | 0 |
| engine.uploadLocalFile | 1000 | 5553 | 16630 | 0 |
| client.uploadFile | 1000 | 4008 | 8339 | 0 |
| poller.fetchSnapshot | 14 | 947 | 947 | 0 |
| client.fetchSnapshotFast | 14 | 378 | 378 | 0 |
| engine.flushSyncFlags | 4 | 373 | 373 | 0 |
| client.setFileSyncFlag | 1000 | 373 | 2703 | 0 |
| engine.notePendingPaths | 9 | 83 | 83 | 0 |
| client.requestDownloadManifest | 2 | 15 | 15 | 0 |

Requests by route (median run):

- r2.get: 2000
- upload.one-shot: 1000
- files.sync-flag: 1000
- snapshot.delta: 14
- folders.create: 11
- folders.sync-flag: 11
- download-manifest: 4
