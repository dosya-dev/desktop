# Sync-engine fuzz harness (audit Phase 8)

Random operations on two or more real sync engines that share one fake server,
with a saved seed, followed by convergence and safety checks. Not part of the
app, not part of the test suite; it changes no application code.

```sh
cd apps/desktop
node node_modules/vite-node/vite-node.mjs scripts/sync-fuzz/fuzz.ts \
  --seeds 1-10 --ops 40 --devices 2 --out fuzz-results --work /tmp/dosya-fuzz
# one seed:            --seed 7
# more pressure:       --ops 120 --poll 500
# clock skew (ms):     --skew A=-90000,server=30000
# FUZZ_VERBOSE=1       shows the workers' stderr
```

Each run writes `<out>/<stamp>-seed<N>/`: `ops.json` (the operation list, in
order, with timestamps), `result.json` (verdict, failures, race outcomes, the
model, counters), `engine-<device>.log` and `server.log`; plus
`<out>/last-run.json` across seeds. Exit code 1 when any seed fails.

## What is fake and what is real

| Part | In the harness |
|---|---|
| Server | `../sync-bench/fake-api.ts`: the routes of api.dosya.dev with their quirks (sync flag bumps `updated_at`, delta since-filter + tombstones, multipart, idempotent complete) |
| Network | loopback, with injected faults: whole server offline, one device offline (by session cookie), connection dropped mid-upload |
| Device clock | `Date.now` offset inside the worker (`FUZZ_CLOCK_OFFSET_MS`) and mtimes set with the same offset by the driver |
| Server clock | `FakeApi.clockOffsetMs` |
| Engine, index, watcher | **real**: `SyncEngine` + `RemoteClient` in a child process per device (`../sync-bench/worker.ts`) |
| File system | **real**: a scratch folder per device. A fake file system would need the engine, chokidar and better-sqlite3 to accept one; the scratch folder keeps the harness honest at the cost of timing not being replayable. |

## Operations

create, edit, edit keeping the size, touch (mtime only), delete, rename file,
move file, burst (5-40 files in a new folder), rename folder, move folder,
delete folder, server-side edit/delete/rename ("someone on the web"),
concurrent edit of one file on every device, network blip (0.3-3 s), one
device offline (2-8 s), crash (SIGKILL + restart), wait until idle.

An edit on a device that does not yet hold the newest copy is recorded as a
concurrent edit (both contents may survive); a delete, rename or move is only
counted when the device actually had the file; folder operations only when it
had the whole folder.

## Checks, after everything settled

1. **Convergence**: each device's folder equals the server, path by path, sha256 by sha256.
2. **Model**: every path the operations should have left exists with one of its
   allowed contents; the other allowed contents (concurrent edits) survive as
   conflict copies or in a trash.
3. **No resurrection**: a path the operations deleted or moved away is not back.
4. **No loss**: no content the model still holds is gone.
5. **Clean engine**: no sync errors, no pending ops, no waiting conflicts, no
   runaway requests while idle.

Operations between two successful waits are concurrent (one *epoch*). A file
kept alive by a same-epoch race is reported under `races`, not as a failure,
because keeping is the safe side. The races the oracle knows:

- deleted on one device while another edited it: kept;
- a folder moved on one device while another device edited, deleted or moved
  a file inside it (audit F23): the edit may stay at the old path or a copy
  may be carried along; since the second round the move itself is a server
  move, not a re-upload;
- a file moved on one device while another edited it: the edit stays at the
  old path;
- a path both devices created in one epoch counts as edited by both.

The server's trash and each device's `.dosya-trash` count as places where
content survives. A device that sits on the `deletions-held` notice has the
files it kept listed under `knownGaps`, not failures (none since S3b, see
below). The driver answers the engine's mass-deletion question in both
directions the way a user who deleted the folder would: "delete them from the
cloud too" when this computer deleted them, "delete them from this computer
too" when the deletion arrived from the server.

## Findings so far (2026-12-28, 40 ops per seed, 2 devices)

- **F22** (seed 1): an edit inside a folder another device created never
  uploaded ("Parent folder is not on the server yet", forever). Pinned in
  `src/main/sync/zz-audit-phase8.audit.ts`; fixed by `remoteFolderIdAt` in
  `src/main/sync/index.ts`.
- **S1** (seeds 2, 4): files deleted or moved came back on the other device
  (the echo of an `updated_at` bump read as a remote change). Fixed by the
  version-first rule in `planner.ts` (`remoteContentChanged`).
- **S3** (seeds 2, 4): a folder deletion the two-way reconcile walk found was
  held behind a notice and nobody was asked; the harness stalled. Fixed: the
  reconcile path now asks the same question the watcher path asks.
- **S3b** (seed 1, seeds with `deleteDir` on both devices): a mass deletion
  that arrives FROM the server (the other device confirmed it) was held on
  this device behind the `deletions-held` notice, and there was no question
  for that direction in the UI. Fixed in the second round: the hold carries a
  `direction`, the engine asks the same question worded for the server side
  ("delete from this computer too" / "keep my copies"), and the driver answers
  it the way a user who deleted the folder would (delete here too). The
  `knownGaps` entries for it are gone.
- **F23** (seeds 2, 5, 7, 8): a folder moved on one device while the other
  edited or moved a file inside it: the move was a delete and a new upload, so
  the older copy was re-sent or carried along, and the edit stayed at the old
  path. Nothing was lost (both contents survive), but the tree ended with a
  duplicate. Root cause: no move detection in the two-way planner (audit
  F2/F20). Fixed in the second round: the two-way planner pairs the hashed
  new file with the row whose path is gone (same hash and size, server copy
  unchanged) and the engine moves the server copy (`moveFile` / `renameFile`)
  instead of deleting and re-uploading it. Files under 4 KiB
  (`RENAME_MIN_SIZE`) are still delete + upload by design. The race itself
  (an edit landing on the other device during the move) stays a race: both
  contents survive and the oracle still lists it under `races`.
- **F24** (seed 4): a delete of a file the other device had deleted first was
  ledgered as a permanent refusal ("already in the trash") until the user
  pressed Retry. Fixed: the server lists `already_trashed_ids`, the engine
  drops those rows.
- **F25** (seed 7): an edit of a file the other device deleted or moved asked
  the server for a version of a file it no longer had ("File not found for
  versioning"), every cycle, and sat on the Sync page as an error. Fixed: the
  edit is kept and sent as a new file (`VersionTargetGoneError`).
- **F28** (seed 1, final round): a device created a file at the moment the
  other device's copy of the same name was being downloaded to it. The
  download-new guard found the path empty, then the client renamed the temp
  file over the new file: the user's bytes were nowhere. The only loss of the
  audit. Fixed: a download-new lands with `link()` (refuses atomically when a
  file appeared) and the user's file is kept with a conflict. Timing race:
  three reruns of the seed passed before the fix.
- **F29** (seed 9, final round): an upload committed torn while the file was
  being edited, the device went offline, and the user deleted the file as the
  re-send ran. No row was written for the copy the server held, so both
  devices downloaded it back. Fixed: the committed copy is recorded and the
  next scan trashes it.
- Oracle correction (skew seed 3, final round): after a concurrent edit, an
  edit on one device supersedes its own branch only; the other device's
  concurrent content stays allowed. The old model demanded that an offline
  device's second edit beat a write it could not have seen.
- Fake-server bugs the fuzz found in itself: two files of one name in a folder
  (the real server adopts the name holder), a version upload of a trashed file
  creating a new row (the real server answers 404), part 1 wiping the other
  parts of a resumed multipart (the object is now allocated at init).
