/**
 * Renderer view of the resource budget (src/main/resource-budget.ts).
 *
 * Main owns the numbers: it knows the machine and samples memory pressure
 * across every app process. Until its first answer arrives the renderer
 * assumes the LOW tier, so a slow boot errs on the side of using less.
 *
 * Non-React code reads `currentBudget()`; components use `useResourceBudget()`
 * and re-render only when the budget actually changes (a few times a day at
 * most). `subscribeBudget` lets caches shrink themselves when pressure rises.
 *
 * The budget's `reduceEffects` flag is mirrored onto <html data-reduce-effects>
 * so CSS can drop blur and looping animation without any component knowing.
 */
import { useSyncExternalStore } from "react";
import { computeBudget, sanitizeBudget, budgetsEqual, type ResourceBudget } from "../../main/resource-budget";

const GiB = 1024 ** 3;

let budget: ResourceBudget = computeBudget({ totalMemBytes: 4 * GiB, cpuCount: 2 });
const listeners = new Set<(b: ResourceBudget) => void>();
let started = false;

function apply(next: ResourceBudget): void {
  if (budgetsEqual(next, budget)) return;
  budget = next;
  reflectOnDocument(next);
  for (const l of [...listeners]) {
    try {
      l(next);
    } catch {
      // one bad subscriber must not stop the rest from shrinking
    }
  }
}

function reflectOnDocument(b: ResourceBudget): void {
  if (typeof document === "undefined") return;
  const el = document.documentElement;
  if (b.reduceEffects) el.dataset.reduceEffects = "true";
  else delete el.dataset.reduceEffects;
  el.dataset.pressure = b.pressure;
}

/** Ask main for the budget and follow its changes. Safe to call more than once. */
export function startResourceBudget(): void {
  if (started) return;
  started = true;
  reflectOnDocument(budget);
  const api = (globalThis as { electronAPI?: Record<string, unknown> }).electronAPI;
  const get = api?.getResourceBudget as (() => Promise<unknown>) | undefined;
  const on = api?.onResourceBudgetChanged as ((cb: (b: unknown) => void) => () => void) | undefined;
  on?.((b) => apply(sanitizeBudget(b)));
  get?.()
    .then((b) => apply(sanitizeBudget(b)))
    .catch(() => {
      // main too old or the handler missing: keep the conservative default
    });
}

export function currentBudget(): ResourceBudget {
  return budget;
}

export function subscribeBudget(listener: (b: ResourceBudget) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useResourceBudget(): ResourceBudget {
  return useSyncExternalStore(subscribeBudget, currentBudget, currentBudget);
}

/** Test seam: replace the budget directly. */
export function __setBudgetForTests(b: ResourceBudget): void {
  apply(b);
}
