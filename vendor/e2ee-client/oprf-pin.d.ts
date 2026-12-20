/**
 * Client-side pinning of the server's VOPRF public key (spec §5.3).
 *
 * `hardenPassphrase` (session.ts) fetches the OPRF public key from
 * GET /api/e2ee/oprf-public-key and verifies the server's DLEQ proof against
 * it. That proof only shows the evaluation matches WHATEVER key the response
 * carried: someone who can rewrite API responses (a TLS man-in-the-middle, or
 * a compromised API tier that does not hold E2EE_OPRF_KEY) could hand the
 * client their own keypair, answer the evaluation with their own scalar, and
 * the identity bundle would end up wrapped under an OPRF output they can
 * compute - turning the rate-limited online guess into an unlimited offline
 * one. Pinning closes that: the client knows the real public key in advance
 * and refuses any other one BEFORE it blinds the passphrase.
 *
 * Rotation: the pin list holds every key the client accepts, so a planned
 * rotation ships the NEW key in this list (alongside the old one) in a client
 * release first, and only then switches the server. Spec §14 treats an OPRF key
 * rotation as catastrophic (every stored wrap is bound to the old key), so this
 * is expected to stay a one-entry list.
 */
/** The production API origin the built-in pins apply to. */
export declare const PRODUCTION_API_ORIGIN = "https://api.dosya.dev";
/**
 * VOPRF (ristretto255-SHA512) public keys api.dosya.dev is allowed to present,
 * base64 as GET /api/e2ee/oprf-public-key returns them. Pinned 2026-12-20 from
 * the live endpoint. Add a new key here BEFORE the server's E2EE_OPRF_KEY changes.
 */
export declare const PRODUCTION_OPRF_PUBLIC_KEYS: readonly string[];
/** The message every pin refusal carries (stable so callers and tests can match it). */
export declare const OPRF_PIN_MISMATCH = "e2ee: the server's OPRF public key is not a pinned key";
/**
 * The pins that apply by default to an API base URL: the production list for
 * https://api.dosya.dev, none for anything else (local dev, test harness,
 * staging - their keys differ and are not pinned unless the caller passes them).
 */
export declare function defaultOprfPublicKeyPins(baseUrl: string): readonly string[] | undefined;
/** Decodes and checks a pin list; throws on an empty list or a malformed entry. */
export declare function normalizeOprfPublicKeyPins(pins: readonly string[]): readonly string[];
/**
 * Throws `OPRF_PIN_MISMATCH` unless `publicKey` equals one of `pins`. No pins
 * (undefined) means pinning is off for this client and every key passes.
 */
export declare function assertPinnedOprfPublicKey(publicKey: Uint8Array, pins: readonly string[] | undefined): void;
