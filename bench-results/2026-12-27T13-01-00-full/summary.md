# Sync bench 2026-12-27T13-01-00 — scale full

full-as-run (100k small files; RAW 100x50 MB = 1/20 of 2,000; video 2 GB = 1/10 of 20 GB). 5 runs per scenario. NOT the packaged build: real SyncEngine + RemoteClient under vite-node in a 1 GiB-heap child (packaged build cannot be pointed at a local API, see src/main/dev-env.ts). Server: scripts/sync-bench/fake-api.ts on 127.0.0.1 (loopback; no real network, no D1/R2 — D1 writes and R2 ops are modelled counts).

Machine: Apple M2, 8 cores, 16 GB, darwin 24.6.0, node v22.20.0.

| Scenario | Wall | CPU | Peak RSS | Loop p99 | Read | Hashed | Sent | Received | Requests | R2 ops | Verified | Failed runs |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| s1-first-sync-small-files | 668 s (worst 3,400 s, spread 2,741 s, n=5) | 393 s (worst 936 s, spread 549 s, n=5) | 660 MB (worst 698 MB, spread 185 MB, n=5) | 22.3 ms (worst 145 ms, spread 123 ms, n=5) | 97.7 MB (worst 97.7 MB, spread 0 MB, n=5) | 293 MB (worst 293 MB, spread 0 MB, n=5) | 100 MB (worst 100 MB, spread 0.1 MB, n=5) | 182 MB (worst 199 MB, spread 19.7 MB, n=5) | 302,371 (worst 302,761, spread 393, n=5) | 200,000 (worst 200,000, spread 0, n=5) | yes | 0 |
| s2-restart-unchanged | 6.9 s (worst 69.4 s, spread 62.5 s, n=5) | 7.1 s (worst 17.8 s, spread 10.8 s, n=5) | 432 MB (worst 440 MB, spread 144 MB, n=5) | 137 ms (worst 154 ms, spread 28.8 ms, n=5) | 0 MB (worst 0 MB, spread 0 MB, n=5) | 0 MB (worst 0 MB, spread 0 MB, n=5) | 0 MB (worst 0 MB, spread 0 MB, n=5) | 22.1 MB (worst 22.3 MB, spread 0.5 MB, n=5) | 23 (worst 25, spread 2, n=5) | 0 (worst 0, spread 0, n=5) | yes | 0 |
| s3-one-edit-latency | 3.3 s (worst 3.4 s, spread 0 s, n=5) | 0.1 s (worst 0.1 s, spread 0 s, n=5) | 286 MB (worst 297 MB, spread 145 MB, n=5) | 22.7 ms (worst 23.6 ms, spread 1.2 ms, n=5) | 0 MB (worst 0 MB, spread 0 MB, n=5) | 0 MB (worst 0 MB, spread 0 MB, n=5) | 0 MB (worst 0 MB, spread 0 MB, n=5) | 0.1 MB (worst 0.1 MB, spread 0 MB, n=5) | 3 (worst 4, spread 1, n=5) | 1 (worst 1, spread 0, n=5) | yes | 0 |
| s5-bulk-change | 6.7 s (worst 14.2 s, spread 7.7 s, n=5) | 5 s (worst 10.1 s, spread 5.3 s, n=5) | 339 MB (worst 361 MB, spread 93 MB, n=5) | 33.6 ms (worst 37.8 ms, spread 8.5 ms, n=5) | 4.9 MB (worst 4.9 MB, spread 0 MB, n=5) | 9.8 MB (worst 9.8 MB, spread 0 MB, n=5) | 5 MB (worst 5 MB, spread 0 MB, n=5) | 1.8 MB (worst 1.8 MB, spread 0 MB, n=5) | 10,001 (worst 10,001, spread 0, n=5) | 5,000 (worst 5,000, spread 0, n=5) | yes | 0 |
| s4-rename-folder | 83.5 s (worst 136 s, spread 115 s, n=4) | 54.5 s (worst 79.1 s, spread 64.4 s, n=4) | 495 MB (worst 537 MB, spread 164 MB, n=4) | 22.7 ms (worst 61.1 ms, spread 39 ms, n=4) | 9.8 MB (worst 9.8 MB, spread 0 MB, n=4) | 29.3 MB (worst 39.1 MB, spread 19.6 MB, n=4) | 10 MB (worst 10.1 MB, spread 0.2 MB, n=4) | 18.2 MB (worst 34.6 MB, spread 30.9 MB, n=4) | 40,236 (worst 40,270, spread 10,067, n=4) | 30,000 (worst 30,000, spread 10,000, n=4) | yes | 1 |
| s1-first-sync-raw | 119 s (worst 506 s, spread 446 s, n=5) | 69.8 s (worst 126 s, spread 60 s, n=5) | 261 MB (worst 301 MB, spread 63 MB, n=5) | 22 ms (worst 91.6 ms, spread 69.6 ms, n=5) | 8,497 MB (worst 8,609 MB, spread 859 MB, n=5) | 18,397 MB (worst 18,459 MB, spread 759 MB, n=5) | 5,000 MB (worst 5,000 MB, spread 0 MB, n=5) | 4,900 MB (worst 4,950 MB, spread 100 MB, n=5) | 427 (worst 436, spread 16, n=5) | 198 (worst 199, spread 2, n=5) | yes | 0 |
| s6-metadata-only-touch-raw | 0 s (worst 0 s, spread 0 s, n=5) | 15.8 s (worst 17.1 s, spread 15.4 s, n=5) | 162 MB (worst 169 MB, spread 56 MB, n=5) | 22.1 ms (worst 24.2 ms, spread 3.5 ms, n=5) | 1,301 MB (worst 1,532 MB, spread 1,382 MB, n=5) | 1,351 MB (worst 1,582 MB, spread 1,382 MB, n=5) | 50 MB (worst 50 MB, spread 0 MB, n=5) | 0 MB (worst 0 MB, spread 0 MB, n=5) | 6 (worst 6, spread 1, n=5) | 1 (worst 1, spread 0, n=5) | yes | 0 |
| s1-first-sync-pull | 64 s (worst 193 s, spread 133 s, n=5) | 31.1 s (worst 68.6 s, spread 37.7 s, n=5) | 230 MB (worst 235 MB, spread 20 MB, n=5) | 22.1 ms (worst 96.3 ms, spread 74.2 ms, n=5) | 0 MB (worst 0 MB, spread 0 MB, n=5) | 9.8 MB (worst 9.8 MB, spread 0 MB, n=5) | 0.1 MB (worst 0.1 MB, spread 0 MB, n=5) | 13 MB (worst 13 MB, spread 0.1 MB, n=5) | 10,028 (worst 10,032, spread 5, n=5) | 10,000 (worst 10,000, spread 0, n=5) | yes | 0 |
| s3-edit-a-to-b-latency | 19.9 s (worst 22.9 s, spread 11.7 s, n=15) | 0.1 s (worst 0.1 s, spread 0 s, n=15) | 180 MB (worst 185 MB, spread 99 MB, n=15) | 22.3 ms (worst 31 ms, spread 8.8 ms, n=15) | 0 MB (worst 0 MB, spread 0 MB, n=15) | 0 MB (worst 0 MB, spread 0 MB, n=15) | 0 MB (worst 0 MB, spread 0 MB, n=15) | 0 MB (worst 0 MB, spread 0 MB, n=15) | 8 (worst 8, spread 0, n=15) | 2 (worst 2, spread 0, n=15) | yes | 0 |
| s7-reconnect-both-sides | 31.1 s (worst 59.6 s, spread 32.4 s, n=5) | 1.2 s (worst 1.9 s, spread 0.7 s, n=5) | 229 MB (worst 233 MB, spread 6 MB, n=5) | 26.2 ms (worst 288 ms, spread 265 ms, n=5) | 0.1 MB (worst 0.1 MB, spread 0 MB, n=5) | 0.2 MB (worst 0.2 MB, spread 0 MB, n=5) | 0.1 MB (worst 0.1 MB, spread 0 MB, n=5) | 2.3 MB (worst 2.4 MB, spread 0.1 MB, n=5) | 162 (worst 212, spread 51, n=5) | 102 (worst 152, spread 50, n=5) | yes | 0 |
| s9-idle | 180 s (worst 2,479 s, spread 2,299 s, n=5) | 0.3 s (worst 1.2 s, spread 0.9 s, n=5) | 157 MB (worst 158 MB, spread 79 MB, n=5) | 22.3 ms (worst 28.2 ms, spread 6 ms, n=5) | 0 MB (worst 0 MB, spread 0 MB, n=5) | 0 MB (worst 0 MB, spread 0 MB, n=5) | 0 MB (worst 0 MB, spread 0 MB, n=5) | 0.1 MB (worst 0.1 MB, spread 0 MB, n=5) | 12 (worst 22, spread 10, n=5) | 0 (worst 0, spread 0, n=5) | yes | 0 |
| baseline-put-small-files | 2.3 s (worst 5.2 s, spread 2.9 s, n=5) | – | – | – | – | – | 19.5 MB (worst 19.5 MB, spread 0 MB, n=5) | 0 MB (worst 0 MB, spread 0 MB, n=5) | 20,000 (worst 20,000, spread 0, n=5) | 20,000 (worst 20,000, spread 0, n=5) | yes | 0 |
| baseline-put-large | – | – | – | – | – | – | – | – | – | – | yes | 5 |

## Extra measurements

### s1-first-sync-small-files
- files: 100,000 (worst 100,000, spread 0, n=5)
- filesPerSec: 150 (worst 152, spread 123, n=5)
- startMs: 584 (worst 15,803, spread 15,230, n=5)

### s2-restart-unchanged
- stopMs: 117 (worst 156, spread 40, n=5)
- startMs: 623 (worst 3,662, spread 3,059, n=5)
- requestsTotal: 23 (worst 25, spread 2, n=5)

### s3-one-edit-latency
- saveToCommitMs: 2,183 (worst 2,194, spread 15, n=5)

### s5-bulk-change
- changed: 5,000 (worst 5,000, spread 0, n=5)
- saveToLastCommitMs: 5,472 (worst 13,083, spread 7,768, n=5)
- changedBytesMb: 4.9 (worst 4.9, spread 0, n=5)

### s4-rename-folder
- filesInFolder: 10,000 (worst 10,000, spread 0, n=4)
- reuploadedMb: 10 (worst 10.1, spread 0.2, n=4)
- r2Puts: 10,000 (worst 10,000, spread 0, n=4)

### s1-first-sync-raw
- totalMb: 5,000 (worst 5,000, spread 0, n=5)
- mbPerSec: 42 (worst 82, spread 72, n=5)
- sentOverChangedRatio: 1 (worst 1, spread 0, n=5)
- hashedOverChangedRatio: 3.7 (worst 3.7, spread 0.2, n=5)
- readOverChangedRatio: 1.7 (worst 1.7, spread 0.2, n=5)

### s6-metadata-only-touch-raw
- reuploaded: 0 (worst 0, spread 0, n=5)
- sentMb: 50 (worst 50, spread 0, n=5)
- readMb: 1,301 (worst 1,532, spread 1,382, n=5)
- hashedMb: 1,351 (worst 1,582, spread 1,382, n=5)

### s1-first-sync-pull
- files: 10,000 (worst 10,000, spread 0, n=5)
- filesPerSec: 156 (worst 167, spread 115, n=5)

### s3-edit-a-to-b-latency
- saveToCommitMs: 1,153 (worst 2,112, spread 968, n=15)
- commitToDeviceBMs: 18,712 (worst 21,777, spread 11,731, n=15)
- requestsA: 0 (worst 0, spread 0, n=15)
- bRequests: 8 (worst 10, spread 2, n=15)
- pollIntervalMs: 30,000 (worst 30,000, spread 0, n=15)
- echoDownloadsOnA: 0 (worst 0, spread 0, n=15)
- echoUploadsOnB: 0 (worst 0, spread 0, n=15)

### s7-reconnect-both-sides
- convergeMs: 4,758 (worst 5,569, spread 910, n=5)
- conflictCopies: 1 (worst 1, spread 0, n=5)
- changedEachSide: 50 (worst 50, spread 0, n=5)
- filesInTree: 10,000 (worst 10,000, spread 0, n=5)
- requestsOnReconnect: 162 (worst 212, spread 51, n=5)

### s9-idle
- minutes: 3 (worst 41.3, spread 38.3, n=5)
- cpuMsPerMinA: 102 (worst 105, spread 77, n=5)
- cpuMsPerMinB: 96 (worst 97, spread 70, n=5)
- requestsPerMinBoth: 4 (worst 4, spread 3.5, n=5)
- kbPerMinBoth: 28 (worst 28, spread 24, n=5)
- rssMbA: 157 (worst 158, spread 79, n=5)
- rssMbB: 167 (worst 172, spread 94, n=5)
- readMbA: 0 (worst 0, spread 0, n=5)
- fullListings: 0 (worst 0, spread 0, n=5)
- deltaPolls: 12 (worst 22, spread 10, n=5)

### baseline-put-small-files
- files: 20,000 (worst 20,000, spread 0, n=5)
- filesPerSec: 8,554 (worst 8,584, spread 4,732, n=5)
- concurrency: 8 (worst 8, spread 0, n=5)

## Stage timings (median run, ms busy / count)

### s1-first-sync-small-files (run 4)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.executeActions | 4 | 652195 | 652195 | 0 |
| engine.runReconcile | 123 | 614078 | 614079 | 0 |
| client.downloadFromPresignedUrl | 100000 | 605138 | 3415693 | 0 |
| engine.runInitialReconcile | 1 | 50946 | 50946 | 0 |
| engine.uploadLocalFile | 100000 | 44581 | 133336 | 0 |
| client.uploadFile | 100000 | 35258 | 76531 | 0 |
| engine.flushSyncFlags | 4 | 4549 | 4549 | 0 |
| client.setFileSyncFlag | 100000 | 4538 | 33067 | 0 |
| poller.fetchSnapshot | 144 | 3061 | 3061 | 0 |
| client.fetchSnapshotFast | 144 | 1653 | 1653 | 0 |
| engine.notePendingPaths | 120 | 421 | 421 | 0 |
| client.requestDownloadManifest | 1 | 125 | 125 | 0 |

Requests by route (median run):

- upload.one-shot: 100000
- files.sync-flag: 100000
- r2.get: 100000
- folders.create: 1000
- folders.sync-flag: 1000
- download-manifest: 200
- snapshot.delta: 170
- me: 1
- workspace: 1
- snapshot.full: 1

### s2-restart-unchanged (run 2)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runInitialReconcile | 1 | 2752 | 2752 | 0 |
| engine.runReconcile | 1 | 2056 | 2056 | 0 |
| poller.fetchSnapshot | 2 | 623 | 623 | 0 |
| client.fetchSnapshotFast | 2 | 612 | 612 | 0 |
| engine.executeActions | 2 | 0 | 0 | 0 |
| engine.flushSyncFlags | 2 | 0 | 0 | 0 |

Requests by route (median run):

- snapshot.full: 20
- me: 1
- workspace: 1
- snapshot.delta: 1

### s3-one-edit-latency (run 3)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runReconcile | 1 | 26 | 26 | 0 |
| poller.fetchSnapshot | 1 | 19 | 19 | 0 |
| client.fetchSnapshotFast | 1 | 18 | 18 | 0 |
| engine.executeActions | 1 | 8 | 8 | 0 |
| engine.uploadLocalFile | 1 | 6 | 6 | 0 |
| client.uploadFile | 1 | 4 | 4 | 0 |
| engine.flushSyncFlags | 1 | 1 | 1 | 0 |
| client.setFileSyncFlag | 1 | 1 | 1 | 0 |
| engine.notePendingPaths | 1 | 0 | 0 | 0 |

Requests by route (median run):

- snapshot.delta: 1
- upload.one-shot: 1
- files.sync-flag: 1

### s5-bulk-change (run 4)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runReconcile | 1 | 3313 | 3313 | 0 |
| engine.executeActions | 1 | 2702 | 2702 | 0 |
| engine.uploadLocalFile | 5000 | 2573 | 7691 | 0 |
| client.uploadFile | 5000 | 2201 | 4200 | 0 |
| engine.flushSyncFlags | 1 | 254 | 254 | 0 |
| client.setFileSyncFlag | 5000 | 253 | 1867 | 0 |
| engine.notePendingPaths | 1 | 32 | 32 | 0 |
| poller.fetchSnapshot | 1 | 12 | 12 | 0 |
| client.fetchSnapshotFast | 1 | 11 | 11 | 0 |

Requests by route (median run):

- upload.one-shot: 5000
- files.sync-flag: 5000
- snapshot.delta: 1

### s4-rename-folder (run 3)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runReconcile | 11 | 72628 | 72628 | 0 |
| engine.executeActions | 4 | 66077 | 66077 | 0 |
| client.downloadFromPresignedUrl | 10000 | 59538 | 335392 | 0 |
| engine.uploadLocalFile | 10000 | 3521 | 10524 | 0 |
| client.uploadFile | 10000 | 2571 | 4689 | 0 |
| engine.flushSyncFlags | 4 | 492 | 492 | 0 |
| client.setFileSyncFlag | 10000 | 491 | 3592 | 0 |
| poller.fetchSnapshot | 13 | 404 | 404 | 0 |
| client.fetchSnapshotFast | 13 | 147 | 147 | 0 |
| engine.notePendingPaths | 9 | 109 | 109 | 0 |
| client.requestDownloadManifest | 1 | 12 | 12 | 0 |

Requests by route (median run):

- upload.one-shot: 10000
- files.delete: 10000
- files.sync-flag: 10000
- r2.get: 10000
- folders.create: 101
- folders.sync-flag: 101
- download-manifest: 20
- snapshot.delta: 14

### s1-first-sync-raw (run 5)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.executeActions | 5 | 110330 | 110330 | 0 |
| engine.runInitialReconcile | 1 | 70556 | 70556 | 0 |
| engine.uploadLocalFile | 100 | 70468 | 209693 | 0 |
| client.uploadFile | 100 | 70389 | 143035 | 0 |
| engine.runReconcile | 16 | 40210 | 40211 | 0 |
| client.downloadFromPresignedUrl | 98 | 39814 | 231691 | 0 |
| poller.fetchSnapshot | 18 | 90 | 90 | 0 |
| client.fetchSnapshotFast | 18 | 80 | 80 | 0 |
| engine.flushSyncFlags | 5 | 33 | 33 | 0 |
| client.setFileSyncFlag | 100 | 32 | 281 | 0 |
| client.requestDownloadManifest | 1 | 2 | 2 | 0 |
| engine.notePendingPaths | 14 | 1 | 1 | 0 |

Requests by route (median run):

- upload.init: 100
- upload.put: 100
- files.sync-flag: 100
- r2.get: 98
- snapshot.delta: 17
- folders.create: 4
- folders.sync-flag: 4
- me: 1
- workspace: 1
- snapshot.full: 1
- download-manifest: 1

### s6-metadata-only-touch-raw (run 2)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runReconcile | 1 | 1828 | 1828 | 0 |
| engine.executeActions | 1 | 1820 | 1820 | 0 |
| engine.uploadLocalFile | 1 | 1820 | 1820 | 0 |
| client.uploadFile | 1 | 691 | 691 | 0 |
| poller.fetchSnapshot | 1 | 1 | 1 | 0 |
| client.fetchSnapshotFast | 1 | 1 | 1 | 0 |
| engine.flushSyncFlags | 1 | 1 | 1 | 0 |
| client.setFileSyncFlag | 1 | 1 | 1 | 0 |
| engine.notePendingPaths | 1 | 0 | 0 | 0 |

Requests by route (median run):

- snapshot.delta: 1
- chunks.missing: 1
- upload.init: 1
- upload.put: 1
- files.sync-flag: 1

### s1-first-sync-pull (run 2)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runInitialReconcile | 1 | 62031 | 62031 | 0 |
| engine.executeActions | 2 | 61570 | 61570 | 0 |
| client.downloadFromPresignedUrl | 10000 | 61278 | 344086 | 0 |
| engine.runReconcile | 1 | 277 | 277 | 0 |
| poller.fetchSnapshot | 2 | 99 | 99 | 0 |
| client.fetchSnapshotFast | 2 | 74 | 74 | 0 |
| client.requestDownloadManifest | 1 | 18 | 18 | 0 |
| engine.flushSyncFlags | 2 | 0 | 0 | 0 |

Requests by route (median run):

- r2.get: 10000
- download-manifest: 20
- snapshot.delta: 3
- snapshot.full: 2
- me: 1
- workspace: 1

### s3-edit-a-to-b-latency (run 31)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runReconcile | 2 | 17 | 17 | 0 |
| poller.fetchSnapshot | 2 | 8 | 8 | 0 |
| client.fetchSnapshotFast | 2 | 7 | 7 | 0 |
| engine.executeActions | 2 | 3 | 3 | 0 |
| engine.uploadLocalFile | 1 | 2 | 2 | 0 |
| client.uploadFile | 1 | 2 | 2 | 0 |
| engine.flushSyncFlags | 2 | 1 | 1 | 0 |
| client.setFileSyncFlag | 1 | 1 | 1 | 0 |
| engine.notePendingPaths | 1 | 0 | 0 | 0 |

Requests by route (median run):

- snapshot.delta: 4
- upload.one-shot: 1
- files.sync-flag: 1
- download-manifest: 1
- r2.get: 1

### s7-reconnect-both-sides (run 2)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| engine.runInitialReconcile | 1 | 698 | 698 | 0 |
| engine.executeActions | 3 | 360 | 360 | 0 |
| engine.runReconcile | 2 | 295 | 295 | 0 |
| client.downloadFromPresignedUrl | 51 | 293 | 1595 | 0 |
| poller.fetchSnapshot | 3 | 72 | 72 | 0 |
| client.fetchSnapshotFast | 3 | 65 | 65 | 0 |
| engine.uploadLocalFile | 51 | 44 | 128 | 0 |
| client.uploadFile | 51 | 37 | 60 | 0 |
| engine.flushSyncFlags | 3 | 5 | 5 | 0 |
| client.setFileSyncFlag | 51 | 5 | 35 | 0 |
| client.requestDownloadManifest | 2 | 1 | 1 | 0 |
| client.getFileIntegrity | 1 | 0 | 0 | 0 |
| engine.notePendingPaths | 1 | 0 | 0 | 0 |

Requests by route (median run):

- r2.get: 51
- upload.one-shot: 51
- files.sync-flag: 51
- snapshot.full: 2
- download-manifest: 2
- snapshot.delta: 2
- me: 1
- workspace: 1
- files.get: 1

### s9-idle (run 3)
| stage | calls | busy ms | sum ms | errors |
|---|---|---|---|---|
| poller.fetchSnapshot | 6 | 22 | 22 | 0 |
| client.fetchSnapshotFast | 6 | 20 | 20 | 0 |

Requests by route (median run):

- snapshot.delta: 12

## Failed runs

- s4-rename-folder run 4: Error: A: not idle after 2062 s rename: {"status":"syncing","syncing":true,"phase":"transferring","statusText":"Downloading 10,000 files...","error":null,"queuedEvents":0,"activeTransfers":0,"pendingDeletion":false,"conflicts":0,"errors":["holder-renamed-4/dir-0069/f-006904.txt: Download timed out"],"opsPending":0,"running":true,"notices":[]}
stages={"engine.runInitialReconcile":{"count":0,"sumMs":0,"busyMs":0,"errors":0},"poller.fetchSnapshot":{"count":9,"sumMs":1476,"busyMs":1476,"errors":0},"client.fetchSnapshotFast":{"count":9,"sumMs":1024,"busyMs":1024,"errors":0},"engine.executeActions":{"count":1,"sumMs":997307,"busyMs":997307,"errors":0},"engine.flushSyncFlags":{"count":1,"sumMs":505,"busyMs":505,"errors":0},"engine.runReconcile":{"count":7,"sumMs":1000867,"busyMs":1000867,"errors":0},"engine.notePendingPaths":{"count":6,"sumMs":127,"busyMs":127,"errors":0},"engine.uploadLocalFile":{"count":10000,"sumMs":20509,"busyMs":6851,"errors":0},"client.uploadFile":{"count":10000,"sumMs":14494,"busyMs":5806,"errors":0},"client.setFileSyncFlag":{"count":10000,"sumMs":3752,"busyMs":504,"errors":0},"client.requestDownloadManifest":{"count":1,"sumMs":14,"busyMs":14,"errors":0},"client.downloadFromPresignedUrl":{"count":6701,"sumMs":1241904,"busyMs":0,"errors":1}}
server={"requests":{"snapshot.delta":13,"folders.create":101,"folders.sync-flag":101,"upload.one-shot":10000,"files.delete":10000,"files.sync-flag":10000,"download-manifest":20,"r2.get":6705},"bytesIn":10528662,"bytesOut":20023617,"r2":{"put":10000,"get":6705,"part":0,"complete":0,"delete":10000},"d1Writes":30101}
logs:
2026-12-27T17:18:46.205Z Starting initial sync...
2026-12-27T17:18:49.097Z Everything up to date
2026-12-27T17:18:49.099Z Initial sync complete
2026-12-27T17:50:09.525Z Still working: Downloading 4,469 files... - 952s elapsed, no new progress yet
2026-12-27T17:50:33.076Z Skipped unsafe sync path: dir-0038/f-003872.txt
2026-12-27T17:50:33.076Z Skipped unsafe sync path: dir-0038/f-003877.txt
2026-12
- baseline-put-large run 1: RangeError: The value of "size" is out of range. It must be >= 0 && <= 9007199254740991. Received -2147483648
    at Function.allocUnsafe (node:buffer:408:3)
    at writePattern (/Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:47:24)
    at /Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:426:160
    at record (/Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:225:19)
    at Object.run (/Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:425:3)
    at main (/Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:439:105)
- baseline-put-large run 2: RangeError: The value of "size" is out of range. It must be >= 0 && <= 9007199254740991. Received -2147483648
    at Function.allocUnsafe (node:buffer:408:3)
    at writePattern (/Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:47:24)
    at /Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:426:160
    at record (/Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:225:19)
    at Object.run (/Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:425:3)
    at main (/Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:439:105)
- baseline-put-large run 3: RangeError: The value of "size" is out of range. It must be >= 0 && <= 9007199254740991. Received -2147483648
    at Function.allocUnsafe (node:buffer:408:3)
    at writePattern (/Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:47:24)
    at /Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:426:160
    at record (/Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:225:19)
    at Object.run (/Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:425:3)
    at main (/Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:439:105)
- baseline-put-large run 4: RangeError: The value of "size" is out of range. It must be >= 0 && <= 9007199254740991. Received -2147483648
    at Function.allocUnsafe (node:buffer:408:3)
    at writePattern (/Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:47:24)
    at /Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:426:160
    at record (/Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:225:19)
    at Object.run (/Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:425:3)
    at main (/Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:439:105)
- baseline-put-large run 5: RangeError: The value of "size" is out of range. It must be >= 0 && <= 9007199254740991. Received -2147483648
    at Function.allocUnsafe (node:buffer:408:3)
    at writePattern (/Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:47:24)
    at /Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:426:160
    at record (/Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:225:19)
    at Object.run (/Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:425:3)
    at main (/Users/firatkaya/Desktop/Projects/dosya.dev/apps/desktop/scripts/sync-bench/bench.ts:439:105)