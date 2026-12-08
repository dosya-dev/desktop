/**
 * Wire (de)serialization for e2ee-core's `Grant` (the HPKE-sealed workspace
 * key, produced by `sealGrant`/consumed by `openGrant`) -- a stable,
 * server-opaque b64-JSON blob of the type's byte fields. This lives in
 * e2ee-client (not e2ee-core) because it's a wire-format choice, not a
 * crypto primitive: the server (`e2ee_workspace_grants.sealed_grant`) stores
 * and returns this string verbatim, never parsing or opening it (see
 * apps/api/src/pages/api/e2ee/workspace-grant.ts).
 */
import { type Grant } from "@dosya-dev/e2ee-core";
/**
 * b64-JSON of the Grant byte fields - a stable, server-opaque blob.
 *
 * Wire shapes (both read by every version since v2):
 *   legacy  { enc, ct, sig }
 *   v2      { v: 2, enc, ct, sig, sig2 }
 * `sig` stays the v1 metadata signature in BOTH, and the v2 fields are
 * additions, so a client released before v2 (whose reader takes `enc`/`ct`/
 * `sig` and ignores the rest) still opens a v2 grant exactly as before.
 */
export declare function serializeGrant(g: Grant): string;
/**
 * Reverse of `serializeGrant`. Throws (JSON/b64 errors, or a blob that claims
 * v2 without a v2 signature) on malformed input - callers see that as a
 * failed open, same posture as `openGrant`'s own failure modes.
 *
 * A blob WITHOUT `sig2` comes back as a legacy grant. That includes a v2 grant
 * a server stripped back to the legacy shape: dropping `v` and `sig2` cannot
 * be detected here, so it is `openGrant` (which refuses a legacy grant unless
 * the caller confirms the key) and e2ee-client's key confirmation that make
 * the downgrade harmless, not this parser.
 */
export declare function deserializeGrant(s: string): Grant;
