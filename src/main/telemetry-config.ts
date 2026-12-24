/**
 * Crash-reporting configuration shared by the three desktop processes (main,
 * renderer, sync-engine utility process). Pure: no Electron, no SDK import,
 * so it runs under Node's test runner and every rule here is testable.
 *
 * Before this the desktop app had NO off-machine error signal. The main
 * process wrote minidumps to disk with `uploadToServer: false`, the renderer
 * boundary logged to a file nobody could reach, and a packaged crash was
 * invisible until a user wrote in.
 *
 * Only the main process talks to Sentry. The renderer and the utility process
 * hand their events to main over IPC, so the DSN and the on/off decision live
 * here and are read by main alone. The DSN is a public write-only key, so a
 * checked-in default is fine (the mobile app does the same); DOSYA_SENTRY_DSN
 * names another project in a dev run, and an EMPTY value turns reporting off.
 *
 * Off in unpackaged (dev) runs by default: a dev session's exceptions would
 * drown the dashboard and the terminal already shows them. DOSYA_SENTRY_DEV=1
 * exercises the pipeline from `npm run dev`.
 *
 * Performance traces are usage data and follow that switch in the settings
 * (analytics.ts). No report of any kind holds the query or the fragment of an
 * address, which is what somebody typed into the search box, a share token or
 * the key of a Vault link.
 */
import { scrubAddresses } from "./scrub-addresses.generated.ts";

export const DEFAULT_SENTRY_DSN =
  "https://c8555c486cf5bf58dace9640a66c2be2@o4512130123825152.ingest.de.sentry.io/4512130519072848";

/** Sample rate for performance traces, while usage data is on. Errors are always sent. */
export const TRACES_SAMPLE_RATE = 0.1;

/** Release name shared by the SDK and the source-map upload (see electron.vite.config.ts). */
export function releaseName(version: string): string {
  return `dosya-desktop@${version}`;
}

/** The variables read, from `process.env` or a test's stand-in. */
export type SentryEnv = Record<string, string | undefined>;

/**
 * The DSN to report to; `null` when reporting is switched off. An installed
 * copy can be switched off but not pointed at another address: a native crash
 * report holds a piece of the app's memory.
 */
export function resolveDsn(env: SentryEnv, packaged: boolean): string | null {
  const configured = env["DOSYA_SENTRY_DSN"]?.trim();
  if (configured === "") return null;
  return packaged ? DEFAULT_SENTRY_DSN : (configured ?? DEFAULT_SENTRY_DSN);
}

/** Whether events should leave the machine for this build. */
export function isSentryEnabled(env: SentryEnv, packaged: boolean): boolean {
  if (resolveDsn(env, packaged) === null) return false;
  if (packaged) return true;
  return env["DOSYA_SENTRY_DEV"] === "1";
}

/** The slice of a Sentry event the scrubber touches. */
interface Scrubbable {
  user?: { id?: string | number } & Record<string, unknown>;
  /** The Node SDK's os.hostname() ("Firats-MacBook-Pro") - a name, so it goes. */
  server_name?: string;
}

/**
 * Drops personal fields an integration may have attached. The opaque account
 * id set by the renderer survives; email, username, IP and the machine's
 * hostname do not. `sendDefaultPii` is off as well, so this is belt and braces.
 * Addresses keep their path and the screen after the "#", nothing else.
 */
export function scrubEvent<E extends Scrubbable>(event: E): E {
  if (event.user) {
    const { id } = event.user;
    event.user = id === undefined ? undefined : { id };
  }
  delete event.server_name;
  return scrubAddresses(event, { hashRoutes: true });
}

/** The slice of an event the expected-state filter reads. */
interface WithExceptions {
  exception?: { values?: { value?: string }[] };
}

/**
 * Errors that name an expected state rather than a fault. SESSION_EXPIRED is
 * what RemoteClient throws when the account's session cookie is gone or the
 * server answers 401; the app's answer is to stop syncing and ask the person
 * to sign in again. It reached Sentry once as an unhandled rejection
 * (165388967, 3.2.1) through a poller bug fixed in remote-poller.ts; this keeps
 * any other path that lets one escape from opening an issue for it.
 */
const EXPECTED_STATES = new Set(["SESSION_EXPIRED"]);

export function isExpectedState(event: WithExceptions): boolean {
  const values = event.exception?.values ?? [];
  return values.length > 0 && values.every((v) => typeof v.value === "string" && EXPECTED_STATES.has(v.value));
}

/** beforeSend for every desktop process: drop expected states, scrub the rest. */
export function prepareEvent<E extends Scrubbable & WithExceptions>(event: E): E | null {
  if (isExpectedState(event)) return null;
  return scrubEvent(event);
}

/**
 * What still leaves while usage data is off: errors with what is attached to
 * them, and the note of how a run of the app ended. A list of what may, so
 * that a kind of measurement an SDK update adds stays here too.
 */
const WITHOUT_USAGE_DATA = new Set(["event", "attachment", "session", "sessions", "feedback", "user_report"]);

/**
 * The last check before the network: the envelope with its addresses cleaned,
 * or null when it may not leave. The hooks above do not see everything: a slow
 * click is measured in a span that is sent on its own, and what could not be
 * sent waits on the disk, up to 30 days and from earlier versions as well.
 */
export function prepareEnvelope<E>(envelope: E, usageDataOn: boolean): E | null {
  const [, items] = envelope as unknown as [unknown, [{ type?: string }, unknown][]];
  if (!usageDataOn && items.some(([{ type = "" }]) => !WITHOUT_USAGE_DATA.has(type))) return null;
  return scrubAddresses(envelope, { hashRoutes: true });
}

/**
 * True for a request whose address says a file's name: the one-request upload
 * (renderer/lib/upload-in-parts.ts), whose body is the file, so its name
 * travels in the query. Such a request is not traced.
 */
export function addressNamesFile(url: string): boolean {
  return url.includes("/api/upload/file?");
}

/** `text` with the query cut off every such address in it. */
export function withoutFileName(text: string): string {
  return text.replace(/(\/api\/upload\/file)\?[^\s'"]*/g, "$1");
}

/** The slice of a breadcrumb the scrubber touches. */
interface WithAddress {
  data?: Record<string, unknown>;
}

/** beforeBreadcrumb for the window: the upload stays in the trail, without the file's name. */
export function scrubBreadcrumb<B extends WithAddress>(crumb: B): B {
  const url = crumb.data?.["url"];
  if (typeof url === "string" && addressNamesFile(url)) {
    crumb.data = { ...crumb.data, url: withoutFileName(url) };
  }
  return crumb;
}
