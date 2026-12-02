/**
 * The periodic session check's clock. It runs only while the window is
 * visible: hiding the window clears the interval, so a hidden tray window
 * sleeps instead of waking every few minutes for days. A tick that would
 * have come due while hidden is owed: the moment the window is visible
 * again `check(true)` runs (unthrottled, before anyone can act on stale
 * data); a shorter hidden spell gets an ordinary throttled `check(false)`.
 * Then the interval re-arms.
 */
export function startSessionCheckTimer(intervalMs: number, check: (owed: boolean) => void): () => void {
  const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
  let timer: ReturnType<typeof setInterval> | null = null;
  let nextDue = Date.now() + intervalMs;
  const arm = () => {
    if (timer !== null) return;
    nextDue = Date.now() + intervalMs;
    timer = setInterval(() => {
      nextDue = Date.now() + intervalMs;
      check(false);
    }, intervalMs);
  };
  const disarm = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };
  const onVisibility = () => {
    if (hidden()) {
      disarm();
      return;
    }
    if (timer !== null) return;
    check(Date.now() >= nextDue);
    arm();
  };
  if (!hidden()) arm();
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    disarm();
    document.removeEventListener("visibilitychange", onVisibility);
  };
}
