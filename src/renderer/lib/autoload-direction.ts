/**
 * Which way a capped, two-ended list may auto-load, and when.
 *
 * With a page cap, loading the next page drops one from the head and loading
 * the previous page drops one from the tail. If both ends' sentinels can be in
 * range at once (a short window, a tall screen, the cap shrunk by memory
 * pressure) the two loads undo each other forever: a fetch loop with no user
 * input (2026-11-27). Tying each end to the user's scroll direction breaks
 * that: turning around takes a real scroll.
 *
 * The direction comes from USER INPUT only (wheel, keys, touch, a scrollbar
 * drag), never from scroll events on their own: the grid's scroll anchor
 * writes scrollTop itself when a load drops the head, and reading that write
 * as "the user scrolled up" brought the loop straight back (2026-11-28).
 *
 * And each auto-load spends the user's input: after one, the same end waits
 * for a fresh input before it loads again. A window shorter than the viewport
 * would otherwise keep its sentinel in range and walk the whole feed. The
 * first fill of a tall screen gets FREE_FILLS loads with no input at all; the
 * button stays for everything past that.
 */
export type ScrollDirection = "none" | "up" | "down";

export function mayAutoLoad(end: "next" | "previous", dir: ScrollDirection): boolean {
  return end === "previous" ? dir === "up" : dir !== "up";
}

/** The direction a scroll from `prevTop` to `top` means; tiny jitters keep the old one. */
export function directionOf(prevTop: number, top: number, current: ScrollDirection, jitterPx = 2): ScrollDirection {
  if (top < prevTop - jitterPx) return "up";
  if (top > prevTop + jitterPx) return "down";
  return current;
}

/** Auto-loads allowed before the user has given any input at all. */
export const FREE_FILLS = 2;

export interface AutoloadGate {
  /** The direction of the user's last scrolling input. */
  dir: ScrollDirection;
  /** The user has scrolled (by input) since the last auto-load. */
  inputSinceLoad: boolean;
  /** Auto-loads left for the first fill, before any input. */
  freeFills: number;
}

export function initialGate(): AutoloadGate {
  return { dir: "none", inputSinceLoad: false, freeFills: FREE_FILLS };
}

/** A scrolling input from the user. "none" (a direction-less input) keeps the last direction. */
export function noteUserInput(g: AutoloadGate, dir: ScrollDirection): AutoloadGate {
  return { dir: dir === "none" ? g.dir : dir, inputSinceLoad: true, freeFills: 0 };
}

/** May `end` auto-load right now? */
export function mayAutoLoadNow(end: "next" | "previous", g: AutoloadGate): boolean {
  return mayAutoLoad(end, g.dir) && (g.inputSinceLoad || g.freeFills > 0);
}

/** An auto-load started: it spends the input (or one free fill) that allowed it. */
export function noteAutoLoad(g: AutoloadGate): AutoloadGate {
  return g.inputSinceLoad ? { ...g, inputSinceLoad: false } : { ...g, freeFills: Math.max(0, g.freeFills - 1) };
}

/** The scrolling direction of a wheel event's deltaY. */
export function directionOfWheel(deltaY: number): ScrollDirection {
  return deltaY < 0 ? "up" : deltaY > 0 ? "down" : "none";
}

/** The scrolling direction of a key, or null for a key that does not scroll. */
export function directionOfKey(key: string, shiftKey = false): ScrollDirection | null {
  switch (key) {
    case "PageUp": case "ArrowUp": case "Home": return "up";
    case "PageDown": case "ArrowDown": case "End": return "down";
    case " ": case "Spacebar": return shiftKey ? "up" : "down";
    default: return null;
  }
}
