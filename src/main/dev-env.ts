/**
 * What the environment may change, and in which copy of the app.
 *
 * A shell profile, a shortcut or another program can set variables for an
 * installed copy. None of them may move sign-in and sync to another server,
 * widen what the window can reach, or answer a question for the user.
 */
import tls from "node:tls";
import { PROD_WEB_APP_BASE } from "./oauth-start.ts";

type Env = Readonly<Record<string, string | undefined>>;

/** Node's lists of certificate authorities. An older Node has neither function. */
type CertificateLists = Partial<Pick<typeof tls, "getCACertificates" | "setDefaultCACertificates">>;

/** The environment of a development or test run; empty in an installed copy. */
export function devEnv(isPackaged: boolean, env: Env): Env {
  return isPackaged ? {} : env;
}

/**
 * The servers this copy signs in to and syncs with. dosya.dev is the marketing
 * site and has no /api routes, so the API has a host of its own (apps/api on
 * 4322 in development; 4321 is the site). The web app is for sign-ins that must
 * finish there; in development it is apps/web's Vite server, so a dev build
 * never receives a production session token.
 */
export function serverBases(isPackaged: boolean, env: Env): { apiBase: string; webAppBase: string } {
  const dev = devEnv(isPackaged, env);
  return {
    apiBase: dev.API_BASE || (isPackaged ? "https://api.dosya.dev" : "http://localhost:4322"),
    webAppBase: dev.WEB_APP_BASE || (isPackaged ? PROD_WEB_APP_BASE : "http://localhost:5173"),
  };
}

/**
 * Node's own NODE_TLS_REJECT_UNAUTHORIZED=0 accepts any certificate, and people
 * set it for a whole machine because of some other tool. Main and the sync
 * engine (which inherits this environment) send the session cookie over Node's
 * TLS, so an installed copy drops it before the first connection.
 *
 * Behind a company proxy that signs https again it was the only thing that
 * worked: the company's authority is installed on the computer, and Node knows
 * the public ones only. So a computer that switched the checks off gets them
 * anyway, and what is installed on it is trusted as well, as in the window.
 */
export function keepCertificateChecks(
  isPackaged: boolean,
  env: Record<string, string | undefined>,
  lists: CertificateLists = tls,
): void {
  if (!isPackaged) return;
  const switchedOff = env.NODE_TLS_REJECT_UNAUTHORIZED === "0";
  delete env.NODE_TLS_REJECT_UNAUTHORIZED;
  // Everyone else keeps Node's own list, and a start that reads no certificates.
  if (!switchedOff) return;
  // Node looks at this when a process starts: the sync engine, and this app when it reopens itself.
  env.NODE_USE_SYSTEM_CA = "1";
  trustInstalledCertificates(lists);
}

/** The same for this process, which is running already. The app starts whether or not it works. */
function trustInstalledCertificates({ getCACertificates, setDefaultCACertificates }: CertificateLists): void {
  try {
    if (!getCACertificates || !setDefaultCACertificates) throw new Error("this Node cannot extend its list");
    const installed = getCACertificates("system");
    setDefaultCACertificates([...getCACertificates("default"), ...installed]);
    console.log(`[tls] NODE_TLS_REJECT_UNAUTHORIZED=0 does not apply here, certificates are checked. Also trusted: those installed on this computer (${installed.length})`);
  } catch (err) {
    console.warn("[tls] could not add the certificates installed on this computer, only public ones are trusted:", err);
  }
}
