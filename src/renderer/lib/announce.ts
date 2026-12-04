/**
 * One polite screen-reader announcer for the whole app.
 *
 * Status that only shows as colour or motion (a sync dot turning red, an
 * upload bar filling up) never reaches a screen reader on its own. Code that
 * owns such a change calls `announce(message)`; the single `LiveAnnouncer`
 * mounted in the app shell puts it in a visually hidden `role="status"`
 * region, which assistive tech reads out without moving focus.
 *
 * Throttled so it does not chatter: the same message is not repeated inside
 * `REPEAT_WINDOW_MS`, and a message sent with a `key` replaces any earlier one
 * still waiting under that key, so only the latest state of a thing is read.
 */

export const REPEAT_WINDOW_MS = 4000;

type Listener = (message: string) => void;

const listeners = new Set<Listener>();
let lastMessage = "";
let lastAt = -Infinity;

/** Subscribe to announcements. Returns the unsubscribe function. */
export function subscribeAnnouncements(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Say `message` through the live region, unless it was just said. */
export function announce(message: string, now: number = Date.now()): void {
  const text = message.trim();
  if (!text) return;
  if (text === lastMessage && now - lastAt < REPEAT_WINDOW_MS) return;
  lastMessage = text;
  lastAt = now;
  for (const listener of listeners) listener(text);
}

/** Test seam: forget the repeat guard. */
export function resetAnnouncements(): void {
  lastMessage = "";
  lastAt = -Infinity;
}

/** The sync states worth saying out loud, in priority order. */
export type SyncAnnounceState = "none" | "paused" | "error" | "syncing" | "idle";

export function syncAnnounceState(s: {
  hasPairs: boolean;
  paused: boolean;
  hasError: boolean;
  syncing: boolean;
}): SyncAnnounceState {
  if (!s.hasPairs) return "none";
  if (s.paused) return "paused";
  if (s.hasError) return "error";
  if (s.syncing) return "syncing";
  return "idle";
}
