// src/api.ts
import { toB64 as toB642, fromB64 as fromB642 } from "@dosya-dev/e2ee-core";

// src/oprf-pin.ts
import { fromB64, toB64 } from "@dosya-dev/e2ee-core";
var PRODUCTION_API_ORIGIN = "https://api.dosya.dev";
var PRODUCTION_OPRF_PUBLIC_KEYS = Object.freeze([
  "5Jvv2s1GJk3zQ2vf4JU5uj3u8xQ3NZgMC5kWWtoNFz4="
]);
var OPRF_PIN_MISMATCH = "e2ee: the server's OPRF public key is not a pinned key";
function defaultOprfPublicKeyPins(baseUrl) {
  let origin;
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    return void 0;
  }
  return origin === PRODUCTION_API_ORIGIN ? PRODUCTION_OPRF_PUBLIC_KEYS : void 0;
}
function normalizeOprfPublicKeyPins(pins) {
  if (pins.length === 0) throw new Error("e2ee: an OPRF public-key pin list must not be empty");
  return Object.freeze(
    pins.map((p) => {
      let bytes;
      try {
        bytes = fromB64(p.trim());
      } catch {
        throw new Error("e2ee: an OPRF public-key pin is not valid base64");
      }
      if (bytes.length !== 32) throw new Error("e2ee: an OPRF public-key pin is not a 32-byte key");
      return toB64(bytes);
    })
  );
}
function assertPinnedOprfPublicKey(publicKey, pins) {
  if (pins === void 0) return;
  const got = toB64(publicKey);
  for (const pin of pins) {
    if (pin === got) return;
  }
  throw new Error(OPRF_PIN_MISMATCH);
}

// src/api.ts
function createFetchApiClient(opts) {
  const { baseUrl, authHeaders, fetchFn = fetch } = opts;
  const oprfPublicKeyPins = opts.oprfPublicKeyPins ? normalizeOprfPublicKeyPins(opts.oprfPublicKeyPins) : defaultOprfPublicKeyPins(baseUrl);
  async function headers() {
    const auth = authHeaders ? await authHeaders() : {};
    return { "Content-Type": "application/json", ...auth };
  }
  return {
    oprfPublicKeyPins,
    async oprfPublicKey() {
      const res = await fetchFn(`${baseUrl}/api/e2ee/oprf-public-key`, { headers: await headers() });
      if (!res.ok) throw new Error(`e2ee: oprf-public-key request failed (${res.status})`);
      const body = await res.json();
      return fromB642(body.publicKey);
    },
    async oprfEvaluate(blinded) {
      const res = await fetchFn(`${baseUrl}/api/e2ee/oprf-evaluate`, {
        method: "POST",
        headers: await headers(),
        body: JSON.stringify({ blinded: toB642(blinded) })
      });
      if (!res.ok) throw new Error(`e2ee: oprf-evaluate request failed (${res.status})`);
      const body = await res.json();
      return fromB642(body.evaluated);
    },
    async getUserKeys() {
      const res = await fetchFn(`${baseUrl}/api/e2ee/user-keys`, { headers: await headers() });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`e2ee: get-user-keys request failed (${res.status})`);
      return await res.json();
    },
    async putUserKeys(record) {
      const res = await fetchFn(`${baseUrl}/api/e2ee/user-keys`, {
        method: "PUT",
        headers: await headers(),
        body: JSON.stringify(record)
      });
      if (!res.ok) throw new Error(`e2ee: put-user-keys request failed (${res.status})`);
    },
    async lookupUserPubkey(email) {
      const res = await fetchFn(`${baseUrl}/api/e2ee/user-pubkey?email=${encodeURIComponent(email)}`, {
        headers: await headers()
      });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`e2ee: lookup-user-pubkey request failed (${res.status})`);
      const body = await res.json();
      return { userId: body.userId, x25519Pub: body.x25519Pub, ed25519Pub: body.ed25519Pub };
    },
    async putWorkspaceGrant(workspaceId, wkVersion, sealed, granterEd25519Pub) {
      const res = await fetchFn(`${baseUrl}/api/e2ee/workspace-grant`, {
        method: "PUT",
        headers: await headers(),
        body: JSON.stringify({ workspaceId, wkVersion, sealed, granterEd25519Pub })
      });
      if (!res.ok) throw new Error(`e2ee: put-workspace-grant request failed (${res.status})`);
    },
    async getWorkspaceGrant(workspaceId) {
      const res = await fetchFn(`${baseUrl}/api/e2ee/workspace-grant/${encodeURIComponent(workspaceId)}`, {
        headers: await headers()
      });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`e2ee: get-workspace-grant request failed (${res.status})`);
      const body = await res.json();
      return { wkVersion: body.wkVersion, sealed: body.sealed, granterEd25519Pub: body.granterEd25519Pub };
    },
    async getHead(workspaceId) {
      const res = await fetchFn(`${baseUrl}/api/e2ee/head/${encodeURIComponent(workspaceId)}`, {
        headers: await headers()
      });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`e2ee: get-head request failed (${res.status})`);
      return await res.json();
    },
    async grantMember(workspaceId, granteeUserId, wkVersion, sealed, granterEd25519Pub, membershipEntry) {
      const res = await fetchFn(`${baseUrl}/api/e2ee/grant-member`, {
        method: "POST",
        headers: await headers(),
        body: JSON.stringify({ workspaceId, granteeUserId, wkVersion, sealed, granterEd25519Pub, membershipEntry })
      });
      if (!res.ok) throw new Error(`e2ee: grant-member request failed (${res.status})`);
    },
    async revokeMember(workspaceId, granteeUserId, membershipEntry) {
      const res = await fetchFn(`${baseUrl}/api/e2ee/revoke-member`, {
        method: "POST",
        headers: await headers(),
        body: JSON.stringify({ workspaceId, granteeUserId, membershipEntry })
      });
      if (!res.ok) throw new Error(`e2ee: revoke-member request failed (${res.status})`);
    },
    async listMembers(workspaceId) {
      const res = await fetchFn(`${baseUrl}/api/e2ee/members/${encodeURIComponent(workspaceId)}`, {
        headers: await headers()
      });
      if (!res.ok) throw new Error(`e2ee: list-members request failed (${res.status})`);
      const body = await res.json();
      return body.members.map((m) => ({ ...m, grant: m.grant ?? null }));
    },
    async getMembershipLog(workspaceId) {
      const res = await fetchFn(`${baseUrl}/api/e2ee/membership-log/${encodeURIComponent(workspaceId)}`, {
        headers: await headers()
      });
      if (!res.ok) throw new Error(`e2ee: get-membership-log request failed (${res.status})`);
      const body = await res.json();
      return body.entries;
    },
    async listMyWorkspaces() {
      const res = await fetchFn(`${baseUrl}/api/e2ee/my-workspaces`, { headers: await headers() });
      if (!res.ok) throw new Error(`e2ee: list-my-workspaces request failed (${res.status})`);
      const body = await res.json();
      return body.workspaces;
    },
    async putWorkspaceScope(workspaceId, globalWorkspaceId) {
      const res = await fetchFn(`${baseUrl}/api/e2ee/workspace-scope`, {
        method: "PUT",
        headers: await headers(),
        body: JSON.stringify({ workspaceId, globalWorkspaceId })
      });
      if (!res.ok) throw new Error(`e2ee: put-workspace-scope request failed (${res.status})`);
    },
    async commit(body) {
      const res = await fetchFn(`${baseUrl}/api/e2ee/commit`, {
        method: "POST",
        headers: await headers(),
        body: JSON.stringify(body)
      });
      if (res.status === 409) {
        const conflictBody = await res.json();
        return { conflict: conflictBody };
      }
      if (!res.ok) throw new Error(`e2ee: commit request failed (${res.status})`);
      return await res.json();
    },
    async rotate(body) {
      const res = await fetchFn(`${baseUrl}/api/e2ee/rotate`, {
        method: "POST",
        headers: await headers(),
        body: JSON.stringify(body)
      });
      if (res.status === 409) {
        const conflictBody = await res.json();
        return { conflict: conflictBody };
      }
      if (!res.ok) throw new Error(`e2ee: rotate request failed (${res.status})`);
      return await res.json();
    },
    async chunkUploadUrl(workspaceId, chunkId, size) {
      const res = await fetchFn(`${baseUrl}/api/e2ee/chunk-upload-url`, {
        method: "POST",
        headers: await headers(),
        body: JSON.stringify({ workspaceId, chunkId, size })
      });
      if (!res.ok) throw new Error(`e2ee: chunk-upload-url request failed (${res.status})`);
      const body = await res.json();
      return body.url;
    },
    async chunkDownloadUrl(workspaceId, chunkId) {
      const qs = new URLSearchParams({ workspaceId, chunkId }).toString();
      const res = await fetchFn(`${baseUrl}/api/e2ee/chunk-download-url?${qs}`, { headers: await headers() });
      if (!res.ok) throw new Error(`e2ee: chunk-download-url request failed (${res.status})`);
      const body = await res.json();
      return body.url;
    }
  };
}

// src/session.ts
import {
  oprfBlind,
  deriveKEK,
  generateIdentityBundle,
  wrapIdentityBundle,
  unwrapIdentityBundle,
  generateRecoveryKey,
  wrapIdentityBundleForRecovery,
  unwrapIdentityBundleForRecovery,
  randomBytes,
  utf8,
  toHex,
  fromHex,
  toB64 as toB643,
  fromB64 as fromB643
} from "@dosya-dev/e2ee-core";
var FMT = 1;
var IDENTITY_AD_USER_ID = "self";
var ARGON_TIER = "interactive";
async function hardenPassphrase(api, passphrase) {
  const publicKey = await api.oprfPublicKey();
  assertPinnedOprfPublicKey(publicKey, api.oprfPublicKeyPins);
  const { blindedElement, finalize } = await oprfBlind(utf8(passphrase), publicKey);
  const evaluated = await api.oprfEvaluate(blindedElement);
  return finalize(evaluated);
}
function isArgonTier(v) {
  return v === "interactive" || v === "moderate" || v === "sensitive";
}
function parseArgonTier(argonParams) {
  try {
    const parsed = JSON.parse(argonParams);
    if (isArgonTier(parsed.tier)) return parsed.tier;
  } catch {
  }
  return ARGON_TIER;
}
async function setupIdentity(api, passphrase) {
  const salt = await randomBytes(16);
  const hardened = await hardenPassphrase(api, passphrase);
  const kek = await deriveKEK(hardened, salt, ARGON_TIER);
  const identity = await generateIdentityBundle();
  const recoveryKey = await generateRecoveryKey();
  const wrappedPriv = await wrapIdentityBundle(identity, kek, FMT, IDENTITY_AD_USER_ID);
  const recoveryWrapped = await wrapIdentityBundleForRecovery(
    identity,
    recoveryKey,
    salt,
    FMT,
    IDENTITY_AD_USER_ID
  );
  const record = {
    x25519Pub: toHex(identity.x25519.publicKey),
    ed25519Pub: toHex(identity.ed25519.publicKey),
    wrappedPriv: toB643(wrappedPriv),
    recoveryWrapped: toB643(recoveryWrapped),
    argonSalt: toB643(salt),
    argonParams: JSON.stringify({ tier: ARGON_TIER })
  };
  await api.putUserKeys(record);
  return { session: { kek, identity }, recoveryKey };
}
async function unlock(api, passphrase) {
  const record = await api.getUserKeys();
  if (!record) throw new Error("e2ee: unlock failed");
  const salt = fromB643(record.argonSalt);
  const tier = parseArgonTier(record.argonParams);
  const hardened = await hardenPassphrase(api, passphrase);
  const kek = await deriveKEK(hardened, salt, tier);
  try {
    const identity = await unwrapIdentityBundle(fromB643(record.wrappedPriv), kek, FMT, IDENTITY_AD_USER_ID);
    return { kek, identity };
  } catch {
    throw new Error("e2ee: unlock failed");
  }
}
function parseRecoveryKey(input) {
  const cleaned = input.replace(/[\s-]/g, "").toLowerCase();
  if (cleaned.length === 0 || cleaned.length % 2 !== 0 || /[^0-9a-f]/.test(cleaned)) {
    throw new Error("e2ee: unlock failed");
  }
  return fromHex(cleaned);
}
async function unlockWithRecoveryKey(api, recoveryKey) {
  const record = await api.getUserKeys();
  if (!record || !record.recoveryWrapped) throw new Error("e2ee: unlock failed");
  let keyBytes;
  try {
    keyBytes = parseRecoveryKey(recoveryKey);
  } catch {
    throw new Error("e2ee: unlock failed");
  }
  const salt = fromB643(record.argonSalt);
  try {
    const identity = await unwrapIdentityBundleForRecovery(
      fromB643(record.recoveryWrapped),
      keyBytes,
      salt,
      FMT,
      IDENTITY_AD_USER_ID
    );
    const kek = await deriveKEK(keyBytes, salt, ARGON_TIER);
    return { kek, identity };
  } catch {
    throw new Error("e2ee: unlock failed");
  }
}

// src/workspace.ts
import {
  generateWorkspaceKey,
  encryptFolderIndex,
  decryptFolderIndex,
  signRootManifest,
  verifyRootManifest,
  rootManifestHash,
  applyOps,
  squashOps,
  rebase,
  merkleRoot,
  checkFreshness,
  sha256,
  utf8 as utf82,
  fromUtf8,
  toHex as toHex2,
  fromHex as fromHex2,
  toB64 as toB646,
  fromB64 as fromB646,
  sealGrant,
  openGrant,
  verifyGrantSignature,
  genesisEntry,
  appendEntry,
  replayLog,
  wrapDek,
  unwrapDek,
  encryptFileManifest,
  decryptFileManifest
} from "@dosya-dev/e2ee-core";

// src/grant-codec.ts
import { toB64 as toB644, fromB64 as fromB644 } from "@dosya-dev/e2ee-core";
function serializeGrant(g) {
  if (g.granterSigV2 === void 0) {
    return JSON.stringify({ enc: toB644(g.sealed.enc), ct: toB644(g.sealed.ciphertext), sig: toB644(g.granterSig) });
  }
  return JSON.stringify({
    v: 2,
    enc: toB644(g.sealed.enc),
    ct: toB644(g.sealed.ciphertext),
    sig: toB644(g.granterSig),
    sig2: toB644(g.granterSigV2)
  });
}
function deserializeGrant(s) {
  const o = JSON.parse(s);
  const grant = { sealed: { enc: fromB644(o.enc), ciphertext: fromB644(o.ct) }, granterSig: fromB644(o.sig) };
  if (o.v !== void 0 && o.v !== 2) throw new Error("grant: unknown grant format");
  if (o.v === 2 || o.sig2 !== void 0) {
    if (typeof o.sig2 !== "string") throw new Error("grant: v2 grant without a v2 signature");
    grant.granterSigV2 = fromB644(o.sig2);
  }
  return grant;
}

// src/membership-codec.ts
import { toB64 as toB645, fromB64 as fromB645 } from "@dosya-dev/e2ee-core";
function serializeSignedEntry(e) {
  const wire = {
    fmt: e.entry.fmt,
    workspaceId: e.entry.workspaceId,
    seq: e.entry.seq,
    prevHash: toB645(e.entry.prevHash),
    op: e.entry.op,
    subjectId: e.entry.subjectId,
    subjectPubkey: toB645(e.entry.subjectPubkey),
    actorId: e.entry.actorId,
    actorSig: toB645(e.actorSig)
  };
  return JSON.stringify(wire);
}
function deserializeSignedEntry(s) {
  const wire = JSON.parse(s);
  const entry = {
    fmt: wire.fmt,
    workspaceId: wire.workspaceId,
    seq: wire.seq,
    prevHash: fromB645(wire.prevHash),
    op: wire.op,
    subjectId: wire.subjectId,
    subjectPubkey: fromB645(wire.subjectPubkey),
    actorId: wire.actorId
  };
  return { entry, actorSig: fromB645(wire.actorSig) };
}

// src/workspace.ts
var FMT2 = 1;
var WK_VERSION = 1;
var MIN_CLIENT_VERSION = 1;
var ROOT_FOLDER_ID = "root";
var GENESIS_PREV_ROOT_HASH = new Uint8Array(32);
var MAX_REBASE_ATTEMPTS = 25;
var ROLLBACK = "e2ee: workspace rollback detected";
var FORK = "e2ee: workspace fork detected";
var KEY_ROLLBACK = "e2ee: workspace key rollback detected";
var OutdatedAnswer = class extends Error {
};
var ASK_AGAIN_AFTER_MS = [100, 400, 900];
async function settled(ask) {
  for (const waitMs of ASK_AGAIN_AFTER_MS) {
    try {
      return await ask();
    } catch (err) {
      if (!(err instanceof OutdatedAnswer)) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  try {
    return await ask();
  } catch (err) {
    throw err instanceof OutdatedAnswer ? new Error(err.message) : err;
  }
}
var knownRoots = /* @__PURE__ */ new WeakMap();
var MAX_KNOWN_ROOTS = 256;
function knownRoot(ws, version) {
  return ws.lastSeen?.version === version ? toHex2(ws.lastSeen.hash) : knownRoots.get(ws)?.get(version);
}
function rememberRoot(ws, version, hash) {
  const known = knownRoot(ws, version);
  if (known !== void 0 && known !== toHex2(hash)) throw new Error(FORK);
  let roots = knownRoots.get(ws);
  if (!roots) knownRoots.set(ws, roots = /* @__PURE__ */ new Map());
  roots.set(version, toHex2(hash));
  if (roots.size > MAX_KNOWN_ROOTS) roots.delete(Math.min(...roots.keys()));
}
function wasOvertaken(ws, before, version, hash) {
  if (!ws.lastSeen || version >= ws.lastSeen.version) return false;
  if (before && version < before.version) return false;
  return knownRoot(ws, version) === toHex2(hash);
}
function checkAgainstMark(ws, incoming) {
  const known = knownRoot(ws, incoming.version);
  if (known !== void 0 && known !== toHex2(incoming.hash)) throw new Error(FORK);
  if (ws.lastSeen && incoming.version > ws.lastSeen.version + 1) return;
  const freshness = checkFreshness(ws.lastSeen ?? null, incoming);
  if (freshness === "rollback") throw new OutdatedAnswer(ROLLBACK);
  if (freshness === "fork") throw new Error(FORK);
}
function recordSeen(ws, version, hash) {
  rememberRoot(ws, version, hash);
  if (ws.lastSeen && version < ws.lastSeen.version) return;
  ws.lastSeen = { version, hash };
  try {
    ws.onAdvance?.({ version, hash, wkVersion: ws.wkVersion });
  } catch {
  }
}
function checkFloor(floor, version, hash) {
  if (!floor) return;
  if (version < floor.version) throw new OutdatedAnswer(ROLLBACK);
  if (version === floor.version && toHex2(hash) !== toHex2(floor.hash)) throw new Error(FORK);
}
function checkWkFloor(floor, wkVersion) {
  if (floor && wkVersion < floor.wkVersion) throw new OutdatedAnswer(KEY_ROLLBACK);
}
var sameKey = (a, b) => a === b || toHex2(a) === toHex2(b);
function adoptKey(ws, key) {
  if (key.wkVersion < ws.wkVersion || key.wkVersion === ws.wkVersion && sameKey(key.wk, ws.wk)) return;
  ws.wk = key.wk;
  ws.wkVersion = key.wkVersion;
  if (ws.lastSeen) recordSeen(ws, ws.lastSeen.version, ws.lastSeen.hash);
}
var turns = /* @__PURE__ */ new WeakMap();
var WRITE_TURN_MS = 6e4;
var ROTATION_TURN_MS = 5 * 6e4;
async function inTurn(ws, limitMs, write) {
  const previous = turns.get(ws);
  let over;
  turns.set(ws, new Promise((resolve) => over = resolve));
  await previous;
  const limit = setTimeout(over, limitMs);
  try {
    return await write();
  } finally {
    clearTimeout(limit);
    over();
  }
}
async function personalMembershipHeadHash(session) {
  return sha256(utf82(`personal:${toHex2(session.identity.ed25519.publicKey)}`));
}
var MAX_SPACE_NAME_LENGTH = 100;
var INVISIBLE_NAME_CHARS = /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB]/g;
function normaliseSpaceName(raw) {
  const cleaned = raw.normalize("NFC").replace(INVISIBLE_NAME_CHARS, "").replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) return null;
  return Array.from(cleaned).slice(0, MAX_SPACE_NAME_LENGTH).join("");
}
function serializeFolderIndex(state, name) {
  const entries = Array.from(state.values()).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  if (name === null) return utf82(JSON.stringify(entries));
  return utf82(JSON.stringify({ v: 2, name, entries }));
}
function stateFromEntries(entries) {
  const state = /* @__PURE__ */ new Map();
  for (const entry of entries) state.set(entry.id, entry);
  return state;
}
function deserializeFolderIndex(bytes) {
  const parsed = JSON.parse(fromUtf8(bytes));
  if (Array.isArray(parsed)) return { state: stateFromEntries(parsed), name: null };
  if (isV2Index(parsed)) {
    return { state: stateFromEntries(parsed.entries), name: normaliseSpaceName(parsed.name) };
  }
  throw new Error("e2ee: folder index: unrecognised plaintext shape");
}
function isV2Index(v) {
  if (typeof v !== "object" || v === null) return false;
  const o = v;
  return o.v === 2 && typeof o.name === "string" && Array.isArray(o.entries);
}
function encodeSignedRoot(fields, sig) {
  const wire = {
    fmt: fields.fmt,
    workspaceId: fields.workspaceId,
    manifestVersion: fields.manifestVersion,
    prevRootHash: toHex2(fields.prevRootHash),
    folderMerkleRoot: toHex2(fields.folderMerkleRoot),
    membershipHeadHash: toHex2(fields.membershipHeadHash),
    minClientVersion: fields.minClientVersion,
    sig: toHex2(sig)
  };
  return JSON.stringify(wire);
}
function decodeSignedRoot(signedRoot) {
  const wire = JSON.parse(signedRoot);
  return {
    fields: {
      fmt: wire.fmt,
      workspaceId: wire.workspaceId,
      manifestVersion: wire.manifestVersion,
      prevRootHash: fromHex2(wire.prevRootHash),
      folderMerkleRoot: fromHex2(wire.folderMerkleRoot),
      membershipHeadHash: fromHex2(wire.membershipHeadHash),
      minClientVersion: wire.minClientVersion
    },
    sig: fromHex2(wire.sig)
  };
}
async function folderMerkleRootOf(folderIndexes) {
  const sorted = [...folderIndexes].sort((a, b) => a.folderId < b.folderId ? -1 : a.folderId > b.folderId ? 1 : 0);
  const leaves = await Promise.all(sorted.map((f) => sha256(f.ciphertext)));
  return merkleRoot(leaves);
}
function granterIn(granterEd25519Pub, granteeEd25519Pub, trusted, message) {
  const granter = granterEd25519Pub ? fromHex2(granterEd25519Pub) : granteeEd25519Pub;
  const granterHex = toHex2(granter);
  for (const pubHex of trusted.values()) {
    if (pubHex === granterHex) return granter;
  }
  throw new Error(message);
}
var OWN_GRANT_FORGED = "e2ee: workspace grant was not sealed by a member";
var PIN_GRANT_UNTRUSTED = "e2ee: member grant was not sealed by a remaining member";
async function verifyMemberKeyPin(ws, member, trustedGranters) {
  if (!member.grant) {
    throw new Error(`e2ee: no signed grant for member "${member.userId}" to pin their encryption key against`);
  }
  const granteePubkey = fromHex2(member.ed25519Pub);
  const granter = granterIn(member.grant.granterEd25519Pub, granteePubkey, trustedGranters, PIN_GRANT_UNTRUSTED);
  const ok = await verifyGrantSignature({
    grant: deserializeGrant(member.grant.sealed),
    fmt: FMT2,
    workspaceId: ws.workspaceId,
    wkVersion: member.grant.wkVersion,
    granteeId: member.ed25519Pub,
    granteePubkey: fromHex2(member.x25519Pub),
    granterId: toHex2(granter),
    granterSignPubkey: granter
  });
  if (!ok) {
    throw new Error(`e2ee: member encryption key does not match their signed grant (member "${member.userId}")`);
  }
}
async function checkRootBindsLog(bound, entries, logHeadHash, signerPub) {
  const boundHex = toHex2(bound);
  if (boundHex === toHex2(logHeadHash)) return;
  for (let i = 1; i < entries.length; i++) {
    if (toHex2(entries[i].entry.prevHash) === boundHex) return;
  }
  const legacy = await sha256(utf82(`personal:${toHex2(signerPub)}`));
  if (boundHex === toHex2(legacy)) return;
  throw new OutdatedAnswer("e2ee: root does not match the membership log");
}
async function getVerifiedHead(api, session, ws) {
  return settled(async () => {
    const answer = await askForHead(api, session, ws);
    if (answer && "overtaken" in answer) throw new OutdatedAnswer(ROLLBACK);
    return answer && answer.verified;
  });
}
async function getReadableHead(api, session, ws) {
  return settled(async () => {
    const answer = await askForHead(api, session, ws);
    if (!answer) return null;
    return "overtaken" in answer ? answer.overtaken : answer.verified.head;
  });
}
async function askForHead(api, session, ws) {
  const before = ws.lastSeen;
  if (before) rememberRoot(ws, before.version, before.hash);
  const head = await api.getHead(ws.workspaceId);
  if (!head) {
    if (ws.lastSeen ?? ws.floor) throw new OutdatedAnswer(ROLLBACK);
    return null;
  }
  const { fields, sig } = decodeSignedRoot(head.signedRoot);
  if (fields.workspaceId !== ws.workspaceId) throw new Error("e2ee: root belongs to a different workspace");
  if (fields.manifestVersion !== head.version) throw new Error("e2ee: head version does not match the signed root");
  const servedMerkleRoot = await folderMerkleRootOf(
    head.folderIndexes.map((f) => ({ folderId: f.folderId, ciphertext: fromB646(f.ciphertext) }))
  );
  const foldersMatch = toHex2(servedMerkleRoot) === toHex2(fields.folderMerkleRoot);
  const hash = await rootManifestHash(fields);
  if (foldersMatch && wasOvertaken(ws, before, head.version, hash)) return { overtaken: head };
  const { entries, members, headHash: logHeadHash } = await fetchVerifiedLog(api, session, ws);
  const everMembers = /* @__PURE__ */ new Map();
  for (const { entry } of entries) {
    if (entry.op === "genesis" || entry.op === "add") everMembers.set(entry.subjectId, toHex2(entry.subjectPubkey));
  }
  const signer = await signerAmong(members, fields, sig);
  if (!signer) {
    const refusal = "e2ee: root not signed by any current member";
    if (await signerAmong(everMembers, fields, sig)) throw new OutdatedAnswer(refusal);
    throw new Error(refusal);
  }
  await checkRootBindsLog(fields.membershipHeadHash, entries, logHeadHash, signer);
  if (!foldersMatch) throw new OutdatedAnswer("e2ee: folder indexes do not match the signed root");
  if (wasOvertaken(ws, before, head.version, hash)) return { overtaken: head };
  checkFloor(ws.floor, head.version, hash);
  checkAgainstMark(ws, { version: head.version, hash, prevHash: fields.prevRootHash });
  checkLogContinuity(ws.lastLog, entries, logHeadHash);
  recordSeen(ws, head.version, hash);
  recordLogSeen(ws, entries, logHeadHash);
  if (ws.unconfirmedKey) ws.unconfirmedKey = await confirmWorkspaceKey(ws.workspaceId, ws, head, false, ws.unconfirmedKey.selfGrant);
  return { verified: { head, fields, logHeadHash, members, everMembers, entries } };
}
async function signerAmong(members, fields, sig) {
  for (const pubHex of members.values()) {
    const pub = fromHex2(pubHex);
    if (await verifyRootManifest(fields, sig, pub)) return pub;
  }
  return null;
}
async function fetchVerifiedLog(api, session, ws) {
  const rawLog = await api.getMembershipLog(ws.workspaceId);
  const entries = rawLog.map((e) => deserializeSignedEntry(e.entryBlob));
  for (const { entry } of entries) {
    if (entry.workspaceId !== ws.workspaceId) throw new Error("e2ee: membership log belongs to a different workspace");
  }
  const selfPub = session.identity.ed25519.publicKey;
  const anchor = ws.selfFounded ? { id: toHex2(selfPub), pubkey: selfPub } : void 0;
  const { members, headHash } = await replayLog(entries, anchor);
  checkLogContinuity(ws.lastLog, entries, headHash);
  return { entries, members, headHash };
}
function checkLogContinuity(seen, entries, headHash) {
  if (!seen) return;
  const lastSeq = entries.length - 1;
  if (lastSeq < seen.seq) throw new OutdatedAnswer("e2ee: membership log rollback detected");
  const hashThroughSeen = seen.seq === lastSeq ? headHash : entries[seen.seq + 1].entry.prevHash;
  if (toHex2(hashThroughSeen) !== toHex2(seen.headHash)) throw new Error("e2ee: membership log fork detected");
}
function recordLogSeen(ws, entries, headHash) {
  const seq = entries.length - 1;
  if (!ws.lastLog || seq > ws.lastLog.seq) ws.lastLog = { seq, headHash };
}
async function confirmWorkspaceKey(workspaceId, key, head, grantIsV2, selfGrant) {
  if (!head?.folderIndexes.some((f) => f.folderId === ROOT_FOLDER_ID)) return grantIsV2 ? void 0 : { selfGrant };
  if (!await isUnderKey(head, workspaceId, key)) {
    throw new OutdatedAnswer("e2ee: workspace key from the stored grant does not match the signed root");
  }
  return void 0;
}
async function isUnderKey(head, workspaceId, key) {
  const root = head.folderIndexes.find((f) => f.folderId === ROOT_FOLDER_ID);
  if (!root) return true;
  try {
    await decryptFolderIndex(fromB646(root.ciphertext), key.wk, FMT2, workspaceId, ROOT_FOLDER_ID, root.indexVersion, key.wkVersion);
    return true;
  } catch {
    return false;
  }
}
async function renewKey(api, session, ws, lost) {
  return settled(async () => {
    const stored = await api.getWorkspaceGrant(ws.workspaceId);
    if (!stored) throw lost;
    checkWkFloor(ws.floor, stored.wkVersion);
    if (stored.wkVersion < ws.wkVersion) throw new OutdatedAnswer(KEY_ROLLBACK);
    const { grantIsV2, selfGrant, ...key } = await deriveWkFromStoredGrant(session, ws.workspaceId, stored);
    const verified = await getVerifiedHead(api, session, ws);
    if (verified) granterIn(stored.granterEd25519Pub, session.identity.ed25519.publicKey, verified.everMembers, OWN_GRANT_FORGED);
    const unconfirmed = await confirmWorkspaceKey(ws.workspaceId, key, verified?.head ?? null, grantIsV2, selfGrant);
    if (key.wkVersion < ws.wkVersion) throw new OutdatedAnswer(KEY_ROLLBACK);
    adoptKey(ws, key);
    ws.unconfirmedKey = unconfirmed;
    return { verified, key };
  });
}
var WRONG_KEY = "keys: unwrap failed";
async function openFolder(head, folderId, workspaceId, key) {
  if (folderId !== ROOT_FOLDER_ID && !await isUnderKey(head, workspaceId, key)) return null;
  try {
    return await folderIndexFromHead(head, folderId, workspaceId, key);
  } catch (err) {
    if (folderId === ROOT_FOLDER_ID && err instanceof Error && err.message === WRONG_KEY) return null;
    throw err;
  }
}
async function headToWriteOn(api, session, ws, folderId = ROOT_FOLDER_ID) {
  let verified = await getVerifiedHead(api, session, ws);
  if (!verified) return null;
  assertKeyWritable(ws);
  let key = { wk: ws.wk, wkVersion: ws.wkVersion };
  let index = await openFolder(verified.head, folderId, ws.workspaceId, key);
  if (!index) {
    ({ verified, key } = await renewKey(api, session, ws, new Error(WRONG_KEY)));
    assertKeyWritable(ws);
    index = await folderIndexFromHead(verified?.head ?? null, folderId, ws.workspaceId, key);
  }
  return verified && { verified, key, index };
}
async function readFolder(api, session, ws, head, folderId) {
  const key = { wk: ws.wk, wkVersion: ws.wkVersion };
  const index = head ? await openFolder(head, folderId, ws.workspaceId, key) : { state: /* @__PURE__ */ new Map(), name: null };
  if (index) return { head, key, index };
  const renewed = await renewKey(api, session, ws, new Error(WRONG_KEY));
  const newest = renewed.verified?.head ?? null;
  return { head: newest, key: renewed.key, index: await folderIndexFromHead(newest, folderId, ws.workspaceId, renewed.key) };
}
var UNCONFIRMED_KEY_WRITE = "e2ee: this Space's key comes from a legacy grant that nothing signed confirms yet, so it cannot be used to write. Ask the member who shared it to share it again (or open it on a device that already holds a confirmed key)";
function assertKeyWritable(ws) {
  if (ws.unconfirmedKey) throw new Error(UNCONFIRMED_KEY_WRITE);
}
async function folderIndexFromHead(head, folderId, workspaceId, key) {
  const ref = head?.folderIndexes.find((f) => f.folderId === folderId);
  if (!ref) return { state: /* @__PURE__ */ new Map(), name: null };
  const plaintext = await decryptFolderIndex(
    fromB646(ref.ciphertext),
    key.wk,
    FMT2,
    workspaceId,
    folderId,
    ref.indexVersion,
    key.wkVersion
  );
  return deserializeFolderIndex(plaintext);
}
async function createWorkspace(api, session, workspaceId, opts) {
  const { wk, rootHashBytes } = await initialiseWorkspace(api, session, workspaceId, opts?.name);
  const ws = { workspaceId, wk, wkVersion: WK_VERSION, selfFounded: true, onAdvance: opts?.onAdvance };
  recordSeen(ws, 1, rootHashBytes);
  return ws;
}
async function initialiseWorkspace(api, session, workspaceId, name) {
  const wk = await generateWorkspaceKey();
  const indexVersion = 1;
  const plaintext = serializeFolderIndex(/* @__PURE__ */ new Map(), name === void 0 ? null : normaliseSpaceName(name));
  const ciphertext = await encryptFolderIndex(plaintext, wk, FMT2, workspaceId, ROOT_FOLDER_ID, indexVersion, WK_VERSION);
  const folderMerkleRoot = await folderMerkleRootOf([{ folderId: ROOT_FOLDER_ID, ciphertext }]);
  const founderPubkey = session.identity.ed25519.publicKey;
  const founderId = toHex2(founderPubkey);
  const genesis = await genesisEntry({
    fmt: FMT2,
    workspaceId,
    founderId,
    founderPubkey,
    founderSignKey: session.identity.ed25519.privateKey
  });
  const genesisBlob = serializeSignedEntry(genesis);
  const { headHash: membershipHeadHash } = await replayLog([genesis]);
  const fields = {
    fmt: FMT2,
    workspaceId,
    manifestVersion: 1,
    prevRootHash: GENESIS_PREV_ROOT_HASH,
    folderMerkleRoot,
    membershipHeadHash,
    minClientVersion: MIN_CLIENT_VERSION
  };
  const sig = await signRootManifest(fields, session.identity.ed25519.privateKey);
  const signedRoot = encodeSignedRoot(fields, sig);
  const rootHashBytes = await rootManifestHash(fields);
  const rootHash = toHex2(rootHashBytes);
  const result = await api.commit({
    workspaceId,
    expectedPrev: null,
    signedRoot,
    rootHash,
    changedFolderIndexes: [{ folderId: ROOT_FOLDER_ID, indexVersion, ciphertext: toB646(ciphertext) }],
    fileManifests: [],
    addedChunkRefs: [],
    removedChunkRefs: [],
    membershipEntries: [{ seq: 0, entryBlob: genesisBlob }]
  });
  if ("conflict" in result) {
    throw new Error(
      `e2ee: createWorkspace: workspace "${workspaceId}" already exists (head at version ${result.conflict.currentVersion})`
    );
  }
  const selfId = toHex2(session.identity.ed25519.publicKey);
  const grant = await sealGrant({
    wk,
    fmt: FMT2,
    workspaceId,
    wkVersion: WK_VERSION,
    granteeId: selfId,
    granteePubkey: session.identity.x25519.publicKey,
    granterId: selfId,
    granterSignKey: session.identity.ed25519.privateKey
  });
  await api.putWorkspaceGrant(workspaceId, WK_VERSION, serializeGrant(grant), selfId);
  return { wk, rootHashBytes };
}
async function openWorkspace(api, session, workspaceId, opts) {
  return settled(async () => {
    const stored = await api.getWorkspaceGrant(workspaceId);
    if (!stored) throw new Error("e2ee: openWorkspace: no stored key for this workspace");
    const floor = opts?.highWater;
    checkWkFloor(floor, stored.wkVersion);
    const { wk, wkVersion, grantIsV2, selfGrant } = await deriveWkFromStoredGrant(session, workspaceId, stored);
    const ws = {
      workspaceId,
      wk,
      wkVersion,
      selfFounded: opts?.selfFounded ?? false,
      floor,
      onAdvance: opts?.onAdvance
    };
    const verified = await getVerifiedHead(api, session, ws);
    if (verified) granterIn(stored.granterEd25519Pub, session.identity.ed25519.publicKey, verified.everMembers, OWN_GRANT_FORGED);
    ws.unconfirmedKey = await confirmWorkspaceKey(workspaceId, ws, verified?.head ?? null, grantIsV2, selfGrant);
    return ws;
  });
}
async function deriveWkFromStoredGrant(session, workspaceId, stored) {
  const selfPubHex = toHex2(session.identity.ed25519.publicKey);
  const granterEd25519Pub = stored.granterEd25519Pub ? fromHex2(stored.granterEd25519Pub) : session.identity.ed25519.publicKey;
  const granterId = toHex2(granterEd25519Pub);
  const grant = deserializeGrant(stored.sealed);
  const wk = await openGrant({
    grant,
    fmt: FMT2,
    workspaceId,
    wkVersion: stored.wkVersion,
    granteeId: selfPubHex,
    granteePubkey: session.identity.x25519.publicKey,
    granterId,
    granterSignPubkey: granterEd25519Pub,
    recipientPrivkey: session.identity.x25519.privateKey,
    // Grants written before v2 (and a v2 grant a server stripped back to
    // that shape) authenticate only their metadata. Every caller of this
    // function runs `confirmWorkspaceKey` on the result before using it.
    allowLegacyV1: true
  });
  return { wk, wkVersion: stored.wkVersion, grantIsV2: grant.granterSigV2 !== void 0, selfGrant: granterId === selfPubHex };
}
async function grantAccess(api, session, ws, granteeEmail) {
  const dir = await api.lookupUserPubkey(granteeEmail);
  if (!dir) throw new Error("e2ee: grantAccess: that user has no E2EE identity");
  return inTurn(ws, WRITE_TURN_MS, () => sealAccessTo(api, session, ws, dir));
}
async function sealAccessTo(api, session, ws, dir) {
  const granterId = toHex2(session.identity.ed25519.publicKey);
  const current = await headToWriteOn(api, session, ws);
  if (!current) throw new Error("e2ee: grantAccess: workspace has no head yet");
  const { verified, key } = current;
  if (!verified.members.has(granterId)) {
    throw new Error("e2ee: grantAccess: this identity is not a member of the signed membership log");
  }
  const prev = verified.entries[verified.entries.length - 1];
  const grant = await sealGrant({
    wk: key.wk,
    fmt: FMT2,
    workspaceId: ws.workspaceId,
    wkVersion: key.wkVersion,
    granteeId: dir.ed25519Pub,
    granteePubkey: fromHex2(dir.x25519Pub),
    granterId,
    granterSignKey: session.identity.ed25519.privateKey
  });
  const appended = await appendEntry({
    prev,
    expectedWorkspaceId: ws.workspaceId,
    op: "add",
    subjectId: dir.ed25519Pub,
    subjectPubkey: fromHex2(dir.ed25519Pub),
    actorId: granterId,
    actorSignKey: session.identity.ed25519.privateKey
  });
  const entryBlob = serializeSignedEntry(appended);
  await api.grantMember(ws.workspaceId, dir.userId, key.wkVersion, serializeGrant(grant), granterId, {
    seq: prev.entry.seq + 1,
    entryBlob
  });
}
var MAX_ROTATION_ATTEMPTS = 25;
async function revokeAccess(api, session, ws, removed) {
  return inTurn(ws, ROTATION_TURN_MS, () => rotateWithout(api, session, ws, removed));
}
async function rotateWithout(api, session, ws, removed) {
  const selfEd25519Pub = toHex2(session.identity.ed25519.publicKey);
  const callerRoster = await listMembers(api, ws);
  const callerMember = callerRoster.find((m) => m.ed25519Pub === selfEd25519Pub);
  if (!callerMember) {
    throw new Error(
      `e2ee: revokeAccess: caller's own identity was not found in workspace "${ws.workspaceId}"'s member list`
    );
  }
  if (callerMember.userId === removed.userId) {
    throw new Error("e2ee: cannot revoke yourself; use leave-workspace");
  }
  for (let attempt = 1; ; attempt++) {
    if (attempt > MAX_ROTATION_ATTEMPTS) {
      throw new Error(
        `e2ee: revokeAccess: gave up after ${MAX_ROTATION_ATTEMPTS} rotation attempts on workspace "${ws.workspaceId}" -- a concurrent writer keeps winning the rotate CAS`
      );
    }
    const members = await listMembers(api, ws);
    if (!members.some((m) => m.userId === removed.userId)) {
      const verified = await getVerifiedHead(api, session, ws);
      if (verified && [...verified.members.values()].includes(removed.ed25519Pub)) {
        throw new Error("e2ee: server member roster does not match the signed membership log");
      }
      return;
    }
    const remaining = members.filter((m) => m.userId !== removed.userId);
    if (remaining.length === 0) {
      throw new Error("e2ee: cannot remove the last member of a workspace");
    }
    const selfMember = members.find((m) => m.ed25519Pub === selfEd25519Pub);
    const payload = await computeRotation(api, session, ws, { remaining, removed });
    const { quarantined: _quarantined, ...wire } = payload;
    const res = await api.rotate({ workspaceId: ws.workspaceId, ...wire });
    if ("conflict" in res) {
      await renewKey(api, session, ws, new Error(
        `e2ee: revokeAccess: lost this identity's own grant for workspace "${ws.workspaceId}" while retrying a rotation (a concurrent rotation may have removed the caller itself) -- re-open the workspace`
      ));
      continue;
    }
    const selfGrant = selfMember ? payload.grants.find((g) => g.memberUserId === selfMember.userId) : void 0;
    if (!selfGrant) {
      throw new Error(
        "e2ee: revokeAccess: rotation succeeded but no self-grant was sealed -- caller not in 'remaining'"
      );
    }
    const wk2 = await openGrant({
      grant: deserializeGrant(selfGrant.sealed),
      fmt: FMT2,
      workspaceId: ws.workspaceId,
      wkVersion: payload.newWkVersion,
      granteeId: selfEd25519Pub,
      granteePubkey: session.identity.x25519.publicKey,
      granterId: selfGrant.granterEd25519Pub,
      granterSignPubkey: fromHex2(selfGrant.granterEd25519Pub),
      recipientPrivkey: session.identity.x25519.privateKey
    });
    recordSeen(ws, res.version, fromHex2(payload.rootHash));
    adoptKey(ws, { wk: wk2, wkVersion: payload.newWkVersion });
    return;
  }
}
async function listMembers(api, ws) {
  return api.listMembers(ws.workspaceId);
}
async function computeRotation(api, session, ws, args) {
  const wk2 = await generateWorkspaceKey();
  const selfId = toHex2(session.identity.ed25519.publicKey);
  const current = await headToWriteOn(api, session, ws);
  if (!current) {
    throw new Error("e2ee: computeRotation: workspace has no head yet");
  }
  const { verified, key } = current;
  const { head } = verified;
  const newWkVersion = key.wkVersion + 1;
  const logMembers = new Set(verified.members.values());
  if (!logMembers.has(args.removed.ed25519Pub)) {
    throw new Error("e2ee: computeRotation: removed member is not in the signed membership log");
  }
  const expectedRemaining = new Set(logMembers);
  expectedRemaining.delete(args.removed.ed25519Pub);
  const offeredRemaining = new Set(args.remaining.map((m) => m.ed25519Pub));
  const rosterMatches = offeredRemaining.size === args.remaining.length && offeredRemaining.size === expectedRemaining.size && [...offeredRemaining].every((pub) => expectedRemaining.has(pub));
  if (!rosterMatches) {
    throw new Error("e2ee: server member roster does not match the signed membership log");
  }
  const trustedGranters = new Map([...verified.members].filter(([, pub]) => pub !== args.removed.ed25519Pub));
  for (const m of args.remaining) await verifyMemberKeyPin(ws, m, trustedGranters);
  const changedFolderIndexes = [];
  const fileManifests = [];
  const quarantined = [];
  const newFolderCiphertexts = [];
  for (const ref of head.folderIndexes) {
    const folderId = ref.folderId;
    const { state, name } = await folderIndexFromHead(head, folderId, ws.workspaceId, key);
    for (const entry of state.values()) {
      if (entry.kind !== "file") continue;
      try {
        const rawRecord = entry.meta.record;
        if (typeof rawRecord !== "string") {
          throw new Error(`e2ee: computeRotation: file "${entry.id}" has no file record (entry.meta.record missing)`);
        }
        const record = JSON.parse(rawRecord);
        const manifest = await decryptFileManifest(
          fromB646(record.manifestCiphertext),
          key.wk,
          FMT2,
          ws.workspaceId,
          record.fileId,
          record.version,
          folderId,
          key.wkVersion
        );
        const dek = await unwrapDek(fromB646(record.wrappedDek), key.wk, FMT2, ws.workspaceId, key.wkVersion);
        const newManifestCiphertext = await encryptFileManifest(
          manifest,
          wk2,
          FMT2,
          ws.workspaceId,
          record.fileId,
          record.version,
          folderId,
          newWkVersion
        );
        const newWrappedDek = await wrapDek(dek, wk2, FMT2, ws.workspaceId, newWkVersion);
        const newRecord = {
          manifestCiphertext: toB646(newManifestCiphertext),
          wrappedDek: toB646(newWrappedDek),
          version: record.version,
          fileId: record.fileId
        };
        entry.meta = { ...entry.meta, record: JSON.stringify(newRecord) };
        fileManifests.push({
          fileId: record.fileId,
          version: record.version,
          ciphertext: toB646(newManifestCiphertext)
        });
      } catch (err) {
        quarantined.push({ folderId, entryId: entry.id, reason: err instanceof Error ? err.message : String(err) });
      }
    }
    const newIndexVersion = ref.indexVersion + 1;
    const newCiphertext = await encryptFolderIndex(
      // `name` round-trips: a rotation re-encrypts every index under the new
      // key and must not quietly drop the Space's name on the way through.
      serializeFolderIndex(state, name),
      wk2,
      FMT2,
      ws.workspaceId,
      folderId,
      newIndexVersion,
      newWkVersion
    );
    changedFolderIndexes.push({ folderId, indexVersion: newIndexVersion, ciphertext: toB646(newCiphertext) });
    newFolderCiphertexts.push({ folderId, ciphertext: newCiphertext });
  }
  const folderMerkleRoot = await folderMerkleRootOf(newFolderCiphertexts);
  const existingEntries = verified.entries;
  const prevEntry = existingEntries[existingEntries.length - 1];
  if (!prevEntry) {
    throw new Error("e2ee: computeRotation: workspace has no membership log yet");
  }
  const removeEntry = await appendEntry({
    prev: prevEntry,
    expectedWorkspaceId: ws.workspaceId,
    op: "remove",
    subjectId: args.removed.ed25519Pub,
    subjectPubkey: fromHex2(args.removed.ed25519Pub),
    actorId: selfId,
    actorSignKey: session.identity.ed25519.privateKey
  });
  const { headHash: membershipHeadHash } = await replayLog([...existingEntries, removeEntry]);
  const fields = {
    fmt: FMT2,
    workspaceId: ws.workspaceId,
    manifestVersion: head.version + 1,
    prevRootHash: fromHex2(head.rootHash),
    folderMerkleRoot,
    membershipHeadHash,
    minClientVersion: MIN_CLIENT_VERSION
  };
  const sig = await signRootManifest(fields, session.identity.ed25519.privateKey);
  const signedRoot = encodeSignedRoot(fields, sig);
  const rootHash = toHex2(await rootManifestHash(fields));
  const grants = [];
  for (const m of args.remaining) {
    const grant = await sealGrant({
      wk: wk2,
      fmt: FMT2,
      workspaceId: ws.workspaceId,
      wkVersion: newWkVersion,
      granteeId: m.ed25519Pub,
      granteePubkey: fromHex2(m.x25519Pub),
      granterId: selfId,
      granterSignKey: session.identity.ed25519.privateKey
    });
    grants.push({
      memberUserId: m.userId,
      wkVersion: newWkVersion,
      sealed: serializeGrant(grant),
      granterEd25519Pub: selfId
    });
  }
  return {
    newWkVersion,
    signedRoot,
    rootHash,
    quarantined,
    changedFolderIndexes,
    fileManifests,
    grants,
    membershipEntry: { seq: removeEntry.entry.seq, entryBlob: serializeSignedEntry(removeEntry) },
    removedUserId: args.removed.userId,
    expectedPrev: head.version
  };
}
async function listFolder(api, session, ws, folderId) {
  return (await listFolderAt(api, session, ws, folderId)).state;
}
async function listFolderAt(api, session, ws, folderId) {
  const { head, key, index } = await readFolder(api, session, ws, await getReadableHead(api, session, ws), folderId);
  return { state: index.state, headVersion: head?.version ?? null, spaceName: index.name, key };
}
async function openHeadSnapshot(api, session, ws) {
  const { head, key, index } = await readFolder(api, session, ws, await getReadableHead(api, session, ws), ROOT_FOLDER_ID);
  const folders = /* @__PURE__ */ new Map([[ROOT_FOLDER_ID, Promise.resolve(index.state)]]);
  return {
    headVersion: head?.version ?? null,
    key,
    folder(folderId) {
      let p = folders.get(folderId);
      if (!p) {
        p = folderIndexFromHead(head, folderId, ws.workspaceId, key).then((f) => f.state);
        folders.set(folderId, p);
        p.catch(() => folders.delete(folderId));
      }
      return p;
    }
  };
}
async function readWorkspaceName(api, session, ws) {
  const newest = await getVerifiedHead(api, session, ws);
  return (await readFolder(api, session, ws, newest?.head ?? null, ROOT_FOLDER_ID)).index.name;
}
async function renameWorkspace(api, session, ws, name) {
  await commitFolderOps(api, session, ws, ROOT_FOLDER_ID, [], void 0, { spaceName: name });
}
function makeConflictId() {
  return `conflict-${crypto.randomUUID()}`;
}
function resolveChunkRefDeltas(localOps, remote, merged, conflicts, chunkRefDeltas) {
  const localById = /* @__PURE__ */ new Map();
  const localDelIds = /* @__PURE__ */ new Set();
  for (const op of localOps) {
    if (op.type === "put") localById.set(op.entry.id, op.entry);
    else localDelIds.add(op.id);
  }
  const conflictedCopyIds = new Set(conflicts.filter((c) => c.kind === "conflicted-copy").map((c) => c.id));
  const added = [];
  const removed = [];
  for (const delta of chunkRefDeltas) {
    const local = localById.get(delta.entryId);
    if (local && merged.get(delta.entryId) === local) {
      added.push(...delta.added);
      removed.push(...delta.removed);
    } else if (conflictedCopyIds.has(delta.entryId)) {
      added.push(...delta.added);
    } else if (localDelIds.has(delta.entryId) && remote.has(delta.entryId) && !merged.has(delta.entryId)) {
      added.push(...delta.added);
      removed.push(...delta.removed);
    }
  }
  return { added, removed };
}
var WorkspaceRekeyedError = class extends Error {
  newWkVersion;
  constructor(newWkVersion) {
    super(
      `e2ee: commitFolderOps: the workspace key was rotated to wkVersion ${newWkVersion} while this commit was pending -- the caller's file-layer ciphertext (manifest/DEK wrap) was sealed under the old key and must be re-sealed under the new one before retrying (ws.wk/ws.wkVersion have already been updated in place)`
    );
    this.name = "WorkspaceRekeyedError";
    this.newWkVersion = newWkVersion;
  }
};
async function commitFolderOps(api, session, ws, folderId, localOps, fileExtras, opts) {
  const squashed = squashOps(localOps);
  const renaming = opts !== void 0 && opts.spaceName !== void 0;
  if (squashed.length === 0 && !renaming) return;
  if (renaming && folderId !== ROOT_FOLDER_ID) {
    throw new Error(
      `e2ee: commitFolderOps: a Space name lives in the root index, not folder "${folderId}"`
    );
  }
  const renameTo = renaming ? opts.spaceName === null ? null : normaliseSpaceName(opts.spaceName) : void 0;
  const carriesFileCiphertext = squashed.some((op) => op.type === "put" && typeof op.entry.meta.record === "string") || (fileExtras?.fileManifests?.length ?? 0) > 0;
  const sealedWith = fileExtras?.sealedWith ?? (carriesFileCiphertext ? ws.wk : void 0);
  return inTurn(ws, WRITE_TURN_MS, () => commitSquashed(api, session, ws, folderId, squashed, { ...fileExtras, sealedWith }, renameTo));
}
async function commitSquashed(api, session, ws, folderId, squashed, fileExtras, renameTo) {
  const { sealedWith } = fileExtras;
  const refuseOutdatedSeal = (current2) => {
    if (sealedWith && !sameKey(sealedWith, current2.wk)) throw new WorkspaceRekeyedError(current2.wkVersion);
  };
  let current = await headToWriteOn(api, session, ws, folderId);
  if (!current && ws.unconfirmedKey) {
    if (!ws.unconfirmedKey.selfGrant) throw new Error(UNCONFIRMED_KEY_WRITE);
    const { wk, rootHashBytes } = await initialiseWorkspace(api, session, ws.workspaceId, void 0);
    ws.wk = wk;
    ws.wkVersion = WK_VERSION;
    ws.unconfirmedKey = void 0;
    recordSeen(ws, 1, rootHashBytes);
    refuseOutdatedSeal(ws);
    current = await headToWriteOn(api, session, ws, folderId);
  }
  const firstHead = current?.verified ?? null;
  let key = current?.key ?? { wk: ws.wk, wkVersion: ws.wkVersion };
  refuseOutdatedSeal(key);
  const { state: remoteAtStart, name: remoteName } = current?.index ?? { state: /* @__PURE__ */ new Map(), name: null };
  let inheritedName = remoteName;
  const base = fileExtras.base?.state ?? remoteAtStart;
  const movedOn = fileExtras.base !== void 0 && (firstHead?.head.version ?? null) !== fileExtras.base.headVersion;
  let merged;
  let conflicts;
  let currentRemote;
  if (movedOn) {
    ({ merged, conflicts } = rebase({ base, remote: remoteAtStart, localOps: squashed, makeConflictId }));
    currentRemote = remoteAtStart;
  } else {
    merged = applyOps(base, squashed);
    conflicts = [];
    currentRemote = base;
  }
  let priorHead = firstHead;
  for (let attempt = 1; ; attempt++) {
    if (attempt > MAX_REBASE_ATTEMPTS) {
      throw new Error(
        `e2ee: commitFolderOps: gave up after ${MAX_REBASE_ATTEMPTS} rebase attempts on folder "${folderId}" (workspace "${ws.workspaceId}")`
      );
    }
    const priorFolderIndexes = priorHead?.head.folderIndexes ?? [];
    const currentVersion = priorHead?.head.version ?? null;
    const prevRootHash = priorHead ? fromHex2(priorHead.head.rootHash) : GENESIS_PREV_ROOT_HASH;
    const priorOwnIndexVersion = priorFolderIndexes.find((f) => f.folderId === folderId)?.indexVersion ?? 0;
    const newIndexVersion = priorOwnIndexVersion + 1;
    const plaintext = serializeFolderIndex(merged, renameTo === void 0 ? inheritedName : renameTo);
    const ciphertext = await encryptFolderIndex(
      plaintext,
      key.wk,
      FMT2,
      ws.workspaceId,
      folderId,
      newIndexVersion,
      key.wkVersion
    );
    const otherFolders = priorFolderIndexes.filter((f) => f.folderId !== folderId).map((f) => ({ folderId: f.folderId, ciphertext: fromB646(f.ciphertext) }));
    const folderMerkleRoot = await folderMerkleRootOf([...otherFolders, { folderId, ciphertext }]);
    const membershipHeadHash = priorHead?.logHeadHash ?? await personalMembershipHeadHash(session);
    const fields = {
      fmt: FMT2,
      workspaceId: ws.workspaceId,
      manifestVersion: (currentVersion ?? 0) + 1,
      prevRootHash,
      folderMerkleRoot,
      membershipHeadHash,
      minClientVersion: MIN_CLIENT_VERSION
    };
    const sig = await signRootManifest(fields, session.identity.ed25519.privateKey);
    const signedRoot = encodeSignedRoot(fields, sig);
    const rootHashBytes = await rootManifestHash(fields);
    const rootHash = toHex2(rootHashBytes);
    const { added: addedChunkRefs, removed: removedChunkRefs } = resolveChunkRefDeltas(
      squashed,
      currentRemote,
      merged,
      conflicts,
      fileExtras.chunkRefDeltas ?? []
    );
    const newest = ws.lastSeen?.version ?? 0;
    const result = newest > (currentVersion ?? 0) ? { conflict: { currentVersion: newest } } : await api.commit({
      workspaceId: ws.workspaceId,
      expectedPrev: currentVersion,
      signedRoot,
      rootHash,
      changedFolderIndexes: [{ folderId, indexVersion: newIndexVersion, ciphertext: toB646(ciphertext) }],
      fileManifests: fileExtras.fileManifests ?? [],
      addedChunkRefs,
      removedChunkRefs
    });
    if (!("conflict" in result)) {
      recordSeen(ws, fields.manifestVersion, rootHashBytes);
      return;
    }
    const renewed = await renewKey(api, session, ws, new Error(
      `e2ee: commitFolderOps: lost this identity's own grant for workspace "${ws.workspaceId}" while retrying a commit (a concurrent rotation may have removed the caller itself) -- re-open the workspace`
    ));
    assertKeyWritable(ws);
    key = renewed.key;
    refuseOutdatedSeal(key);
    const { state: remoteState, name: retryName } = await folderIndexFromHead(renewed.verified?.head ?? null, folderId, ws.workspaceId, key);
    inheritedName = retryName;
    const { merged: remerged, conflicts: remergedConflicts } = rebase({
      base,
      remote: remoteState,
      localOps: squashed,
      makeConflictId
    });
    merged = remerged;
    conflicts = remergedConflicts;
    currentRemote = remoteState;
    priorHead = renewed.verified;
  }
}

// src/transport.ts
function createFetchChunkTransport(fetchFn = fetch) {
  return {
    async putChunk(url, bytes) {
      const res = await fetchFn(url, { method: "PUT", body: bytes });
      if (!res.ok) throw new Error(`e2ee: chunk upload failed (${res.status})`);
    },
    async getChunk(url) {
      const res = await fetchFn(url);
      if (!res.ok) throw new Error(`e2ee: chunk download failed (${res.status})`);
      return new Uint8Array(await res.arrayBuffer());
    }
  };
}
function objectKeyFor(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}
function createInMemoryChunkTransport() {
  const store = /* @__PURE__ */ new Map();
  return {
    store,
    async putChunk(url, bytes) {
      store.set(objectKeyFor(url), bytes);
    },
    async getChunk(url) {
      const found = store.get(objectKeyFor(url));
      if (!found) throw new Error(`e2ee: in-memory transport has no chunk stored for url "${url}"`);
      return found;
    }
  };
}

// src/file.ts
import {
  generateDek,
  wrapDek as wrapDek2,
  unwrapDek as unwrapDek2,
  encryptFileStreaming,
  decryptFileStreaming,
  computeDelta,
  encryptFileManifest as encryptFileManifest2,
  decryptFileManifest as decryptFileManifest2,
  chunkBoundaries,
  toHex as toHex3,
  fromB64 as fromB647,
  toB64 as toB647,
  concat
} from "@dosya-dev/e2ee-core";
var FMT3 = 1;
var WRITER_ID = "self";
var MAX_RESEAL_ATTEMPTS = 5;
function encodeFileRecord(rec) {
  return JSON.stringify(rec);
}
function decodeFileRecord(entry) {
  const raw = entry.meta.record;
  if (typeof raw !== "string") {
    throw new Error(`e2ee: file "${entry.id}" has no file record (entry.meta.record missing)`);
  }
  return JSON.parse(raw);
}
async function uploadFileStreaming(deps, folderId, name, source) {
  const { api, transport, session, ws } = deps;
  const fileId = crypto.randomUUID();
  const { dek, dekId } = await generateDek();
  const uploadedChunkIds = [];
  const { manifest } = await encryptFileStreaming({
    dek,
    dekId,
    fmt: FMT3,
    workspaceId: ws.workspaceId,
    fileId,
    version: 1,
    source,
    sink: async (chunk) => {
      const url = await api.chunkUploadUrl(ws.workspaceId, toHex3(chunk.chunkId), chunk.ciphertext.length);
      await transport.putChunk(url, chunk.ciphertext);
      uploadedChunkIds.push(toHex3(chunk.chunkId));
    }
  });
  for (let attempt = 1; ; attempt++) {
    const { wk, wkVersion } = ws;
    const manifestCiphertext = await encryptFileManifest2(
      manifest,
      wk,
      FMT3,
      ws.workspaceId,
      fileId,
      manifest.version,
      folderId,
      wkVersion
    );
    const wrappedDek = await wrapDek2(dek, wk, FMT3, ws.workspaceId, wkVersion);
    const record = {
      manifestCiphertext: toB647(manifestCiphertext),
      wrappedDek: toB647(wrappedDek),
      version: manifest.version,
      fileId
    };
    const entry = {
      id: fileId,
      name,
      kind: "file",
      contentRef: toHex3(manifest.merkleRoot),
      meta: { size: source.totalSize, record: encodeFileRecord(record) },
      writerId: WRITER_ID,
      timestamp: Date.now()
    };
    try {
      await commitFolderOps(api, session, ws, folderId, [{ type: "put", entry }], {
        fileManifests: [{ fileId, version: manifest.version, ciphertext: toB647(manifestCiphertext) }],
        chunkRefDeltas: [{ entryId: fileId, added: uploadedChunkIds, removed: [] }],
        sealedWith: wk
      });
      return { fileId };
    } catch (err) {
      if (!(err instanceof WorkspaceRekeyedError)) throw err;
      if (attempt >= MAX_RESEAL_ATTEMPTS) {
        throw new Error(
          `e2ee: uploadFileStreaming: gave up after ${MAX_RESEAL_ATTEMPTS} re-seal attempts on file "${fileId}" -- the workspace key keeps rotating out from under this upload`
        );
      }
    }
  }
}
async function uploadFile(deps, folderId, name, bytes) {
  return uploadFileStreaming(deps, folderId, name, {
    totalSize: bytes.length,
    boundaries: chunkBoundaries(bytes),
    read: async (offset, size) => bytes.subarray(offset, offset + size)
  });
}
async function readAgainUnderNewKey(deps, folderId, entry, before) {
  const now = await listFolderAt(deps.api, deps.session, deps.ws, folderId);
  const same = now.state.get(entry.id);
  if (same && same.contentRef === entry.contentRef && same.name === entry.name) return now;
  return { ...before, key: now.key };
}
async function updateFile(deps, folderId, fileId, bytes) {
  const { api, transport, session, ws } = deps;
  let base = await listFolderAt(api, session, ws, folderId);
  const { key } = base;
  const entry = base.state.get(fileId);
  if (!entry || entry.kind !== "file") {
    throw new Error(`e2ee: updateFile: no such file "${fileId}" in folder "${folderId}"`);
  }
  const oldRecord = decodeFileRecord(entry);
  const cryptoFileId = oldRecord.fileId;
  const oldManifest = await decryptFileManifest2(
    fromB647(oldRecord.manifestCiphertext),
    key.wk,
    FMT3,
    ws.workspaceId,
    cryptoFileId,
    oldRecord.version,
    folderId,
    key.wkVersion
  );
  const dek = await unwrapDek2(fromB647(oldRecord.wrappedDek), key.wk, FMT3, ws.workspaceId, key.wkVersion);
  const newVersion = oldManifest.version + 1;
  const { manifest, newChunks } = await computeDelta({
    dek,
    dekId: oldManifest.dekId,
    fmt: FMT3,
    workspaceId: ws.workspaceId,
    fileId: cryptoFileId,
    newVersion,
    oldManifest,
    newPlaintext: bytes
  });
  for (const chunk of newChunks) {
    const url = await api.chunkUploadUrl(ws.workspaceId, toHex3(chunk.chunkId), chunk.ciphertext.length);
    await transport.putChunk(url, chunk.ciphertext);
  }
  const newChunkIds = new Set(manifest.chunks.map((c) => toHex3(c.chunkId)));
  const removedChunkRefs = oldManifest.chunks.map((c) => toHex3(c.chunkId)).filter((id) => !newChunkIds.has(id));
  for (let attempt = 1; ; attempt++) {
    if (ws.wk !== base.key.wk) base = await readAgainUnderNewKey(deps, folderId, entry, base);
    const { wk, wkVersion } = ws;
    const manifestCiphertext = await encryptFileManifest2(
      manifest,
      wk,
      FMT3,
      ws.workspaceId,
      cryptoFileId,
      manifest.version,
      folderId,
      wkVersion
    );
    const wrappedDek = await wrapDek2(dek, wk, FMT3, ws.workspaceId, wkVersion);
    const record = {
      manifestCiphertext: toB647(manifestCiphertext),
      wrappedDek: toB647(wrappedDek),
      version: manifest.version,
      fileId: cryptoFileId
    };
    const updatedEntry = {
      ...entry,
      contentRef: toHex3(manifest.merkleRoot),
      meta: { ...entry.meta, size: bytes.length, record: encodeFileRecord(record) },
      timestamp: Date.now()
    };
    try {
      await commitFolderOps(api, session, ws, folderId, [{ type: "put", entry: updatedEntry }], {
        fileManifests: [{ fileId: cryptoFileId, version: manifest.version, ciphertext: toB647(manifestCiphertext) }],
        chunkRefDeltas: [
          { entryId: updatedEntry.id, added: newChunks.map((c) => toHex3(c.chunkId)), removed: removedChunkRefs }
        ],
        base,
        sealedWith: wk
      });
      return;
    } catch (err) {
      if (!(err instanceof WorkspaceRekeyedError)) throw err;
      if (attempt >= MAX_RESEAL_ATTEMPTS) {
        throw new Error(
          `e2ee: updateFile: gave up after ${MAX_RESEAL_ATTEMPTS} re-seal attempts on file "${cryptoFileId}" -- the workspace key keeps rotating out from under this update`
        );
      }
    }
  }
}
async function downloadFileTo(deps, folderId, fileId, sink, opts) {
  const { api, transport, session, ws } = deps;
  const listed = opts?.snapshot ? { state: await opts.snapshot.folder(folderId), key: opts.snapshot.key ?? ws } : await listFolderAt(api, session, ws, folderId);
  const { state, key } = listed;
  const entry = state.get(fileId);
  if (!entry || entry.kind !== "file") {
    throw new Error(`e2ee: downloadFileTo: no such file "${fileId}" in folder "${folderId}"`);
  }
  const record = decodeFileRecord(entry);
  const manifest = await decryptFileManifest2(
    fromB647(record.manifestCiphertext),
    key.wk,
    FMT3,
    ws.workspaceId,
    record.fileId,
    record.version,
    folderId,
    key.wkVersion
  );
  const dek = await unwrapDek2(fromB647(record.wrappedDek), key.wk, FMT3, ws.workspaceId, key.wkVersion);
  await decryptFileStreaming({
    dek,
    fmt: FMT3,
    workspaceId: ws.workspaceId,
    dekId: manifest.dekId,
    manifest,
    getCiphertext: async (chunkId) => {
      const url = await api.chunkDownloadUrl(ws.workspaceId, toHex3(chunkId));
      return transport.getChunk(url);
    },
    sink
  });
  return { totalSize: manifest.totalSize };
}
async function downloadFile(deps, folderId, fileId, opts) {
  const parts = [];
  await downloadFileTo(deps, folderId, fileId, async (plain) => {
    parts.push(plain);
  }, opts);
  return concat(...parts);
}
async function deleteEntry(deps, folderId, entryId) {
  const { api, session, ws } = deps;
  let base = await listFolderAt(api, session, ws, folderId);
  const { key } = base;
  const entry = base.state.get(entryId);
  if (!entry) throw new Error(`e2ee: deleteEntry: no such entry "${entryId}" in folder "${folderId}"`);
  let removed = [];
  if (entry.kind === "file") {
    try {
      const record = decodeFileRecord(entry);
      const manifest = await decryptFileManifest2(
        fromB647(record.manifestCiphertext),
        key.wk,
        FMT3,
        ws.workspaceId,
        record.fileId,
        record.version,
        folderId,
        key.wkVersion
      );
      removed = manifest.chunks.map((c) => toHex3(c.chunkId));
    } catch {
      removed = [];
    }
  }
  for (let attempt = 1; ; attempt++) {
    if (ws.wk !== base.key.wk) base = await readAgainUnderNewKey(deps, folderId, entry, base);
    try {
      await commitFolderOps(api, session, ws, folderId, [{ type: "del", id: entryId }], {
        chunkRefDeltas: removed.length > 0 ? [{ entryId, added: [], removed }] : [],
        base,
        sealedWith: base.key.wk
      });
      return;
    } catch (err) {
      if (!(err instanceof WorkspaceRekeyedError)) throw err;
      if (attempt >= MAX_RESEAL_ATTEMPTS) {
        throw new Error(
          `e2ee: deleteEntry: gave up after ${MAX_RESEAL_ATTEMPTS} attempts on entry "${entryId}" -- the workspace key keeps rotating`
        );
      }
    }
  }
}

// src/high-water.ts
import { toHex as toHex4, fromHex as fromHex3 } from "@dosya-dev/e2ee-core";
function keyFor(session, workspaceId) {
  return `dosya_e2ee_hw.${toHex4(session.identity.ed25519.publicKey)}.${workspaceId.replace(/[^A-Za-z0-9._-]/g, "_")}`;
}
function encodeHighWater(mark) {
  return JSON.stringify({ v: mark.version, h: toHex4(mark.hash), k: mark.wkVersion });
}
function decodeHighWater(raw) {
  if (!raw) return void 0;
  try {
    const o = JSON.parse(raw);
    if (typeof o.v !== "number" || !Number.isSafeInteger(o.v) || typeof o.k !== "number" || !Number.isSafeInteger(o.k) || typeof o.h !== "string" || !/^[0-9a-f]{64}$/.test(o.h)) {
      return void 0;
    }
    return { version: o.v, hash: fromHex3(o.h), wkVersion: o.k };
  } catch {
    return void 0;
  }
}
function createHighWaterPersistence(store) {
  const queues = /* @__PURE__ */ new Map();
  return {
    async load(session, workspaceId) {
      const key = keyFor(session, workspaceId);
      await queues.get(key);
      return decodeHighWater(await store.get(key));
    },
    onAdvance(session, workspaceId) {
      const key = keyFor(session, workspaceId);
      return (mark) => {
        const next = (queues.get(key) ?? Promise.resolve()).then(async () => {
          const saved = decodeHighWater(await store.get(key));
          if (saved && (mark.version < saved.version || mark.version === saved.version && mark.wkVersion <= saved.wkVersion)) {
            return;
          }
          await store.set(key, encodeHighWater(mark));
        }).catch(() => {
        });
        queues.set(key, next);
      };
    }
  };
}
export {
  MAX_SPACE_NAME_LENGTH,
  OPRF_PIN_MISMATCH,
  PRODUCTION_API_ORIGIN,
  PRODUCTION_OPRF_PUBLIC_KEYS,
  WorkspaceRekeyedError,
  assertPinnedOprfPublicKey,
  commitFolderOps,
  computeRotation,
  createFetchApiClient,
  createFetchChunkTransport,
  createHighWaterPersistence,
  createInMemoryChunkTransport,
  createWorkspace,
  decodeHighWater,
  decodeSignedRoot,
  defaultOprfPublicKeyPins,
  deleteEntry,
  deserializeGrant,
  deserializeSignedEntry,
  downloadFile,
  downloadFileTo,
  encodeHighWater,
  grantAccess,
  listFolder,
  listFolderAt,
  listMembers,
  normaliseSpaceName,
  normalizeOprfPublicKeyPins,
  openHeadSnapshot,
  openWorkspace,
  readWorkspaceName,
  renameWorkspace,
  resolveChunkRefDeltas,
  revokeAccess,
  serializeGrant,
  serializeSignedEntry,
  setupIdentity,
  unlock,
  unlockWithRecoveryKey,
  updateFile,
  uploadFile,
  uploadFileStreaming
};
