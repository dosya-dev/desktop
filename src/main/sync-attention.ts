/**
 * A system notification when a synced folder starts needing the user: an
 * error, deletions held for confirmation, or a lost folder permission. Until
 * now the only signal was the tray icon and, days later, an email.
 *
 * Decided here from plain data so it can be tested; the caller shows it.
 * Rules:
 * - only on the transition into a needs-attention state, never on every tick;
 * - never while a dosya window is focused; when it is not any more and the
 *   folder still needs the user, it is said then (they may have been on
 *   another page, where nothing about it shows);
 * - at most once per folder per state per REPEAT_MS, so a flapping folder
 *   does not spam the notification centre.
 */

export const ATTENTION_STATES: ReadonlySet<string> = new Set(["error", "needs-confirmation", "needs-permission"]);
export const REPEAT_MS = 30 * 60 * 1000;

export interface AttentionPair {
  pairId: string;
  status: string;
  workspaceName: string;
  remoteFolderName: string;
  localPath: string;
}

export interface AttentionNotice {
  pairId: string;
  status: string;
  pair: AttentionPair;
}

export class AttentionTracker {
  private last = new Map<string, string>();
  private notifiedAt = new Map<string, number>();

  /** The pairs to notify about for this status tick (usually none). */
  next(pairs: readonly AttentionPair[], focused: boolean, now: number): AttentionNotice[] {
    const out: AttentionNotice[] = [];
    const seen = new Set<string>();
    for (const p of pairs) {
      seen.add(p.pairId);
      const before = this.last.get(p.pairId);
      this.last.set(p.pairId, p.status);
      if (!ATTENTION_STATES.has(p.status) || before === p.status) continue;
      // The first tick after start is not a transition: the state was there
      // before the app opened, and the window will show it.
      if (before === undefined) continue;
      const key = `${p.pairId}:${p.status}`;
      const at = this.notifiedAt.get(key);
      if (at !== undefined && now - at < REPEAT_MS) continue;
      if (focused) {
        this.last.set(p.pairId, before); // still to be said
        continue;
      }
      this.notifiedAt.set(key, now);
      out.push({ pairId: p.pairId, status: p.status, pair: p });
    }
    for (const id of [...this.last.keys()]) if (!seen.has(id)) this.last.delete(id);
    return out;
  }
}
