import { api } from "./api-client";
import { currentLocale, onLocaleChange } from "./i18n";

/**
 * Saves the language the app shows to the account, so the server writes
 * notifications in it (PUT /api/me/language). The choice itself stays owned
 * by the main process (see i18n.tsx); this only tells the server.
 *
 * Sends when the signed-in user's saved language differs from the app's, and
 * again on every switch. Each user/language pair is sent at most once per
 * launch; a failed send is retried on the next switch or sign-in.
 */
let lastSent: string | null = null;

export interface LocaleSyncUser {
  id: string;
  preferred_language?: string | null;
}

function push(user: LocaleSyncUser): void {
  const locale = currentLocale();
  const key = `${user.id}:${locale}`;
  if (key === lastSent) return;
  lastSent = key;
  if (user.preferred_language === locale) return;
  api.put("/api/me/language", { locale }).catch(() => {
    if (lastSent === key) lastSent = null;
  });
}

/** Starts syncing for `user`; returns the stop function. */
export function startAccountLocaleSync(user: LocaleSyncUser): () => void {
  push(user);
  return onLocaleChange(() => push(user));
}

/** Test seam. */
export function __resetAccountLocaleSync(): void {
  lastSent = null;
}
