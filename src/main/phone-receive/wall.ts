import { WALL_CELLS } from "./types.ts";
import type { FileKind } from "./names.ts";

/** Pictures asked of the phone at most this often. Each costs it a small image and a round trip. */
const ASK_EVERY_MS = 200;
/** How many pictures may be on their way. Older ones are not coming: the phone had none. */
const EXPECTED = 64;
/** Shares no divisor with 144, so it visits every square once before any square twice, far apart each time. */
const STRIDE = 55;

/**
 * Decides which photos the page's wall shows, and where. The squares fill in
 * order from the first photo on; after that new photos take the place of old
 * ones all over the wall, so it moves for as long as photos arrive.
 */
export class Wall {
  private asked = 0;
  private askedAt = -Infinity;
  private shown = 0;
  private expected = new Set<number>();

  /** The number to ask this file's picture under, or null when none is wanted. */
  ask(kind: FileKind, now: number): number | null {
    // The motion half of a Live Photo would only repeat the picture before it.
    if (kind !== "original" || now - this.askedAt < ASK_EVERY_MS) return null;
    this.askedAt = now;
    this.expected.add(this.asked);
    this.expected.delete(this.asked - EXPECTED);
    return this.asked++;
  }

  /** The square for a picture that came, or null when nobody asked for it. Given now, so a photo without a picture leaves no hole. */
  place(slot: number): number | null {
    if (!this.expected.delete(slot)) return null;
    const n = this.shown++;
    return n < WALL_CELLS ? n : (n * STRIDE) % WALL_CELLS;
  }
}

/** Bytes a second over the last few seconds, which is what "time left" needs. */
export class Speed {
  private samples: { at: number; total: number }[] = [];
  private total = 0;

  add(bytes: number, now: number): number {
    this.total += bytes;
    const last = this.samples.at(-1);
    if (!last || now - last.at >= 250) this.samples.push({ at: now, total: this.total });
    while (this.samples.length > 2 && now - this.samples[0].at > 8000) this.samples.shift();
    const first = this.samples[0];
    return now - first.at < 1000 ? 0 : Math.max(0, ((this.total - first.total) * 1000) / (now - first.at));
  }
}
