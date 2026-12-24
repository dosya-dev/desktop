// apps/desktop/src/renderer/lib/session-wipe.ts
//
// The end of a session empties the app's whole storage (auth:clear-session in
// main), the text editor's drafts included. After Sign out that is right: the
// editor has asked first. A session that ends by itself (revoked, expired, an
// automatic sign-out) asks nobody, so there the drafts of the person it
// belonged to are taken out before and put back after, to be offered again
// once they have signed in.
//
// The main window, About and the mini player share one storage, and each finds
// out about the end of a session for itself. They take turns: a wipe that ran
// into another one would take what that one is just putting back.

import { clearAllDrafts, draftStorage, holdDrafts } from "./text-drafts";

const LOCK_NAME = "dosya-session-wipe";
/** A window that hangs must not keep the others from signing out. */
const LOCK_WAIT_MS = 5_000;

let writeOpenText: (() => void) | null = null;

/**
 * The open text editor: `write` puts its unsaved text in the storage at once,
 * where a draft otherwise waits for a pause in the typing. Returns the removal.
 */
export function setOpenText(write: () => void): () => void {
  writeOpenText = write;
  return () => {
    if (writeOpenText === write) writeOpenText = null;
  };
}

async function inTurn(run: () => Promise<void>): Promise<void> {
  let started = false;
  try {
    await navigator.locks.request(LOCK_NAME, { signal: AbortSignal.timeout(LOCK_WAIT_MS) }, () => {
      started = true;
      return run();
    });
  } catch (err) {
    if (started) throw err;
    await run();
  }
}

/**
 * Runs `wipe`, which empties the storage. `keepFor` is the person whose session
 * ended without them being asked; null after a deliberate sign-out.
 */
export function wipeStorage(wipe: () => Promise<void>, keepFor: string | null): Promise<void> {
  return inTurn(async () => {
    const putBack = keepFor ? holdDrafts(draftStorage(), keepFor) : null;
    try {
      await wipe();
    } finally {
      // The editor stays usable until the reload, so the text may have gone on
      // meanwhile: the last of it is kept with the rest, or goes with the rest.
      if (putBack) {
        putBack();
        writeOpenText?.();
      } else {
        clearAllDrafts(draftStorage());
      }
    }
  });
}
