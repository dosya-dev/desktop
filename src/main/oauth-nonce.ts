/**
 * Single-use nonce for the browser OAuth login.
 *
 * auth:begin-oauth mints a nonce and sends it as OAuth `state`; a
 * dosya://auth/callback is only honored when its `state` echoes it back. That
 * stops an injected or replayed callback from switching the app to someone
 * else's session.
 *
 * Two rules on top of the match:
 * - A callback with a wrong or missing `state` is ignored and the pending
 *   login stays open. Clearing it there let any page that can fire a dosya://
 *   link cancel a sign-in the user had just started.
 * - A pending login lapses after ttlMs (10 minutes), so a nonce never stays
 *   valid for the life of the process.
 *
 * Electron-free so node --test can load it.
 */

export const OAUTH_NONCE_TTL_MS = 10 * 60 * 1000;

export interface OAuthNonceGate {
  /** Remember the nonce of a login we just started (replaces any older one). */
  begin(nonce: string): void;
  /** True once, for the callback that echoes the pending nonce in time. */
  consume(state: string | null | undefined): boolean;
}

export function createOAuthNonceGate(opts?: { ttlMs?: number; now?: () => number }): OAuthNonceGate {
  const ttlMs = opts?.ttlMs ?? OAUTH_NONCE_TTL_MS;
  const now = opts?.now ?? Date.now;
  let pending: { nonce: string; startedAt: number } | null = null;

  return {
    begin(nonce: string): void {
      pending = { nonce, startedAt: now() };
    },
    consume(state: string | null | undefined): boolean {
      if (!pending) return false;
      if (now() - pending.startedAt > ttlMs) {
        pending = null;
        return false;
      }
      if (typeof state !== "string" || state !== pending.nonce) return false;
      pending = null; // single use
      return true;
    },
  };
}
