/**
 * The one MusicCache (music-cache.ts) the app runs, wired to Electron: the
 * session cookie for API requests (the same lookup `file:open` uses) and the
 * signed-in account for the folder name (music-account.ts: GET /api/me with
 * a timeout, falling back to the hashed answer stored in session.json).
 *
 * The whole root, session.json included, goes on logout, on Settings →
 * Troubleshooting → Clear cache and on a factory reset (`clearMusicCache`).
 */
import { app, session } from "electron";
import { join } from "node:path";
import { sessionCookieHeader } from "./session-cookie";
import { MusicCache } from "./music-cache";
import { createAccountResolver } from "./music-account";

let cache: MusicCache | null = null;
let forgetAccounts = (): void => {};

/** Create the cache for `apiBase`. Called once, from registerIpcHandlers. */
export function initMusicCache(apiBase: string): MusicCache {
  if (cache) return cache;
  const root = join(app.getPath("userData"), "music-cache");

  const cookie = async (): Promise<string | null> =>
    sessionCookieHeader(await session.defaultSession.cookies.get({ url: apiBase }), apiBase);

  const account = createAccountResolver({ root, apiBase, cookie });
  forgetAccounts = account.forget;

  cache = new MusicCache({
    root,
    accountId: account.accountId,
    request: async (path, signal) => {
      const c = await cookie();
      if (!c) throw Object.assign(new Error("not signed in"), { code: "NOT_SIGNED_IN" });
      return fetch(`${apiBase}${path}`, { headers: { Cookie: c }, signal });
    },
  });
  return cache;
}

/** The cache, once registerIpcHandlers has created it. */
export function musicCache(): MusicCache | null {
  return cache;
}

/** Logout and Clear cache: delete every kept song. Never throws. */
export async function clearMusicCache(): Promise<void> {
  forgetAccounts();
  try {
    await cache?.clear();
  } catch (err) {
    console.warn("[music-cache] clear failed:", err);
  }
}
