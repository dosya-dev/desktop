/**
 * The two names the session cookie can arrive under. The API issues
 * `__Host-dosya_session` in production (host-only on api.dosya.dev, so no
 * *.dosya.dev subdomain can toss it) and the plain `dosya_session` in dev
 * (http, where the `__Host-` prefix - which mandates Secure - is not allowed).
 * Desktop recognises and stores whichever it is given, and always sends back
 * the same name the API expects.
 */
export const HOST_SESSION_COOKIE = "__Host-dosya_session"; // prod, untossable
export const LEGACY_SESSION_COOKIE = "dosya_session";      // dev / pre-migration

/** True when `name` is either session cookie name. */
export function isSessionCookieName(name: string): boolean {
  return name === HOST_SESSION_COOKIE || name === LEGACY_SESSION_COOKIE;
}

/**
 * True when `cookie` is a session cookie that belongs to the API host itself.
 *
 * The name alone is not enough (Strix #17, CWE-384). The cookie store is
 * shared by every origin the window loads, and the ONLYOFFICE document
 * server is framed by design: a script there could set `dosya_session` for
 * its own host (SameSite=None; Secure gets it past the third-party default),
 * and the "changed" listener that re-writes the session cookie against the
 * API copied that value onto api.dosya.dev - switching the desktop into the
 * attacker's account. Only a cookie whose domain IS the API host (host-only,
 * or a Domain attribute naming exactly that host) is the API's session.
 * A parent-domain cookie (".dosya.dev") is refused too: any sibling host can
 * set one.
 */
export function isApiSessionCookie(
  cookie: { name: string; domain?: string | null },
  apiBase: string,
): boolean {
  if (!isSessionCookieName(cookie.name)) return false;
  let apiHost: string;
  try {
    apiHost = new URL(apiBase).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!apiHost) return false;
  const domain = (cookie.domain ?? "").toLowerCase().replace(/^\./, "");
  return domain === apiHost;
}

/**
 * From the cookies the store holds, pick the one to send - preferring the
 * untossable `__Host-` cookie - as a ready `name=value` Cookie-header pair.
 * Null when the store holds neither.
 *
 * With `apiBase`, only cookies that belong to the API host count (see
 * isApiSessionCookie): `cookies.get({ url })` also returns parent-domain
 * cookies, which a sibling host can toss into the store.
 */
export function sessionCookieHeader(
  cookies: readonly { name: string; value: string; domain?: string | null }[],
  apiBase?: string,
): string | null {
  const pool = apiBase === undefined ? cookies : cookies.filter((c) => isApiSessionCookie(c, apiBase));
  const chosen =
    pool.find((c) => c.name === HOST_SESSION_COOKIE) ??
    pool.find((c) => c.name === LEGACY_SESSION_COOKIE);
  return chosen ? `${chosen.name}=${chosen.value}` : null;
}

/** What a response's `Set-Cookie` headers say should happen to the session cookie. */
export type SessionCookieUpdate =
  /** `maxAgeSeconds`: how long the API lets it live, null when it does not say. */
  | { action: "store"; name: string; value: string; maxAgeSeconds: number | null }
  | { action: "clear"; name: string };

/** The Max-Age of a Set-Cookie header in seconds, or null without a usable one. */
function maxAgeOf(raw: string): number | null {
  const attr = raw.split(";").slice(1).map((a) => a.trim()).find((a) => a.toLowerCase().startsWith("max-age="));
  const age = attr ? Number(attr.slice("max-age=".length)) : NaN;
  return Number.isFinite(age) ? age : null;
}

/** Case-insensitive lookup, because header casing is not guaranteed. */
function setCookieHeaders(headers: Record<string, string[]> | undefined): string[] {
  if (!headers) return [];
  for (const [name, values] of Object.entries(headers)) {
    if (name.toLowerCase() === "set-cookie") return values ?? [];
  }
  return [];
}

/**
 * The session-cookie updates carried by a response, or `[]` if there are none.
 * Recognises BOTH `__Host-dosya_session` and the legacy `dosya_session`, and
 * reports which name each update is for so the caller can store it under that
 * exact name (the API trusts the name it issued).
 *
 * Deliberately does NOT decide whether the response is allowed to set the
 * cookie - the caller gates that on the request origin. That check used to be
 * `details.url.startsWith(apiBase)`, which an attacker-registered
 * `api.dosya.dev.evil.example` satisfied, letting attacker-controlled content
 * write the victim's session cookie for the real API origin.
 */
export function parseSessionCookieHeaders(
  headers: Record<string, string[]> | undefined,
): SessionCookieUpdate[] {
  const updates: SessionCookieUpdate[] = [];
  for (const raw of setCookieHeaders(headers)) {
    // Try `__Host-dosya_session=` first: it contains the substring
    // `dosya_session=`, so matching the legacy name first would misread it.
    for (const name of [HOST_SESSION_COOKIE, LEGACY_SESSION_COOKIE]) {
      if (!raw.startsWith(`${name}=`)) continue;
      // Keep everything after the first "=" up to the first ";" - the value may
      // itself contain "=" (base64 padding).
      const value = raw.split(";")[0].slice(name.length + 1);
      const maxAgeSeconds = maxAgeOf(raw);
      // A cookie that is over the moment it arrives is one being taken away.
      const over = !value || (maxAgeSeconds !== null && maxAgeSeconds <= 0);
      updates.push(over ? { action: "clear", name } : { action: "store", name, value, maxAgeSeconds });
      break;
    }
  }
  return updates;
}

/**
 * The 2FA challenge cookie the API sets after a password that needs a second
 * factor (apps/api/src/lib/auth.ts CHALLENGE_COOKIE). Like the session cookie it
 * is SameSite=Lax and set on a cross-site response, so Chromium drops it unless
 * main stores it by hand; without it /api/auth/2fa/verify finds no challenge.
 */
export const CHALLENGE_COOKIE = "dosya_2fa_challenge";

export type ChallengeCookieUpdate =
  | { action: "store"; value: string; maxAgeSeconds: number | null }
  | { action: "clear" };

/** The challenge-cookie update a response carries, or null. Origin gating is the caller's, as above. */
export function parseChallengeCookieHeader(headers: Record<string, string[]> | undefined): ChallengeCookieUpdate | null {
  for (const raw of setCookieHeaders(headers)) {
    if (!raw.startsWith(`${CHALLENGE_COOKIE}=`)) continue;
    const value = raw.split(";")[0].slice(CHALLENGE_COOKIE.length + 1);
    const maxAgeSeconds = maxAgeOf(raw);
    if (!value || maxAgeSeconds === 0) return { action: "clear" };
    return { action: "store", value, maxAgeSeconds };
  }
  return null;
}
