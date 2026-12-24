import { api } from "./api-client";

/** What goes on working without the account password: API keys and connected AI apps. */
export interface ActiveAccess {
  keys: number;
  apps: number;
  /** Whether "Also sign out apps and API keys" starts ticked. */
  revokeByDefault: boolean;
}

const QUIET_AFTER_SECONDS = 30 * 86_400;

/**
 * Read for the change password dialog, with the web dialog's rules
 * (apps/web/src/lib/api-keys.ts): an expired key does not count, and the box
 * starts ticked when a working key was never used or not for 30 days, because
 * that is the one its owner may have forgotten.
 *
 * An AI app next to working keys changes nothing. With AI apps alone the box
 * starts ticked: the server does not say when one was last used, and connecting
 * it again is one step.
 *
 * Rejects when either list cannot be read: "nothing to sign out" would be a guess.
 */
export async function readActiveAccess(now = Math.floor(Date.now() / 1000)): Promise<ActiveAccess> {
  const [{ keys }, { connections }] = await Promise.all([
    api.get<{ keys: { last_used_at: number | null; expires_at: number | null }[] }>("/api/me/api-keys"),
    api.get<{ connections: unknown[] }>("/api/me/ai-connections"),
  ]);
  const working = keys.filter((k) => k.expires_at === null || k.expires_at > now);
  return {
    keys: working.length,
    apps: connections.length,
    revokeByDefault: working.length > 0
      ? working.some((k) => k.last_used_at === null || now - k.last_used_at > QUIET_AFTER_SECONDS)
      : connections.length > 0,
  };
}
