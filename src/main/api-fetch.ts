import { net } from "electron";

/**
 * A request from the main process that takes the way the window's requests
 * take: through the system's proxy, with the certificates the system trusts.
 * Node's own fetch knows neither, so where only the proxy leads outside
 * everything worked except downloads. (Sync has its own way, sync/electron-env.ts.)
 *
 * Never give it a Cookie header. The session cookie comes from the app's cookie
 * store, which sends it to the API and leaves it out when a download is
 * redirected to the storage host. Nothing of an answer stays in the cache.
 */
export const apiFetch = (url: string, init?: RequestInit): Promise<Response> =>
  net.fetch(url, { credentials: "include", cache: "no-store", ...init });

/** The same way, and nobody can tell who is signed in. */
export const anonymousFetch = ((url: string, init?: RequestInit) =>
  net.fetch(url, { ...init, credentials: "omit", cache: "no-store" })) as typeof fetch;
