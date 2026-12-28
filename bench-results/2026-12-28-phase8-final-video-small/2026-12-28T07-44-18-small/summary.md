# Sync bench 2026-12-28T07-44-18 — scale small

small (1/10 of the asked sizes). 3 runs per scenario. NOT the packaged build: real SyncEngine + RemoteClient under vite-node in a 1 GiB-heap child (packaged build cannot be pointed at a local API, see src/main/dev-env.ts). Server: scripts/sync-bench/fake-api.ts on 127.0.0.1 (loopback; no real network, no D1/R2 — D1 writes and R2 ops are modelled counts).

Machine: Apple M2, 8 cores, 16 GB, darwin 24.6.0, node v22.20.0.

| Scenario | Wall | CPU | Peak RSS | Loop p99 | Read | Hashed | Sent | Received | Requests | R2 ops | Verified | Failed runs |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| s1-first-sync-video | 10 s (worst 23.4 s, spread 15 s, n=3) | 2.7 s (worst 2.9 s, spread 0.6 s, n=3) | 212 MB (worst 245 MB, spread 62 MB, n=3) | 26.4 ms (worst 55.9 ms, spread 32.2 ms, n=3) | 512 MB (worst 512 MB, spread 0 MB, n=3) | 256 MB (worst 256 MB, spread 0 MB, n=3) | 256 MB (worst 256 MB, spread 0 MB, n=3) | 0 MB (worst 0 MB, spread 0 MB, n=3) | 35 (worst 35, spread 0, n=3) | 27 (worst 27, spread 0, n=3) | yes | 0 |
| s6-metadata-only-touch-video | 0 s (worst 0 s, spread 0 s, n=3) | 1.3 s (worst 1.6 s, spread 0.9 s, n=3) | 184 MB (worst 186 MB, spread 71 MB, n=3) | 22.5 ms (worst 52.1 ms, spread 29.8 ms, n=3) | 256 MB (worst 256 MB, spread 0 MB, n=3) | 256 MB (worst 256 MB, spread 0 MB, n=3) | 0 MB (worst 0 MB, spread 0 MB, n=3) | 0 MB (worst 0 MB, spread 0 MB, n=3) | 1 (worst 1, spread 0, n=3) | 0 (worst 0, spread 0, n=3) | yes | 0 |
| s8-network-loss-at-50pct | 10.2 s (worst 27.3 s, spread 21.1 s, n=3) | 2.2 s (worst 3.3 s, spread 1.5 s, n=3) | 219 MB (worst 252 MB, spread 100 MB, n=3) | 55.7 ms (worst 58.7 ms, spread 31.3 ms, n=3) | 518 MB (worst 519 MB, spread 0.8 MB, n=3) | 256 MB (worst 256 MB, spread 0 MB, n=3) | 261 MB (worst 261 MB, spread 0 MB, n=3) | 0 MB (worst 0 MB, spread 0 MB, n=3) | 36 (worst 36, spread 0, n=3) | 28 (worst 28, spread 0, n=3) | yes | 0 |
| s8-app-kill-at-50pct | 14.5 s (worst 41.8 s, spread 32.6 s, n=3) | 1.9 s (worst 3 s, spread 1.2 s, n=3) | 194 MB (worst 236 MB, spread 105 MB, n=3) | 50.2 ms (worst 65.3 ms, spread 42.1 ms, n=3) | 392 MB (worst 392 MB, spread 0 MB, n=3) | 256 MB (worst 256 MB, spread 0 MB, n=3) | 276 MB (worst 277 MB, spread 3.6 MB, n=3) | 0 MB (worst 0 MB, spread 0 MB, n=3) | 43 (worst 43, spread 0, n=3) | 31 (worst 31, spread 0, n=3) | yes | 0 |

## Extra measurements

### s1-first-sync-video
- sizeMb: 256 (worst 256, spread 0, n=3)
- mbPerSec: 26 (worst 31, spread 20, n=3)
- sentOverChangedRatio: 1 (worst 1, spread 0, n=3)
- hashedOverChangedRatio: 1 (worst 1, spread 0, n=3)
- readOverChangedRatio: 2 (worst 2, spread 0, n=3)
- parts: 26 (worst 26, spread 0, n=3)

### s6-metadata-only-touch-video
- reuploaded: 0 (worst 0, spread 0, n=3)
- sentMb: 0 (worst 0, spread 0, n=3)
- readMb: 256 (worst 256, spread 0, n=3)
- hashedMb: 256 (worst 256, spread 0, n=3)

### s8-network-loss-at-50pct
- sentOverSizeRatio: 1 (worst 1, spread 0, n=3)
- uploadErrors: 0 (worst 0, spread 0, n=3)
- faultsFired: 2 (worst 3, spread 2, n=3)

### s8-app-kill-at-50pct
- bytesAtKillMb: 133 (worst 134, spread 2, n=3)
- totalSentMb: 276 (worst 277, spread 3.6, n=3)
- sentOverSizeRatio: 1.1 (worst 1.1, spread 0, n=3)
- resumedFromKilledSession: 1 (worst 1, spread 0, n=3)

## Stage timings (median run, ms busy / count)

### s1-first-sync-video (run 2)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runInitialReconcile | 1 | 7389 | 7389 | 0 |
| engine.executeActions | 2 | 7342 | 7342 | 0 |
| engine.uploadLocalFile | 1 | 7335 | 7335 | 0 |
| client.uploadFile | 1 | 6176 | 6176 | 0 |
| poller.fetchSnapshot | 2 | 39 | 39 | 0 |
| client.fetchSnapshotFast | 2 | 35 | 35 | 0 |
| engine.runReconcile | 1 | 8 | 8 | 0 |
| engine.flushSyncFlags | 2 | 2 | 2 | 0 |
| client.setFileSyncFlag | 1 | 2 | 2 | 0 |

Requests by route (median run):

- upload.part: 26
- me: 1
- workspace: 1
- snapshot.full: 1
- folders.create: 1
- folders.sync-flag: 1
- upload.init: 1
- upload.complete: 1
- files.sync-flag: 1
- snapshot.delta: 1

### s6-metadata-only-touch-video (run 2)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runReconcile | 1 | 507 | 507 | 0 |
| engine.executeActions | 1 | 502 | 502 | 0 |
| poller.fetchSnapshot | 1 | 2 | 2 | 0 |
| client.fetchSnapshotFast | 1 | 2 | 2 | 0 |
| engine.flushSyncFlags | 1 | 0 | 0 | 0 |
| engine.notePendingPaths | 1 | 0 | 0 | 0 |

Requests by route (median run):

- snapshot.delta: 1

### s8-network-loss-at-50pct (run 1)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runInitialReconcile | 1 | 8011 | 8011 | 0 |
| engine.executeActions | 2 | 7930 | 7930 | 0 |
| engine.uploadLocalFile | 1 | 7925 | 7925 | 0 |
| client.uploadFile | 1 | 4873 | 4873 | 0 |
| engine.flushSyncFlags | 2 | 40 | 40 | 0 |
| client.setFileSyncFlag | 1 | 36 | 36 | 0 |
| poller.fetchSnapshot | 2 | 32 | 32 | 0 |
| engine.runReconcile | 1 | 32 | 32 | 0 |
| client.fetchSnapshotFast | 2 | 29 | 29 | 0 |

Requests by route (median run):

- upload.part: 27
- me: 1
- workspace: 1
- snapshot.full: 1
- folders.create: 1
- folders.sync-flag: 1
- upload.init: 1
- upload.complete: 1
- files.sync-flag: 1
- snapshot.delta: 1

### s8-app-kill-at-50pct (run 2)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runInitialReconcile | 1 | 8262 | 8262 | 0 |
| engine.executeActions | 2 | 8188 | 8188 | 0 |
| engine.uploadLocalFile | 1 | 8186 | 8186 | 0 |
| client.uploadFile | 1 | 4626 | 4626 | 0 |
| poller.fetchSnapshot | 2 | 40 | 40 | 0 |
| client.fetchSnapshotFast | 2 | 36 | 36 | 0 |
| engine.runReconcile | 1 | 17 | 17 | 0 |
| engine.flushSyncFlags | 2 | 13 | 13 | 0 |
| client.setFileSyncFlag | 1 | 13 | 13 | 0 |

Requests by route (median run):

- upload.part: 30
- me: 2
- workspace: 2
- snapshot.full: 2
- folders.create: 1
- folders.sync-flag: 1
- upload.init: 1
- upload.status: 1
- upload.complete: 1
- files.sync-flag: 1
- snapshot.delta: 1
