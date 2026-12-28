/**
 * What the main process asks the user about, and whether the answer still
 * applies, when the renderer requests sync:confirm-pending-deletion.
 *
 * Bounty 2026-12-12: the engine parks a mass local deletion ("needs
 * confirmation") so that a HUMAN decides whether the cloud copies go too. The
 * channel applied it on a bare IPC call, and the renderer also runs remote
 * script, so a script there could give the answer the hold exists to wait
 * for. The handler now asks in a native dialog (confirm-action.ts) first.
 *
 * Both halves are fed from the engine's own status - the renderer supplies a
 * pair id and nothing else - and are pure so node --test can pin them.
 */
import type { DeletionDirection, SyncStatus } from "./types";

/** The hold as the dialog describes it. */
export interface HeldDeletionQuestion {
  /** The pair's local folder, named in the dialog. */
  localPath: string;
  /** How many files would be deleted on the other side. */
  count: number;
  /** Which side they vanished from, so the dialog asks the right question. */
  direction: DeletionDirection;
  /** When the engine opened this hold; identifies it across the dialog. */
  heldAt: number;
}

/** The open hold on `pairId`, or null when there is nothing to confirm. */
export function heldDeletionQuestion(status: Pick<SyncStatus, "pairs">, pairId: string): HeldDeletionQuestion | null {
  if (pairId === "") return null;
  const pair = status.pairs.find((p) => p.pairId === pairId);
  const held = pair?.pendingDeletion;
  if (!pair || !held || !(held.count > 0)) return null;
  return { localPath: pair.localPath, count: held.count, direction: held.direction, heldAt: held.heldAt };
}

/**
 * True when the hold open now is the one the user was asked about. A native
 * dialog can sit open for minutes; meanwhile the hold may have been dismissed
 * and a different one opened, or the pair moved. A "yes" is only ever applied
 * to the same hold (same heldAt), on the same folder, in the same direction,
 * for no more files than the dialog said. Anything else is left for a fresh
 * question.
 */
export function stillTheHoldAsked(asked: HeldDeletionQuestion, now: HeldDeletionQuestion | null): boolean {
  return !!now && now.heldAt === asked.heldAt && now.localPath === asked.localPath && now.direction === asked.direction && now.count <= asked.count;
}
