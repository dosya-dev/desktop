/**
 * One shared one-second clock for elapsed-time labels.
 *
 * Each label used to run its own setInterval and re-render the whole page it
 * sat in once a second. This keeps a single interval alive only while some
 * label is mounted and the window is visible, and re-renders only the
 * labels themselves.
 */
import { useSyncExternalStore } from "react";

const TICK_MS = 1000;
let now = Date.now();
let timer: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();

const isHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

function tick(): void {
  now = Date.now();
  for (const l of [...listeners]) l();
}

// Nobody reads an elapsed-time label in a hidden window, so the clock stops
// there and catches up (one tick, straight away) when the window shows again.
function start(): void {
  if (timer !== null || listeners.size === 0 || isHidden()) return;
  timer = setInterval(tick, TICK_MS);
}

function stop(): void {
  if (timer === null) return;
  clearInterval(timer);
  timer = null;
}

function onVisibility(): void {
  if (isHidden()) {
    stop();
    return;
  }
  if (listeners.size === 0) return;
  tick();
  start();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    now = Date.now();
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
    start();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stop();
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    }
  };
}

const read = () => now;

/** The current time, advancing once a second while the caller is mounted. */
export function useNow(): number {
  return useSyncExternalStore(subscribe, read, read);
}
