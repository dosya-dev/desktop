/**
 * Notifications with a click handler are kept referenced until clicked or
 * closed, because a collected Notification loses its handler. On macOS a
 * notification that is never clicked is never closed either, so an unbounded
 * set grows for as long as the app runs. Each set keeps only the newest
 * MAX_HELD_NOTES; an older one dropped here simply stops responding to a
 * click.
 *
 * Leaf module with no electron import, so `node --test` can drive it.
 */

export const MAX_HELD_NOTES = 10;

/** Add `note` to `held`, dropping the oldest entries past `max`. */
export function holdNote<T>(held: Set<T>, note: T, max = MAX_HELD_NOTES): void {
  held.add(note);
  while (held.size > max) {
    const oldest = held.values().next().value as T;
    held.delete(oldest);
  }
}
