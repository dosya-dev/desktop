# Sync bench 2026-12-28T04-48-09 — scale small

small (1/10 of the asked sizes). 3 runs per scenario. NOT the packaged build: real SyncEngine + RemoteClient under vite-node in a 1 GiB-heap child (packaged build cannot be pointed at a local API, see src/main/dev-env.ts). Server: scripts/sync-bench/fake-api.ts on 127.0.0.1 (loopback; no real network, no D1/R2 — D1 writes and R2 ops are modelled counts).

Machine: Apple M2, 8 cores, 16 GB, darwin 24.6.0, node v22.20.0.

| Scenario | Wall | CPU | Peak RSS | Loop p99 | Read | Hashed | Sent | Received | Requests | R2 ops | Verified | Failed runs |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| s1-first-sync-video | 28.2 s (worst 39.8 s, spread 21.5 s, n=3) | 2.8 s (worst 3.4 s, spread 1.3 s, n=3) | 148 MB (worst 191 MB, spread 48 MB, n=3) | 87.4 ms (worst 106 ms, spread 21.6 ms, n=3) | 512 MB (worst 512 MB, spread 0 MB, n=3) | 256 MB (worst 256 MB, spread 0 MB, n=3) | 256 MB (worst 256 MB, spread 0 MB, n=3) | 0 MB (worst 0 MB, spread 0 MB, n=3) | 35 (worst 35, spread 0, n=3) | 27 (worst 27, spread 0, n=3) | yes | 0 |
| s6-metadata-only-touch-video | 14.7 s (worst 14.8 s, spread 13.6 s, n=3) | 2.3 s (worst 2.5 s, spread 0.7 s, n=3) | 116 MB (worst 121 MB, spread 12 MB, n=3) | 57.3 ms (worst 77.7 ms, spread 24.3 ms, n=3) | 512 MB (worst 512 MB, spread 0 MB, n=3) | 256 MB (worst 256 MB, spread 0 MB, n=3) | 256 MB (worst 256 MB, spread 0 MB, n=3) | 0 MB (worst 0 MB, spread 0 MB, n=3) | 31 (worst 31, spread 1, n=3) | 27 (worst 27, spread 0, n=3) | yes | 0 |
| s8-network-loss-at-50pct | 26.9 s (worst 36.5 s, spread 20.1 s, n=3) | 2.6 s (worst 3.1 s, spread 1.1 s, n=3) | 193 MB (worst 199 MB, spread 35 MB, n=3) | 70.4 ms (worst 91.4 ms, spread 30.9 ms, n=3) | 518 MB (worst 518 MB, spread 0.6 MB, n=3) | 256 MB (worst 256 MB, spread 0 MB, n=3) | 261 MB (worst 261 MB, spread 0 MB, n=3) | 0 MB (worst 0 MB, spread 0 MB, n=3) | 36 (worst 36, spread 0, n=3) | 28 (worst 28, spread 0, n=3) | yes | 0 |
| s8-app-kill-at-50pct | 22.5 s (worst 35.8 s, spread 17 s, n=3) | 1.7 s (worst 2.1 s, spread 0.5 s, n=3) | 178 MB (worst 200 MB, spread 46 MB, n=3) | 87 ms (worst 92.5 ms, spread 11.1 ms, n=3) | 392 MB (worst 392 MB, spread 0 MB, n=3) | 256 MB (worst 256 MB, spread 0 MB, n=3) | 272 MB (worst 275 MB, spread 3.4 MB, n=3) | 0 MB (worst 0 MB, spread 0 MB, n=3) | 43 (worst 43, spread 0, n=3) | 31 (worst 31, spread 0, n=3) | yes | 0 |

## Extra measurements

### s1-first-sync-video
- sizeMb: 256 (worst 256, spread 0, n=3)
- mbPerSec: 9 (worst 14, spread 8, n=3)
- sentOverChangedRatio: 1 (worst 1, spread 0, n=3)
- hashedOverChangedRatio: 1 (worst 1, spread 0, n=3)
- readOverChangedRatio: 2 (worst 2, spread 0, n=3)
- parts: 26 (worst 26, spread 0, n=3)

### s6-metadata-only-touch-video
- reuploaded: 0 (worst 0, spread 0, n=3)
- sentMb: 256 (worst 256, spread 0, n=3)
- readMb: 512 (worst 512, spread 0, n=3)
- hashedMb: 256 (worst 256, spread 0, n=3)

### s8-network-loss-at-50pct
- sentOverSizeRatio: 1 (worst 1, spread 0, n=3)
- uploadErrors: 0 (worst 0, spread 0, n=3)
- faultsFired: 2 (worst 3, spread 2, n=3)

### s8-app-kill-at-50pct
- bytesAtKillMb: 129 (worst 132, spread 3.4, n=3)
- totalSentMb: 272 (worst 275, spread 3.4, n=3)
- sentOverSizeRatio: 1.1 (worst 1.1, spread 0, n=3)
- resumedFromKilledSession: 1 (worst 1, spread 0, n=3)

## Stage timings (median run, ms busy / count)

### s1-first-sync-video (run 1)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runInitialReconcile | 1 | 17971 | 17971 | 0 |
| engine.executeActions | 2 | 17827 | 17827 | 0 |
| engine.uploadLocalFile | 1 | 17816 | 17816 | 0 |
| client.uploadFile | 1 | 13852 | 13852 | 0 |
| poller.fetchSnapshot | 2 | 132 | 132 | 0 |
| client.fetchSnapshotFast | 2 | 128 | 128 | 0 |
| engine.runReconcile | 1 | 88 | 88 | 0 |
| engine.flushSyncFlags | 2 | 4 | 4 | 0 |
| client.setFileSyncFlag | 1 | 4 | 4 | 0 |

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

### s6-metadata-only-touch-video (run 1)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runReconcile | 2 | 19741 | 19741 | 0 |
| engine.executeActions | 2 | 19687 | 19687 | 0 |
| engine.uploadLocalFile | 1 | 19684 | 19684 | 0 |
| client.uploadFile | 1 | 12115 | 12115 | 0 |
| poller.fetchSnapshot | 2 | 43 | 43 | 0 |
| client.fetchSnapshotFast | 2 | 33 | 33 | 0 |
| engine.flushSyncFlags | 2 | 5 | 5 | 0 |
| client.setFileSyncFlag | 1 | 5 | 5 | 0 |
| engine.notePendingPaths | 1 | 0 | 0 | 0 |

Requests by route (median run):

- upload.part: 26
- snapshot.delta: 2
- upload.init: 1
- upload.complete: 1
- files.sync-flag: 1

### s8-network-loss-at-50pct (run 2)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runInitialReconcile | 1 | 20085 | 20085 | 0 |
| engine.executeActions | 2 | 19914 | 19914 | 0 |
| engine.uploadLocalFile | 1 | 19908 | 19908 | 0 |
| client.uploadFile | 1 | 14517 | 14517 | 0 |
| poller.fetchSnapshot | 2 | 144 | 144 | 0 |
| client.fetchSnapshotFast | 2 | 91 | 91 | 0 |
| engine.runReconcile | 1 | 30 | 30 | 0 |
| engine.flushSyncFlags | 2 | 4 | 4 | 0 |
| client.setFileSyncFlag | 1 | 4 | 4 | 0 |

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
| engine.runInitialReconcile | 1 | 9964 | 9964 | 0 |
| engine.executeActions | 2 | 9800 | 9800 | 0 |
| engine.uploadLocalFile | 1 | 9799 | 9799 | 0 |
| client.uploadFile | 1 | 7332 | 7332 | 0 |
| poller.fetchSnapshot | 2 | 99 | 99 | 0 |
| client.fetchSnapshotFast | 2 | 95 | 95 | 0 |
| engine.runReconcile | 1 | 8 | 8 | 0 |
| engine.flushSyncFlags | 2 | 4 | 4 | 0 |
| client.setFileSyncFlag | 1 | 4 | 4 | 0 |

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
