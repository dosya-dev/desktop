/**
 * The two messages a parked sync engine shows on every folder (engine-host.ts),
 * shared with the Sync page so it can offer "Try again" next to exactly these.
 * Leaf module: the renderer imports it.
 */

/** Catalog: sync.error.syncStoppedAfterRepeatedCrashesAndWillNotRestart. */
export const PARKED_MESSAGE =
  "Sync stopped after repeated crashes and is paused. Try again, or it will retry by itself later.";

/** Parked after running out of memory too often. Catalog: sync.error.syncRanOutOfMemoryOnThisComputerPausingUntilThe. */
export const OOM_PARKED_MESSAGE =
  "Sync ran out of memory on this computer and is paused. Try again, or it will retry by itself later.";

export function isEngineParkedMessage(message: string | null | undefined): boolean {
  return message === PARKED_MESSAGE || message === OOM_PARKED_MESSAGE;
}
