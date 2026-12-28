# Sync bench 2026-12-28T04-36-25 — scale small

small (1/10 of the asked sizes). 3 runs per scenario. NOT the packaged build: real SyncEngine + RemoteClient under vite-node in a 1 GiB-heap child (packaged build cannot be pointed at a local API, see src/main/dev-env.ts). Server: scripts/sync-bench/fake-api.ts on 127.0.0.1 (loopback; no real network, no D1/R2 — D1 writes and R2 ops are modelled counts).

Machine: Apple M2, 8 cores, 16 GB, darwin 24.6.0, node v22.20.0.

| Scenario | Wall | CPU | Peak RSS | Loop p99 | Read | Hashed | Sent | Received | Requests | R2 ops | Verified | Failed runs |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| s1-first-sync-video | 60 s (worst 85.7 s, spread 47.6 s, n=3) | 6.5 s (worst 6.6 s, spread 1.3 s, n=3) | 149 MB (worst 157 MB, spread 16 MB, n=3) | 84 ms (worst 178 ms, spread 100 ms, n=3) | 512 MB (worst 512 MB, spread 0 MB, n=3) | 512 MB (worst 512 MB, spread 0 MB, n=3) | 256 MB (worst 256 MB, spread 0 MB, n=3) | 256 MB (worst 256 MB, spread 0 MB, n=3) | 38 (worst 38, spread 0, n=3) | 28 (worst 28, spread 0, n=3) | yes | 0 |
| s6-metadata-only-touch-video | 28.2 s (worst 43.2 s, spread 19.6 s, n=3) | 2.8 s (worst 5.8 s, spread 3 s, n=3) | 113 MB (worst 113 MB, spread 3 MB, n=3) | 96.9 ms (worst 105 ms, spread 30.9 ms, n=3) | 512 MB (worst 512 MB, spread 0 MB, n=3) | 256 MB (worst 512 MB, spread 256 MB, n=3) | 256 MB (worst 256 MB, spread 0 MB, n=3) | 0 MB (worst 256 MB, spread 256 MB, n=3) | 32 (worst 36, spread 5, n=3) | 27 (worst 28, spread 1, n=3) | yes | 0 |
| s8-network-loss-at-50pct | 38.8 s (worst 80.8 s, spread 45.8 s, n=3) | 5.1 s (worst 6.4 s, spread 1.4 s, n=3) | 143 MB (worst 190 MB, spread 52 MB, n=3) | 126 ms (worst 151 ms, spread 60.2 ms, n=3) | 518 MB (worst 518 MB, spread 0.5 MB, n=3) | 512 MB (worst 512 MB, spread 0 MB, n=3) | 261 MB (worst 261 MB, spread 0 MB, n=3) | 256 MB (worst 256 MB, spread 0 MB, n=3) | 39 (worst 39, spread 0, n=3) | 29 (worst 29, spread 0, n=3) | yes | 0 |
| s8-app-kill-at-50pct | 45.1 s (worst 65.7 s, spread 21.5 s, n=3) | 5.3 s (worst 6.1 s, spread 0.9 s, n=3) | 183 MB (worst 217 MB, spread 62 MB, n=3) | 115 ms (worst 119 ms, spread 35 ms, n=3) | 512 MB (worst 512 MB, spread 0 MB, n=3) | 512 MB (worst 512 MB, spread 0 MB, n=3) | 394 MB (worst 394 MB, spread 2.7 MB, n=3) | 256 MB (worst 256 MB, spread 0 MB, n=3) | 58 (worst 58, spread 0, n=3) | 44 (worst 44, spread 0, n=3) | yes | 0 |

## Extra measurements

### s1-first-sync-video
- sizeMb: 256 (worst 256, spread 0, n=3)
- mbPerSec: 4 (worst 7, spread 4, n=3)
- sentOverChangedRatio: 1 (worst 1, spread 0, n=3)
- hashedOverChangedRatio: 2 (worst 2, spread 0, n=3)
- readOverChangedRatio: 2 (worst 2, spread 0, n=3)
- parts: 26 (worst 26, spread 0, n=3)

### s6-metadata-only-touch-video
- reuploaded: 0 (worst 0, spread 0, n=3)
- sentMb: 256 (worst 256, spread 0, n=3)
- readMb: 512 (worst 512, spread 0, n=3)
- hashedMb: 256 (worst 512, spread 256, n=3)

### s8-network-loss-at-50pct
- sentOverSizeRatio: 1 (worst 1, spread 0, n=3)
- uploadErrors: 0 (worst 0, spread 0, n=3)
- faultsFired: 2 (worst 3, spread 2, n=3)

### s8-app-kill-at-50pct
- bytesAtKillMb: 130 (worst 131, spread 2.3, n=3)
- totalSentMb: 394 (worst 394, spread 2.7, n=3)
- sentOverSizeRatio: 1.5 (worst 1.5, spread 0, n=3)
- resumedFromKilledSession: 0 (worst 0, spread 0, n=3)

## Stage timings (median run, ms busy / count)

### s1-first-sync-video (run 2)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.executeActions | 3 | 47839 | 47839 | 0 |
| engine.runInitialReconcile | 1 | 33227 | 33227 | 0 |
| engine.uploadLocalFile | 1 | 32717 | 32717 | 0 |
| client.uploadFile | 1 | 22094 | 22094 | 0 |
| engine.runReconcile | 2 | 15179 | 15179 | 0 |
| client.downloadFromPresignedUrl | 1 | 15084 | 15084 | 0 |
| poller.fetchSnapshot | 3 | 513 | 513 | 0 |
| client.fetchSnapshotFast | 3 | 504 | 504 | 0 |
| engine.flushSyncFlags | 3 | 39 | 39 | 0 |
| client.setFileSyncFlag | 1 | 39 | 39 | 0 |
| client.requestDownloadManifest | 1 | 3 | 3 | 0 |
| engine.notePendingPaths | 1 | 1 | 1 | 0 |

Requests by route (median run):

- upload.part: 26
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
| engine.runReconcile | 1 | 37994 | 37994 | 0 |
| engine.executeActions | 1 | 37973 | 37973 | 0 |
| engine.uploadLocalFile | 1 | 37972 | 37972 | 0 |
| client.uploadFile | 1 | 30841 | 30841 | 0 |
| poller.fetchSnapshot | 3 | 242 | 242 | 0 |
| client.fetchSnapshotFast | 3 | 240 | 240 | 0 |
| engine.flushSyncFlags | 1 | 6 | 6 | 0 |
| client.setFileSyncFlag | 1 | 6 | 6 | 0 |
| engine.notePendingPaths | 1 | 0 | 0 | 0 |

Requests by route (median run):

- upload.part: 26
- snapshot.delta: 3
- upload.init: 1
- upload.complete: 1
- files.sync-flag: 1

### s8-network-loss-at-50pct (run 2)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.executeActions | 3 | 29536 | 29536 | 0 |
| engine.runInitialReconcile | 1 | 22363 | 22363 | 0 |
| engine.uploadLocalFile | 1 | 21882 | 21882 | 0 |
| client.uploadFile | 1 | 15917 | 15917 | 0 |
| engine.runReconcile | 2 | 7660 | 7660 | 0 |
| client.downloadFromPresignedUrl | 1 | 7620 | 7620 | 0 |
| poller.fetchSnapshot | 3 | 404 | 404 | 0 |
| client.fetchSnapshotFast | 3 | 388 | 388 | 0 |
| engine.flushSyncFlags | 3 | 5 | 5 | 0 |
| client.setFileSyncFlag | 1 | 5 | 5 | 0 |
| client.requestDownloadManifest | 1 | 2 | 2 | 0 |
| engine.notePendingPaths | 1 | 0 | 0 | 0 |

Requests by route (median run):

- upload.part: 27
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

### s8-app-kill-at-50pct (run 2)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.executeActions | 3 | 27925 | 27925 | 0 |
| engine.runInitialReconcile | 1 | 14359 | 14359 | 0 |
| engine.uploadLocalFile | 1 | 14162 | 14162 | 0 |
| engine.runReconcile | 2 | 13778 | 13778 | 0 |
| client.downloadFromPresignedUrl | 1 | 13697 | 13697 | 0 |
| client.uploadFile | 1 | 11399 | 11399 | 0 |
| poller.fetchSnapshot | 3 | 184 | 184 | 0 |
| client.fetchSnapshotFast | 3 | 81 | 81 | 0 |
| engine.flushSyncFlags | 3 | 4 | 4 | 0 |
| client.setFileSyncFlag | 1 | 4 | 4 | 0 |
| client.requestDownloadManifest | 1 | 1 | 1 | 0 |
| engine.notePendingPaths | 1 | 0 | 0 | 0 |

Requests by route (median run):

- upload.part: 42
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
