import { addIntegration, browserTracingIntegration, captureException, init, setUser } from "@sentry/electron/renderer";
import { TRACES_SAMPLE_RATE, addressNamesFile, scrubBreadcrumb } from "../../main/telemetry-config";

/**
 * Renderer-side crash reporting. No DSN here: the renderer SDK hands every
 * event to the main process over the IPC bridge the preload exposes
 * (src/preload/index.ts), and main decides whether it leaves the machine
 * (src/main/telemetry.ts). Unhandled exceptions and rejections are captured
 * by the SDK's defaults; ErrorBoundary reports what it catches via
 * `reportError`.
 *
 * Error capture starts here, synchronously, before anything can throw.
 * Performance tracing does not: browserTracingIntegration patches history,
 * fetch and XHR and starts performance observers, which is startup work for
 * a 10% trace sample. It is added once the first frame is on screen and the
 * renderer is idle, so the cost of a cold start is not inflated by measuring
 * it; navigation spans after that are traced as before.
 */
export function initSentryRenderer(): void {
  init({
    integrations: [],
    tracesSampleRate: TRACES_SAMPLE_RATE,
    dataCollection: { userInfo: false, httpBodies: [] },
    beforeBreadcrumb: scrubBreadcrumb,
  });
  const addTracing = (): void => {
    try {
      addIntegration(browserTracingIntegration({ shouldCreateSpanForRequest: (url) => !addressNamesFile(url) }));
    } catch {
      // tracing is optional; error reporting is already running
    }
  };
  const ric = (globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
  if (ric) ric(addTracing, { timeout: 10_000 });
  else setTimeout(addTracing, 3_000);
}

/** Attach (or clear, with null) the signed-in account's opaque id. Synced to main. */
export function setSentryUser(userId: string | null): void {
  setUser(userId ? { id: userId } : null);
}

/** Report an error the app caught itself (boundaries, swallowed catches).
 *  Returns the event id, which a bug report carries as "Error reference". */
export function reportError(error: unknown, extra?: Record<string, unknown>): string {
  return captureException(error, extra ? { extra } : undefined);
}
