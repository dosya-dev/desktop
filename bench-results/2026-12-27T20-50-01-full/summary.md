# Sync bench 2026-12-27T20-50-01 — scale full

full-as-run (100k small files; RAW 100x50 MB = 1/20 of 2,000; video 2 GB = 1/10 of 20 GB). 5 runs per scenario. NOT the packaged build: real SyncEngine + RemoteClient under vite-node in a 1 GiB-heap child (packaged build cannot be pointed at a local API, see src/main/dev-env.ts). Server: scripts/sync-bench/fake-api.ts on 127.0.0.1 (loopback; no real network, no D1/R2 — D1 writes and R2 ops are modelled counts).

Machine: Apple M2, 8 cores, 16 GB, darwin 24.6.0, node v22.20.0.

| Scenario | Wall | CPU | Peak RSS | Loop p99 | Read | Hashed | Sent | Received | Requests | R2 ops | Verified | Failed runs |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| s1-first-sync-video | 52.7 s (worst 68.7 s, spread 19.7 s, n=5) | 27.3 s (worst 28.8 s, spread 2.8 s, n=5) | 232 MB (worst 232 MB, spread 22 MB, n=5) | 27.3 ms (worst 36 ms, spread 13.3 ms, n=5) | 4,096 MB (worst 4,096 MB, spread 0 MB, n=5) | 4,096 MB (worst 4,096 MB, spread 0 MB, n=5) | 2,048 MB (worst 2,048 MB, spread 0 MB, n=5) | 2,048 MB (worst 2,048 MB, spread 0 MB, n=5) | 217 (worst 219, spread 2, n=5) | 207 (worst 207, spread 0, n=5) | yes | 0 |
| s6-metadata-only-touch-video | 38.1 s (worst 78.7 s, spread 60 s, n=5) | 25.9 s (worst 28.5 s, spread 16.1 s, n=5) | 157 MB (worst 163 MB, spread 27 MB, n=5) | 26.8 ms (worst 40.8 ms, spread 18 ms, n=5) | 4,096 MB (worst 4,096 MB, spread 0 MB, n=5) | 4,096 MB (worst 4,096 MB, spread 2,048 MB, n=5) | 2,048 MB (worst 2,048 MB, spread 0 MB, n=5) | 2,048 MB (worst 2,048 MB, spread 2,048 MB, n=5) | 214 (worst 216, spread 6, n=5) | 207 (worst 207, spread 1, n=5) | yes | 0 |
| s8-network-loss-at-50pct | 51.7 s (worst 54.8 s, spread 9.9 s, n=5) | 25.7 s (worst 31.7 s, spread 8.9 s, n=5) | 234 MB (worst 240 MB, spread 35 MB, n=5) | 26.9 ms (worst 28.9 ms, spread 4.7 ms, n=5) | 4,102 MB (worst 4,328 MB, spread 227 MB, n=5) | 4,096 MB (worst 4,096 MB, spread 0 MB, n=5) | 2,053 MB (worst 2,053 MB, spread 0 MB, n=5) | 2,048 MB (worst 3,643 MB, spread 1,595 MB, n=5) | 218 (worst 218, spread 0, n=5) | 208 (worst 208, spread 0, n=5) | yes | 0 |
| s8-app-kill-at-50pct | 58.2 s (worst 64.8 s, spread 18.2 s, n=5) | 25.8 s (worst 25.9 s, spread 4.7 s, n=5) | 234 MB (worst 247 MB, spread 22 MB, n=5) | 27.2 ms (worst 27.7 ms, spread 5.2 ms, n=5) | 4,096 MB (worst 4,096 MB, spread 0 MB, n=5) | 4,096 MB (worst 4,096 MB, spread 0 MB, n=5) | 3,083 MB (worst 3,086 MB, spread 6.8 MB, n=5) | 2,048 MB (worst 2,048 MB, spread 0 MB, n=5) | 325 (worst 325, spread 0, n=5) | 311 (worst 311, spread 0, n=5) | yes | 0 |
| baseline-put-small-files | 10.1 s (worst 12.6 s, spread 8.4 s, n=5) | – | – | – | – | – | 19.5 MB (worst 19.5 MB, spread 0 MB, n=5) | 0 MB (worst 0 MB, spread 0 MB, n=5) | 20,000 (worst 20,000, spread 0, n=5) | 20,000 (worst 20,000, spread 0, n=5) | yes | 0 |
| baseline-put-large | 15.7 s (worst 18.3 s, spread 9 s, n=5) | – | – | – | – | – | 2,048 MB (worst 2,048 MB, spread 0 MB, n=5) | 0 MB (worst 0 MB, spread 0 MB, n=5) | 1 (worst 1, spread 0, n=5) | 1 (worst 1, spread 0, n=5) | yes | 0 |

## Extra measurements

### s1-first-sync-video
- sizeMb: 2,048 (worst 2,048, spread 0, n=5)
- mbPerSec: 39 (worst 42, spread 12, n=5)
- sentOverChangedRatio: 1 (worst 1, spread 0, n=5)
- hashedOverChangedRatio: 2 (worst 2, spread 0, n=5)
- readOverChangedRatio: 2 (worst 2, spread 0, n=5)
- parts: 205 (worst 205, spread 0, n=5)

### s6-metadata-only-touch-video
- reuploaded: 0 (worst 0, spread 0, n=5)
- sentMb: 2,048 (worst 2,048, spread 0, n=5)
- readMb: 4,096 (worst 4,096, spread 0, n=5)
- hashedMb: 4,096 (worst 4,096, spread 2,048, n=5)

### s8-network-loss-at-50pct
- sentOverSizeRatio: 1 (worst 1, spread 0, n=5)
- uploadErrors: 0 (worst 0, spread 0, n=5)
- faultsFired: 3 (worst 5, spread 4, n=5)

### s8-app-kill-at-50pct
- bytesAtKillMb: 1,028 (worst 1,031, spread 6, n=5)
- totalSentMb: 3,083 (worst 3,086, spread 6.8, n=5)
- sentOverSizeRatio: 1.5 (worst 1.5, spread 0, n=5)
- resumedFromKilledSession: 0 (worst 0, spread 0, n=5)

### baseline-put-small-files
- files: 20,000 (worst 20,000, spread 0, n=5)
- filesPerSec: 1,978 (worst 4,692, spread 3,110, n=5)
- concurrency: 8 (worst 8, spread 0, n=5)

### baseline-put-large
- sizeMb: 2,048 (worst 2,048, spread 0, n=5)
- mbPerSec: 130 (worst 220, spread 108, n=5)

## Stage timings (median run, ms busy / count)

### s1-first-sync-video (run 2)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.executeActions | 3 | 48695 | 48695 | 0 |
| engine.runInitialReconcile | 1 | 34282 | 34282 | 0 |
| engine.uploadLocalFile | 1 | 34236 | 34236 | 0 |
| client.uploadFile | 1 | 26020 | 26020 | 0 |
| engine.runReconcile | 2 | 14469 | 14469 | 0 |
| client.downloadFromPresignedUrl | 1 | 14431 | 14431 | 0 |
| poller.fetchSnapshot | 3 | 41 | 41 | 0 |
| client.fetchSnapshotFast | 3 | 36 | 36 | 0 |
| engine.flushSyncFlags | 3 | 3 | 3 | 0 |
| client.setFileSyncFlag | 1 | 3 | 3 | 0 |
| client.requestDownloadManifest | 1 | 1 | 1 | 0 |
| engine.notePendingPaths | 1 | 0 | 0 | 0 |

Requests by route (median run):

- upload.part: 205
- snapshot.delta: 2
- me: 1
- workspace: 1
- snapshot.full: 1
- folders.create: 1
- folders.sync-flag: 1
- upload.init: 1
- upload.complete: 1
- files.sync-flag: 1
- download-manifest: 1
- r2.get: 1

### s6-metadata-only-touch-video (run 1)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runReconcile | 3 | 44367 | 44367 | 0 |
| engine.executeActions | 3 | 44328 | 44328 | 0 |
| engine.uploadLocalFile | 1 | 31920 | 31920 | 0 |
| client.uploadFile | 1 | 23908 | 23908 | 0 |
| client.downloadFromPresignedUrl | 1 | 12382 | 12382 | 0 |
| poller.fetchSnapshot | 4 | 21 | 21 | 0 |
| client.fetchSnapshotFast | 4 | 18 | 18 | 0 |
| engine.flushSyncFlags | 3 | 3 | 3 | 0 |
| client.setFileSyncFlag | 1 | 3 | 3 | 0 |
| client.requestDownloadManifest | 1 | 1 | 1 | 0 |
| engine.notePendingPaths | 2 | 0 | 0 | 0 |

Requests by route (median run):

- upload.part: 205
- snapshot.delta: 4
- upload.init: 1
- upload.complete: 1
- files.sync-flag: 1
- download-manifest: 1
- r2.get: 1

### s8-network-loss-at-50pct (run 1)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.executeActions | 3 | 47676 | 47676 | 0 |
| engine.runInitialReconcile | 1 | 34172 | 34172 | 0 |
| engine.uploadLocalFile | 1 | 34117 | 34117 | 0 |
| client.uploadFile | 1 | 24471 | 24471 | 0 |
| engine.runReconcile | 2 | 13564 | 13564 | 0 |
| client.downloadFromPresignedUrl | 1 | 13534 | 13534 | 0 |
| poller.fetchSnapshot | 3 | 34 | 34 | 0 |
| client.fetchSnapshotFast | 3 | 29 | 29 | 0 |
| engine.flushSyncFlags | 3 | 7 | 7 | 0 |
| client.setFileSyncFlag | 1 | 7 | 7 | 0 |
| client.requestDownloadManifest | 1 | 1 | 1 | 0 |
| engine.notePendingPaths | 1 | 0 | 0 | 0 |

Requests by route (median run):

- upload.part: 206
- snapshot.delta: 2
- me: 1
- workspace: 1
- snapshot.full: 1
- folders.create: 1
- folders.sync-flag: 1
- upload.init: 1
- upload.complete: 1
- files.sync-flag: 1
- download-manifest: 1
- r2.get: 1

### s8-app-kill-at-50pct (run 1)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.executeActions | 3 | 44759 | 44759 | 0 |
| engine.runInitialReconcile | 1 | 30369 | 30369 | 0 |
| engine.uploadLocalFile | 1 | 30323 | 30323 | 0 |
| client.uploadFile | 1 | 22504 | 22504 | 0 |
| engine.runReconcile | 2 | 14464 | 14464 | 0 |
| client.downloadFromPresignedUrl | 1 | 14410 | 14410 | 0 |
| poller.fetchSnapshot | 3 | 35 | 35 | 0 |
| client.fetchSnapshotFast | 3 | 30 | 30 | 0 |
| engine.flushSyncFlags | 3 | 7 | 7 | 0 |
| client.setFileSyncFlag | 1 | 6 | 6 | 0 |
| client.requestDownloadManifest | 1 | 1 | 1 | 0 |
| engine.notePendingPaths | 1 | 0 | 0 | 0 |

Requests by route (median run):

- upload.part: 309
- me: 2
- workspace: 2
- snapshot.full: 2
- upload.init: 2
- snapshot.delta: 2
- folders.create: 1
- folders.sync-flag: 1
- upload.complete: 1
- files.sync-flag: 1
- download-manifest: 1
- r2.get: 1
