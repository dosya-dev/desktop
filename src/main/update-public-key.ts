/**
 * The Ed25519 public key that signs direct-download Windows and Linux updates
 * (Strix #2, see update-signature.ts), as base64 DER SubjectPublicKeyInfo -
 * the one-line output of:
 *
 *   openssl genpkey -algorithm ed25519 -out dosya-update-signing.pem
 *   openssl pkey -in dosya-update-signing.pem -pubout -outform DER | openssl base64 -A
 *
 * EMPTY = update signature verification is OFF (the behaviour before this
 * file existed). It is empty until the release pipeline has the matching
 * private key (secret DESKTOP_UPDATE_SIGNING_KEY, the PEM above): a build that
 * enforces signatures refuses every update that does not carry one, so the
 * key must be in CI before the first build that carries this value ships.
 * The release workflow fails a build where this is set but the secret is not.
 *
 * Public by design; this file is mirrored to the public desktop repo.
 */
export const UPDATE_PUBLIC_KEY_SPKI_B64 = "MCowBQYDK2VwAyEAAyZqM+C3kY0/q0F5QGV28hK8lsw284IwxZYImNyYEQs=";
