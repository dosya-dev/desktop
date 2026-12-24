/**
 * Which account the music cache belongs to (music-cache-host.ts), with no
 * Electron import so node:test can run it.
 *
 * The id comes from GET /api/me, asked once per session cookie. So a kept
 * song still plays offline after a relaunch, the last answer is stored as
 * { sha256(cookie), accountId } in <root>/session.json - a hash, never the
 * cookie - and used when /api/me cannot answer for the same cookie. The call
 * gives up after `timeoutMs`: every keep, lookup and dosya-media request
 * waits on this, and a network that hangs must not hold them indefinitely
 * before the stored answer is tried.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validId } from "./music-cache.ts";

export const ACCOUNT_LOOKUP_TIMEOUT_MS = 5000;

export interface AccountResolverDeps {
  root: string;
  apiBase: string;
  /** The API session cookie as a `name=value` pair, or null when signed out. */
  cookie(): Promise<string | null>;
  /** Sends the session cookie along by itself (api-fetch.ts). */
  fetch(url: string, init: RequestInit): Promise<Response>;
  timeoutMs?: number;
}

export function createAccountResolver(deps: AccountResolverDeps): { accountId(): Promise<string | null>; forget(): void } {
  const sessionFile = join(deps.root, "session.json");
  const known = new Map<string, string>();
  /** Counted up by forget(): an answer that was asked for before it is not kept. */
  let round = 0;
  const timeoutMs = deps.timeoutMs ?? ACCOUNT_LOOKUP_TIMEOUT_MS;

  async function accountId(): Promise<string | null> {
    const c = await deps.cookie();
    if (!c) return null;
    const hash = createHash("sha256").update(c).digest("hex");
    const hit = known.get(hash);
    if (hit) return hit;
    const asked = round;
    try {
      const res = await deps.fetch(`${deps.apiBase}/api/me`, { signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) {
        const id = ((await res.json()) as { user?: { id?: unknown } })?.user?.id;
        if (validId(id)) {
          if (asked !== round) return null; // signed out, or cleared, while it was asked
          known.set(hash, id);
          await mkdir(deps.root, { recursive: true });
          await writeFile(sessionFile, JSON.stringify({ hash, accountId: id }), { mode: 0o600 }).catch(() => {});
          return id;
        }
      }
      if (res.status === 401) {
        // This session is over. Its stored answer must not speak for it once the computer is offline.
        await forgetStored(hash);
        return null;
      }
    } catch {
      // Offline, or no answer in time: fall through to the stored answer.
    }
    try {
      const saved = JSON.parse(await readFile(sessionFile, "utf8")) as { hash?: unknown; accountId?: unknown };
      if (asked === round && saved.hash === hash && validId(saved.accountId)) {
        known.set(hash, saved.accountId);
        return saved.accountId;
      }
    } catch {
      // Nothing stored.
    }
    return null;
  }

  async function forgetStored(hash: string): Promise<void> {
    try {
      const saved = JSON.parse(await readFile(sessionFile, "utf8")) as { hash?: unknown };
      if (saved.hash === hash) await rm(sessionFile, { force: true });
    } catch {
      // Nothing stored.
    }
  }

  return {
    accountId,
    forget: () => {
      round++;
      known.clear();
    },
  };
}
