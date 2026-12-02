/**
 * Concurrency primitives whose limits can move while work is in flight.
 *
 * The resource budget (../resource-budget.ts) changes under memory pressure,
 * and a limit that only applies to the NEXT batch is no limit at all during a
 * three-hour first sync. Both primitives here read their limit live: the
 * semaphore when a permit is released or requested, the pool between items.
 *
 * Pure and dependency-free so `node --test` can load it directly (explicit
 * fields, no constructor parameter properties).
 */

/** A counting semaphore whose capacity can shrink or grow at any time. */
export class Semaphore {
  private queue: (() => void)[] = [];
  private active = 0;
  private max: number;

  constructor(max: number) {
    this.max = Math.max(1, Math.floor(max));
  }

  get limit(): number {
    return this.max;
  }

  get inUse(): number {
    return this.active;
  }

  get waiting(): number {
    return this.queue.length;
  }

  async acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active++;
      return;
    }
    return new Promise<void>((r) => this.queue.push(r));
  }

  /**
   * Give a permit back. A waiter is handed the permit only while the count is
   * under the CURRENT limit: after a shrink, releases drain the surplus first,
   * so the new ceiling holds as soon as enough transfers finish.
   */
  release(): void {
    this.active = Math.max(0, this.active - 1);
    this.drain();
  }

  updateMax(newMax: number): void {
    this.max = Math.max(1, Math.floor(newMax));
    this.drain();
  }

  private drain(): void {
    while (this.active < this.max && this.queue.length > 0) {
      this.active++;
      this.queue.shift()!();
    }
  }
}

/**
 * Run `fn` over `items` with at most `size()` calls in flight, re-reading
 * `size()` between items so a smaller budget shrinks the pool (a worker whose
 * slot no longer exists exits after its current item) and a larger one grows
 * it. `shouldStop()` ends the run early (pause, stop, a fatal error seen by
 * the caller). The first error thrown by `fn` stops new items from starting
 * and is rethrown once every running call has settled.
 */
export async function runPool<T>(
  items: readonly T[],
  size: () => number,
  fn: (item: T, index: number) => Promise<void>,
  shouldStop: () => boolean = () => false,
): Promise<void> {
  let next = 0;
  let running = 0;
  let failure: { err: unknown } | null = null;
  const live = new Set<Promise<void>>();
  const limit = (): number => Math.max(1, Math.floor(size()) || 1);

  const worker = async (): Promise<void> => {
    try {
      while (next < items.length && !failure && !shouldStop()) {
        // Shrink: this slot is over the current limit, so give it up.
        if (running > limit()) return;
        const i = next++;
        try {
          await fn(items[i], i);
        } catch (err) {
          failure ??= { err };
          return;
        }
        spawn(); // grow into a limit that was raised meanwhile
      }
    } finally {
      running--;
    }
  };

  const spawn = (): void => {
    while (running < limit() && next < items.length && !failure && !shouldStop()) {
      running++;
      const p = worker();
      live.add(p);
      void p.finally(() => live.delete(p));
    }
  };

  spawn();
  while (live.size > 0) await Promise.all([...live]);
  if (failure) throw (failure as { err: unknown }).err;
}
