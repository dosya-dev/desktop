import * as Sentry from "@sentry/electron/main";
import { app } from "electron";
import {
  TRACES_SAMPLE_RATE,
  isSentryEnabled,
  prepareEnvelope,
  prepareEvent,
  releaseName,
  resolveDsn,
  scrubEvent,
} from "./telemetry-config.ts";
import { getAnalytics } from "./analytics.ts";
import { detectDistribution } from "./distribution.ts";

/**
 * The SDK's own way to the network behind our last check. The usage-data
 * answer is read for each report, so the switch counts at once. Before it has
 * been read from the disk it counts as a no.
 */
const checkedTransport: typeof Sentry.makeElectronTransport = (options) => {
  const transport = Sentry.makeElectronTransport(options);
  return {
    ...transport,
    send: async (envelope) => {
      const checked = prepareEnvelope(envelope, getAnalytics()?.consent() === "granted");
      return checked ? transport.send(checked) : {};
    },
  };
};

/**
 * Main-process crash reporting (Sentry, org dosya-pty-ltd, project
 * dosya-desktop, EU region). The rules live in telemetry-config.ts.
 *
 * Must run before anything else touches Electron: the SDK starts the native
 * crashReporter (minidumps for GPU/renderer/main crashes, uploaded on next
 * launch), registers its own privileged `sentry-ipc` scheme, and wraps
 * `utilityProcess.fork` so the sync engine's SDK gets a message port. The old
 * hand-rolled `crashReporter.start({ uploadToServer: false })` is gone: those
 * minidumps only ever sat on the user's disk.
 *
 * The SDK is bundled into out/main (the package ships no node_modules), so its
 * automatic preload injection cannot find its script; src/preload/index.ts
 * imports it directly instead, and the renderer falls back to the
 * `sentry-ipc://` protocol if that ever fails (session.ts allows it in CSP).
 */
export function initSentryMain(): void {
  Sentry.init({
    dsn: resolveDsn(process.env, app.isPackaged) ?? "",
    enabled: isSentryEnabled(process.env, app.isPackaged),
    environment: app.isPackaged ? "production" : "development",
    release: releaseName(app.getVersion()),
    dataCollection: { userInfo: false, httpBodies: [] },
    includeServerName: false,
    tracesSampleRate: TRACES_SAMPLE_RATE,
    beforeSend: prepareEvent,
    // `beforeSend` is asked about errors only.
    beforeSendTransaction: scrubEvent,
    // The SDK's default, which keeps reports on the disk while there is no
    // network, with our check between that queue and the network.
    transport: Sentry.makeElectronOfflineTransport(checkedTransport),
  });
  // The same version ships as a direct download, a Microsoft Store package and
  // a snap. A crash that only reproduces inside one of those sandboxes is
  // invisible without knowing which install it came from.
  Sentry.setTag(
    "distribution",
    detectDistribution({ windowsStore: process.windowsStore, execPath: process.execPath, mas: process.mas, env: process.env }),
  );
}

/** Bounded flush for the crash-exit path; never throws. */
export function flushSentry(timeoutMs: number): Promise<boolean> {
  return Sentry.flush(timeoutMs).catch(() => false);
}
