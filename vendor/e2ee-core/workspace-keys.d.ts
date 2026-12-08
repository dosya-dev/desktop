/**
 * Workspace key (WK), data-encryption keys (DEKs), and member grants
 * (spec §5.4 key hierarchy, §7 grants).
 *
 * The workspace key is the root symmetric key for a workspace: every DEK
 * (one per file, per the P0.3 chunk/file model) is wrapped under it via
 * `wrapDek`/`unwrapDek`, and the folder index / file manifest / root
 * manifest (Task 4) are encrypted or bound to it too. Access to a workspace
 * is extended to a member by HPKE-sealing the WK to their X25519 public key
 * - see `sealGrant`/`openGrant` below - never by re-deriving or re-sending
 * the WK in the clear.
 *
 * Every wrap here reuses `wrapKey`/`unwrapKey` from `./keys.js` (never a raw
 * `aeadEncrypt` call), each under its own AD domain for separation.
 */
/** 32 random bytes: a fresh workspace key (WK), the root symmetric key for a workspace. */
export declare function generateWorkspaceKey(): Promise<Uint8Array>;
export type Dek = {
    dek: Uint8Array;
    dekId: string;
};
/**
 * Fresh 32-byte DEK plus a content-derived `dekId = hex(sha256(dek))`.
 *
 * Chosen over an independently-random id so the id is a pure function of
 * the key bytes: anyone holding the raw DEK can recompute/verify its id
 * without extra state, and two DEKs can never end up with the same id
 * unless they're the same key (collision-resistant via SHA-256), which
 * also makes accidental DEK reuse across files detectable.
 */
export declare function generateDek(): Promise<Dek>;
/** AEAD-wrap `dek` under the workspace key `wk` (via the generic `wrapKey` envelope). */
export declare function wrapDek(dek: Uint8Array, wk: Uint8Array, fmt: number, workspaceId: string, wkVersion: number): Promise<Uint8Array>;
/** Reverse of `wrapDek`. Throws `Error("keys: unwrap failed")` (from `unwrapKey`) on any failure. */
export declare function unwrapDek(wrapped: Uint8Array, wk: Uint8Array, fmt: number, workspaceId: string, wkVersion: number): Promise<Uint8Array>;
export type Grant = {
    sealed: {
        enc: Uint8Array;
        ciphertext: Uint8Array;
    };
    /**
     * v1 signature: Ed25519 over `adGrant(...)` ONLY - public metadata, not the
     * sealed bytes. On its own it does not authenticate `sealed` at all (HPKE
     * Base mode has no sender authentication), so a server holding a genuine v1
     * grant could keep this signature and swap `sealed` for an HPKE encryption
     * of a key of its own choosing (2026-12-08 bounty report). Still written on
     * every grant so clients released before v2 keep opening grants written by
     * newer ones; `openGrant` never trusts it alone unless the caller opts in
     * with `allowLegacyV1` AND confirms the opened key some other way.
     */
    granterSig: Uint8Array;
    /**
     * v2 signature: Ed25519 over `grantTranscriptV2(ad, sealed)`, which binds
     * the metadata AND the exact `enc` + `ciphertext`. Absent only on legacy
     * grants written before v2. When present it is the signature `openGrant`
     * checks, before any HPKE work.
     */
    granterSigV2?: Uint8Array;
};
/**
 * The bytes a v2 grant signature covers: `adGrant(...)`, the HPKE `enc` and
 * the HPKE ciphertext, length-prefixed under their own domain
 * (`dosya.grant.sig.v2`). A different domain from `dosya.grant.v1` (the v1
 * signature's message, which is `adGrant` itself), so neither signature can
 * be replayed as the other. Fixed arity of three byte fields - `encodeAD`'s
 * injectivity precondition holds.
 */
export declare function grantTranscriptV2(ad: Uint8Array, sealed: {
    enc: Uint8Array;
    ciphertext: Uint8Array;
}): Uint8Array;
type GrantFields = {
    fmt: number;
    workspaceId: string;
    wkVersion: number;
    granteeId: string;
    granteePubkey: Uint8Array;
    granterId: string;
};
/**
 * Grant workspace access to `granteeId`: HPKE-seal `wk` to their X25519
 * public key with `info = adGrant(...)`, THEN sign. Two signatures by the
 * granter's Ed25519 key:
 *  - v2 (`granterSigV2`) over `grantTranscriptV2(ad, sealed)` - binds who
 *    granted what to whom AND the exact sealed bytes, so nobody without the
 *    granter's key can substitute a different sealed key under it;
 *  - v1 (`granterSig`) over `ad` alone - kept only so clients released
 *    before v2 (which ignore the extra field) still open this grant.
 */
export declare function sealGrant(args: GrantFields & {
    wk: Uint8Array;
    granterSignKey: Uint8Array;
}): Promise<Grant>;
/**
 * Check a grant's granter signatures WITHOUT opening it. Returns which level
 * authenticated it: `"v2"` (metadata + sealed bytes) when the grant carries a
 * v2 signature - which must then verify, so a tampered `sealed` under an
 * intact v1 signature is rejected; the v1 signature written beside it must
 * verify too, so every signed byte of a stored grant stays authenticated -
 * or `"v1"` (metadata only) for a legacy grant with no v2 signature, or
 * `false`.
 *
 * Both levels authenticate the metadata (`adGrant`: workspace, key epoch,
 * grantee signing id AND the grantee x25519 key sealed to, granter), which is
 * what pinning a member's encryption key relies on. Only `"v2"` also
 * authenticates the sealed key.
 */
export declare function verifyGrantSignature(args: GrantFields & {
    grant: Grant;
    granterSignPubkey: Uint8Array;
}): Promise<"v2" | "v1" | false>;
/**
 * Reverse of `sealGrant`. Verifies the granter signature FIRST (see
 * `verifyGrantSignature`) - throwing `Error("grant: signature invalid")` if
 * it doesn't check out - and only then HPKE-opens `sealed` with the
 * recipient's X25519 private key, throwing `Error("grant: open failed")` on
 * any HPKE failure (wrong recipient key, tampered ciphertext, or any AD field
 * mismatch).
 *
 * A v2 grant's signature covers the sealed bytes, so a key that opens is the
 * key the granter sealed. A LEGACY grant (no v2 signature - including a v2
 * grant whose v2 signature a server stripped) is authenticated by metadata
 * only: the key inside could be anyone's. It is refused with
 * `Error("grant: legacy grant needs key confirmation")` unless the caller
 * passes `allowLegacyV1: true`, which is a promise to confirm the returned
 * key against something the granter's side signed (e2ee-client checks it
 * decrypts the member-signed root's root folder index) before using it.
 */
export declare function openGrant(args: GrantFields & {
    grant: Grant;
    granterSignPubkey: Uint8Array;
    recipientPrivkey: Uint8Array;
    allowLegacyV1?: boolean;
}): Promise<Uint8Array>;
export {};
