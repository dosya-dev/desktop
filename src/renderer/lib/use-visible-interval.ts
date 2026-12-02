/**
 * Timers that sleep while nobody can see them, the way `use-now` does.
 *
 * `useVisibleInterval` runs `fn` every `ms` only while the window is visible;
 * when it shows again it runs `onShow` (by default `fn`, one catch-up tick)
 * and resumes. `useUserIdle` says whether the user has given no input for
 * `idleMs`, with one timer per idle period rather than one per input.
 */
import { useEffect, useRef, useState } from "react";

const isHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

/** `ms` null stops the interval. */
export function useVisibleInterval(fn: () => void, ms: number | null, onShow?: () => void): void {
  const latest = useRef({ fn, onShow });
  latest.current = { fn, onShow };
  useEffect(() => {
    if (ms == null) return;
    let id: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (id === null && !isHidden()) id = setInterval(() => latest.current.fn(), ms);
    };
    const stop = () => {
      if (id !== null) clearInterval(id);
      id = null;
    };
    const onVisibility = () => {
      if (isHidden()) {
        stop();
        return;
      }
      if (id !== null) return;
      (latest.current.onShow ?? latest.current.fn)();
      start();
    };
    start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [ms]);
}

const INPUT_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const;

/** True once the user has given no input for `idleMs`; false again on the next input. */
export function useUserIdle(idleMs: number): boolean {
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    let last = Date.now();
    let isIdle = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const arm = (ms: number) => {
      timer = setTimeout(() => {
        timer = null;
        const quiet = Date.now() - last;
        if (quiet >= idleMs) {
          isIdle = true;
          setIdle(true);
        } else {
          arm(idleMs - quiet);
        }
      }, ms);
    };
    const onInput = () => {
      last = Date.now();
      if (isIdle) {
        isIdle = false;
        setIdle(false);
      }
      if (timer === null) arm(idleMs);
    };
    arm(idleMs);
    for (const e of INPUT_EVENTS) window.addEventListener(e, onInput, { passive: true, capture: true });
    return () => {
      if (timer !== null) clearTimeout(timer);
      for (const e of INPUT_EVENTS) window.removeEventListener(e, onInput, { capture: true });
    };
  }, [idleMs]);
  return idle;
}
