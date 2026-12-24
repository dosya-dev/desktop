import { create } from "zustand";
import { persist } from "zustand/middleware";
import { toast } from "sonner";
import { autoDir, ltrDir } from "@/lib/bidi-ui";
import { ApiError } from "@/lib/api-client";
import { SESSION_RESET_EVENT } from "@/lib/session-reset";
import { lastPersonasUser, stopPersonas } from "@/lib/personas-device/teardown";
import { wipePersonasDevice } from "@/lib/personas-device/wipe";
import { currentDir, t, onLocaleChange } from "@/lib/i18n";
import type { MessageKey } from "../../../i18n/keys";
import type { T } from "../../../i18n/translator";
import {
  defaultEngine,
  ENGINE_LOCKED,
  ENGINE_NO_ACTIVE_WORKSPACE,
  ENGINE_RECOVERY_UNAVAILABLE,
  type DestroyProof,
  type E2eeEngine,
  type EncryptedEntry,
  type WorkspaceMember,
} from "./engine";
import { getActiveGlobalWorkspaceId } from "./active-workspace";
import { normalizeRecoveryKey } from "./client";

export type { DestroyProof, E2eeEngine, EncryptedEntry, WorkspaceMember } from "./engine";

export type E2eeStatus = "locked" | "unlocking" | "unlocked";
/**
 * `globalWorkspaceId` (P2e) is the active global storage workspace this Space
 * was scoped to at creation (or `null` for a legacy/unscoped Space) and
 * `shared` is whether this Space was DISCOVERED (shared with us) rather than
 * created by us - BOTH are DISPLAY-ONLY (server-sourced, for Vault grouping).
 * `selfFounded` remains the security-critical, CLIENT-SOURCED anchor - its
 * semantics are UNCHANGED by P2e (see `E2eeEngine.openWorkspace`'s doc
 * comment and `createWorkspace`/`refreshMyWorkspaces` below).
 */
export type KnownWorkspace = {
  id: string;
  /**
   * What this machine shows. The Space carries its own name now (sealed in
   * its root index); `openWorkspace` reconciles the two.
   */
  name: string;
  selfFounded: boolean;
  globalWorkspaceId: string | null;
  shared: boolean;
  /**
   * True when `name` is a placeholder this machine invented for a Space it
   * discovered rather than created. A placeholder is never written into the
   * Space; a real name is. An entry persisted before this field existed has
   * no `stub`, and is treated as real - which it was.
   */
  stub?: boolean;
};

/**
 * What a Space is called on screen. A placeholder (`stub`) is stored as the
 * English "Space" / "Shared Space" and never written into the Space, so it is
 * shown in the chosen language here instead; a real name is the user's own.
 */
export function spaceName(ws: KnownWorkspace, t: T): string {
  if (ws.stub !== true) return ws.name;
  return t(ws.shared ? "vault.status.sharedSpace" : "vault.label.space");
}

/**
 * Where a decrypted file is written, one chunk at a time (see
 * src/main/vault-save.ts). The renderer passes a NAME and gets back an opaque
 * id; the dialog, the path and the file handle stay in the main process, and
 * neither process ever holds the whole plaintext (DSK-010).
 */
export type VaultSaveSink = {
  /** `ok: false` means the user cancelled the save dialog. */
  open(name: string): Promise<{ ok: boolean; id?: string }>;
  /** `index` is the chunk's manifest index; main refuses one out of order. */
  write(id: string, bytes: Uint8Array, index: number): Promise<void>;
  close(id: string): Promise<{ path: string }>;
  /** Removes the partial file. Safe to call on an id that is already gone. */
  abort(id: string): Promise<void>;
};

/** Production sink: the main process owns the dialog, the path and the handle. */
const ipcSink: VaultSaveSink = {
  open: (name) => window.electronAPI.vaultSaveOpen(name),
  write: (id, bytes, index) => window.electronAPI.vaultSaveChunk(id, bytes, index),
  close: (id) => window.electronAPI.vaultSaveClose(id),
  abort: (id) => window.electronAPI.vaultSaveAbort(id),
};

/** One file of an upload, for its progress card. */
export type UploadingFile = { name: string; index: number; total: number };

interface VaultState {
  status: E2eeStatus;
  error: string | null;
  /**
   * The last destroyIdentity() refusal asked for a two-factor code. Decided
   * from the server's answer, not from `error`, which is in the chosen language.
   */
  destroyNeedsCode: boolean;
  /**
   * The last destroyIdentity() refusal said this account must confirm with
   * the emailed code (no password, or email-code 2FA).
   */
  destroyNeedsEmailCode: boolean;
  engine: E2eeEngine;
  hasIdentity: boolean | null;
  workspaces: KnownWorkspace[];
  /**
   * The account whose Spaces the persisted `workspaces` list describes. The
   * page calls `bindOwner(user.id)` before `checkIdentity`; a different owner
   * drops the list so account B never sees account A's Space names on a shared
   * machine. Losing an entry this way only ever loses `selfFounded` in the safe
   * direction (a Space rediscovered later opens as trust-on-first-use).
   */
  ownerUserId: string | null;
  activeWorkspaceId: string | null;
  entries: EncryptedEntry[];
  /**
   * Which listing `entries` holds (`listingKey`). A refresh of the same
   * listing keeps the old entries on screen while it runs; only a move to a
   * different folder or Space empties them first (QA TC-056).
   */
  entriesKey: string | null;
  /** Another Space than the open one is being opened. Until it is, or fails to, neither one's files are on screen. */
  openingSpace: boolean;
  /** A folder listing is in flight. The grid shows skeletons only while this is true AND there is nothing to show. */
  loadingFolder: boolean;
  /** The file being encrypted and uploaded right now, for the progress card in the folder it goes into (by `listingKey`). In-memory only. */
  uploading: Record<string, UploadingFile>;
  /**
   * How many uploads are running into which folder (`listingKey`), also while
   * another page, folder or Space is on screen. `busy` cannot tell: it is
   * about what the page on screen waits for. In-memory only.
   */
  sending: Record<string, number>;
  /** The currently-open workspace's members. In-memory only - cleared on lock, never persisted. */
  members: WorkspaceMember[];
  /** The last members refresh failed: the members dialog shows an error with a retry, not "No members yet". */
  membersFailed: boolean;
  /** The last Space list check failed: the Space menu offers a retry instead of "No Spaces yet". */
  spacesFailed: boolean;
  /** The last folder listing failed: the browser offers a retry instead of "No files yet". */
  folderFailed: boolean;
  busy: boolean;
  /** The recovery key, shown ONCE right after setup. Never persisted. */
  recoveryKeyOnce: string | null;
  /** Where `downloadEntry` hands decrypted bytes off to trigger a save. Swappable in tests (no DOM). */
  sink: VaultSaveSink;

  checkIdentity(): Promise<void>;
  setup(passphrase: string): Promise<void>;
  unlock(passphrase: string): Promise<void>;
  /** Unlock with the recovery key from setup. A failure is reported generically, like `unlock`. */
  unlockWithRecoveryKey(recoveryKey: string): Promise<void>;
  /**
   * Destroy the Vault identity and return to first-time setup. Resolves true
   * on success; on refusal `error` carries the server's sentence (wrong
   * password, missing 2FA code) and the identity is untouched.
   */
  destroyIdentity(proof: DestroyProof, totpCode?: string): Promise<boolean>;
  lock(): void;
  /**
   * Drops `workspaces` when the signed-in account differs from the last one
   * this Vault store was bound to, then records the new owner. See
   * `ownerUserId`'s doc comment above.
   */
  bindOwner(userId: string): void;
  createWorkspace(name: string): Promise<void>;
  /** Resolves true once `id` is the open Space, false when it did not open or another one was asked for since. */
  openWorkspace(id: string): Promise<boolean>;
  /** Make this machine's label and the Space's own name agree. Best effort. */
  reconcileWorkspaceName(id: string): Promise<void>;
  /**
   * Fill in the labels for Spaces this machine only knows as placeholders, so
   * a list of them is not a column of identical rows.
   */
  resolveSpaceNames(): Promise<void>;
  /** Set (or with `null` clear) a Space's name, everywhere. */
  renameWorkspace(id: string, name: string): Promise<void>;
  /**
   * Discover every workspace this account is a member of (P2c), extended by
   * P2e's scope metadata, and merge any not already known - a
   * `createdByMe:false` entry as `{shared:true, selfFounded:false}`, a
   * `createdByMe:true` entry as `{shared:false, selfFounded:false}` - NEVER
   * touching an already-known entry (esp. never downgrading/upgrading its
   * `selfFounded`). `selfFounded` is `false` for EVERY discovered entry,
   * regardless of `createdByMe`: only `createWorkspace` (this client's own
   * act of creation) is allowed to set it `true` - see the CRITICAL security
   * invariant in this module's `openWorkspace`/`E2eeEngine` doc comments.
   */
  refreshMyWorkspaces(): Promise<void>;
  /**
   * This account's OWN Spaces scoped to the active global workspace
   * (`getActiveGlobalWorkspaceId()`) - never-shared entries whose
   * `globalWorkspaceId` matches the active id, plus a legacy/unscoped
   * (`globalWorkspaceId == null`) fallback so pre-P2e Spaces don't vanish.
   */
  mySpacesForActiveWorkspace(): KnownWorkspace[];
  /** Every Space shared WITH this account (`shared:true`), regardless of the active global workspace. */
  sharedSpaces(): KnownWorkspace[];
  refreshFolder(folderId?: string): Promise<void>;
  /** `spaceId`: the Space to upload into, when it is not simply the one open right now. */
  uploadFiles(files: FileList | File[], folderId?: string, spaceId?: string | null): Promise<void>;
  downloadEntry(entryId: string, name: string, folderId?: string): Promise<void>;
  /** Refresh `members` from the currently-open workspace. */
  refreshMembers(): Promise<void>;
  /** Invite a dosya user (by email) into the currently-open workspace, then refresh `members`. */
  inviteMember(email: string): Promise<void>;
  /** Revoke a member's access to the currently-open workspace, then refresh `members`. */
  revokeMember(userId: string, ed25519Pub: string): Promise<void>;
  dismissRecoveryKey(): void;
  /** Test seam: swap in a fake `E2eeEngine`. */
  __setEngine(engine: E2eeEngine): void;
  /** Test seam: swap in a fake save sink (production default is the real IPC-backed `ipcSink`). */
  __setSink(sink: VaultSaveSink): void;
}

/**
 * The API's 412 `e2ee_scope_required` as it reaches the store: e2ee-client's
 * transport throws `e2ee: <route> request failed (<status>)` for any non-2xx
 * (apart from the 409 it treats as a CAS conflict), so the status code in
 * that text is the only signal available here.
 */
function isScopeRequired(e: unknown): boolean {
  return e instanceof Error && /\(412\)/.test(e.message);
}

/** The engine facade's own refusals, by their fixed English text. */
const ENGINE_ERRORS: Record<string, MessageKey> = {
  [ENGINE_LOCKED]: "vault.error.e2eeLocked",
  [ENGINE_NO_ACTIVE_WORKSPACE]: "vault.error.e2eeNoActiveWorkspace",
  [ENGINE_RECOVERY_UNAVAILABLE]: "vault.error.e2eeRecoveryUnlockUnavailableInThisBuild",
};

/**
 * The client-written sentence `error` holds right now, with its key, so a
 * language switch can say it again in the new language (see the listener at
 * the bottom). Server and library text is never recorded: it stays as sent.
 */
let lastSaid: { key: MessageKey; text: string } | null = null;

// Every message the store wrote itself, so a view can tell its own (translated)
// words, which follow the page, from the engine's or server's, which take
// their own direction.
const SAID = new Set<string>();

function say(key: MessageKey): string {
  const text = t(key);
  lastSaid = { key, text };
  SAID.add(text);
  return text;
}

/** dir for a block showing the store's `error`: "auto" for the engine's or server's own words in a right-to-left language, none for a translation or in a left-to-right language. */
export function vaultErrorDir(error: string | null | undefined): "auto" | undefined {
  return currentDir() === "rtl" && error && !SAID.has(error) ? "auto" : undefined;
}

/**
 * The sentence for a failure: the engine's own refusals in the chosen
 * language, any other error's text as it came (server or e2ee library), and
 * `fallback` when there is none.
 */
/** errorMessage for a toast: the engine's own words take their own direction, a translation follows the page. */
function ownText(message: string) {
  return vaultErrorDir(message) ? autoDir(message) : message;
}

function errorMessage(e: unknown, fallback: MessageKey): string {
  if (!(e instanceof Error) || !e.message) return say(fallback);
  const own = ENGINE_ERRORS[e.message];
  return own ? say(own) : e.message;
}

/**
 * The API answers DELETE /api/e2ee/user-keys with a CODE in `error` for the
 * one case the client has to act on (400 `2fa_required`); the rest are already
 * sentences ("Incorrect password", "Incorrect code"). The code is the contract,
 * the sentence is presentation.
 */
function describeDestroyError(e: unknown): string {
  if (e instanceof ApiError && e.message === "2fa_required") return say("vault.label.enterYourTwoFactorCodeToContinue");
  return errorMessage(e, "vault.error.couldNotDestroyTheVault");
}

/**
 * Whether a destroy refusal is about the two-factor code: the 2fa_required
 * code, or a server sentence about two-factor. Read from the server's own
 * text, which is English whatever language the app is in.
 */
function destroyWantsCode(e: unknown): boolean {
  return e instanceof Error && /two-factor|2fa/i.test(e.message);
}

/**
 * Whether the password path refused an account it cannot serve: 400 "This
 * account has no password. Confirm with the emailed code instead." or 409 for
 * email-code 2FA. The dialog then moves to the emailed code.
 */
function destroyWantsEmailCode(e: unknown): boolean {
  return e instanceof Error && /emailed code|email codes for two-factor/i.test(e.message);
}

/** A folder of a Space, as one string to compare (see `entriesKey`). */
export function listingKey(spaceId: string | null, folderId: string): string {
  return `${spaceId ?? ""}:${folderId}`;
}

/** Whether an upload into this Space is running, into whichever of its folders. */
export function isSending(s: Pick<VaultState, "sending">, spaceId: string | null): boolean {
  return spaceId !== null && Object.keys(s.sending).some((key) => key.startsWith(listingKey(spaceId, "")));
}

/**
 * The last question of each kind: which Space to open, which folder to list,
 * the members. Only its answer counts. One that comes in after a newer
 * question, or after a lock, belongs to a screen that is gone.
 */
const asked: {
  space: object | null;
  folder: { spaceId: string | null; folderId: string } | null;
  members: object | null;
} = { space: null, folder: null, members: null };

/** How often the Vault was locked. An upload that began before a lock never goes on after it. */
let locks = 0;

/** The state for a Space that just opened: nothing of the one before it stays on screen. */
function opened(s: Pick<VaultState, "activeWorkspaceId">, id: string): Partial<VaultState> {
  asked.folder = null;
  asked.members = null;
  return {
    activeWorkspaceId: id, members: [], membersFailed: false, busy: false, openingSpace: false, loadingFolder: false,
    ...(s.activeWorkspaceId === id ? {} : { entries: [], entriesKey: null, folderFailed: false }),
  };
}

export const useVault = create<VaultState>()(
  persist(
    (set, get) => ({
      status: "locked",
      error: null,
      destroyNeedsCode: false,
      destroyNeedsEmailCode: false,
      engine: defaultEngine(),
      hasIdentity: null,
      workspaces: [],
      ownerUserId: null,
      activeWorkspaceId: null,
      entries: [],
      entriesKey: null,
      openingSpace: false,
      loadingFolder: false,
      uploading: {},
      sending: {},
      members: [],
      membersFailed: false,
      spacesFailed: false,
      folderFailed: false,
      busy: false,
      recoveryKeyOnce: null,
      sink: ipcSink,

      async checkIdentity() {
        try {
          const hasIdentity = await get().engine.hasIdentity();
          set({ hasIdentity, error: null });
        } catch (e) {
          // We genuinely don't know whether an identity exists - do NOT set
          // `false` here. That would route a transient network blip into the
          // first-time Setup flow, and `setup()` unconditionally upserts new
          // identity keys, silently orphaning any real encrypted workspaces.
          // Leave `hasIdentity` as `null` (unknown) and surface `error` so the
          // gate shows a retry banner instead of Setup.
          set({ hasIdentity: null, error: errorMessage(e, "vault.error.couldNotCheckEncryptionStatus") });
        }
      },

      async setup(passphrase) {
        set({ busy: true, error: null });
        try {
          const { recoveryKeyHex } = await get().engine.setup(passphrase);
          set({
            status: "unlocked",
            hasIdentity: true,
            recoveryKeyOnce: recoveryKeyHex,
            busy: false,
            error: null,
          });
        } catch (e) {
          set({ busy: false, error: errorMessage(e, "vault.error.couldNotSetUpEncryption") });
        }
      },

      async unlock(passphrase) {
        set({ status: "unlocking", error: null, busy: true });
        try {
          await get().engine.unlock(passphrase);
          set({ status: "unlocked", hasIdentity: true, busy: false, error: null });
        } catch {
          // The engine throws one opaque error for every failure mode (wrong
          // passphrase, no identity, corrupt record) - surface a single
          // generic message here too, never the engine's own text.
          set({
            status: "locked",
            busy: false,
            error: say("vault.error.incorrectPassphraseOrNoIdentityFound"),
          });
        }
      },

      async unlockWithRecoveryKey(recoveryKey) {
        set({ status: "unlocking", error: null, busy: true });
        try {
          // The spacing and dashes belong to however the key was pasted, not
          // to the key - normalised once here, at the boundary every caller
          // (the unlock gate today) goes through.
          await get().engine.unlockWithRecoveryKey(normalizeRecoveryKey(recoveryKey));
          set({ status: "unlocked", hasIdentity: true, busy: false, error: null });
        } catch (e) {
          // Same opacity rule as `unlock`: one generic sentence, never the
          // engine's own text - except when the build has no recovery path at
          // all, which is a product state the user should be told about.
          const unavailable = e instanceof Error && e.message.includes("recovery unlock unavailable");
          set({
            status: "locked",
            busy: false,
            error: unavailable
              ? say("vault.error.recoveryKeyUnlockIsNotAvailableInThisVersion")
              : say("vault.error.thatRecoveryKeyDidNotUnlockYourVault"),
          });
        }
      },

      async destroyIdentity(proof, totpCode) {
        set({ busy: true, error: null, destroyNeedsCode: false, destroyNeedsEmailCode: false });
        try {
          await get().engine.destroyIdentity(proof, totpCode);
          // The personas key was sealed to the identity that is gone: drop the
          // copy cached on this device too (never throws).
          stopPersonas(); // so nothing running re-persists the key
          await wipePersonasDevice(lastPersonasUser());
          // Everything the old identity described is gone with it: the
          // persisted Spaces list would otherwise point at grants that no
          // longer exist. hasIdentity=false routes the gate to Setup.
          locks += 1;
          set({
            status: "locked",
            hasIdentity: false,
            workspaces: [],
            activeWorkspaceId: null,
            entries: [],
            entriesKey: null,
            uploading: {},
            sending: {},
            members: [],
            recoveryKeyOnce: null,
            busy: false,
            error: null,
          });
          return true;
        } catch (e) {
          set({
            busy: false,
            error: describeDestroyError(e),
            destroyNeedsCode: !destroyWantsEmailCode(e) && destroyWantsCode(e),
            destroyNeedsEmailCode: destroyWantsEmailCode(e),
          });
          return false;
        }
      },

      lock() {
        get().engine.lock();
        locks += 1;
        asked.space = null;
        asked.folder = null;
        asked.members = null;
        set({ status: "locked", entries: [], entriesKey: null, openingSpace: false, loadingFolder: false, uploading: {}, sending: {}, activeWorkspaceId: null, members: [], busy: false, error: null });
      },

      bindOwner(userId) {
        const prev = get().ownerUserId;
        if (prev === userId) return;
        // A different account: nothing the previous one left in memory may
        // survive - not its Space names, not its one-time recovery key, and
        // not its answer to "does an identity exist" (the gate re-asks).
        // An upload of theirs that is still running ends with it.
        if (prev != null) get().lock();
        set(prev == null
          ? { ownerUserId: userId }
          : { ownerUserId: userId, workspaces: [], recoveryKeyOnce: null, hasIdentity: null });
      },

      async createWorkspace(name) {
        const ask = (asked.space = {});
        set({ busy: true, openingSpace: false, error: null });
        const gw = getActiveGlobalWorkspaceId();
        const id = crypto.randomUUID();
        try {
          await get().engine.createWorkspace(id, name);
          // From here on it exists and is the Space the engine works on, so
          // the screen says so at once, whatever becomes of the call below.
          set((s) => ({
            // SECURITY: this account created `id` - it is hard-anchored,
            // selfFounded:true, forever (persisted below via `partialize`).
            // A later `refreshMyWorkspaces()` must never downgrade this.
            workspaces: [...s.workspaces, { id, name, selfFounded: true, shared: false, globalWorkspaceId: gw, stub: false }],
            ...(asked.space === ask ? { ...opened(s, id), busy: true } : {}),
          }));
          // P2e: record the workspace→global-workspace association right
          // after creation - plaintext metadata, not crypto (see
          // `setWorkspaceScope`'s doc comment). This is DISPLAY-ONLY: it
          // never feeds `selfFounded` above.
          if (gw) await get().engine.setWorkspaceScope(id, gw);
          if (asked.space === ask) set({ busy: false });
        } catch (e) {
          // Made, but in no storage workspace: the first upload attaches it.
          set((s) => ({ workspaces: s.workspaces.map((w) => (w.id === id ? { ...w, globalWorkspaceId: null } : w)) }));
          if (asked.space === ask) set({ busy: false });
          if (asked.space) set({ error: errorMessage(e, "vault.error.couldNotCreateSpace") });
        }
      },

      async openWorkspace(id) {
        const ask = (asked.space = {});
        // Another Space's files must not stay on screen while this one opens.
        set({ busy: true, openingSpace: id !== get().activeWorkspaceId, error: null });
        try {
          // SECURITY: `selfFounded` comes ONLY from our own persisted
          // `workspaces` list (client-authored - created via createWorkspace,
          // or merged in as false by refreshMyWorkspaces) - NEVER from
          // the server. Default false (safe) for an id we don't recognize at
          // all: a genuinely-shared workspace we haven't discovered yet via
          // refreshMyWorkspaces should still open as TOFU, not founder.
          const known = get().workspaces.find((w) => w.id === id);
          await get().engine.openWorkspace(id, known?.selfFounded ?? false);
          if (asked.space !== ask) return false;
          set((s) => opened(s, id));
          void get().reconcileWorkspaceName(id);
          return true;
        } catch (e) {
          if (asked.space === ask) set({ busy: false, openingSpace: false, error: errorMessage(e, "vault.error.couldNotOpenSpace") });
          return false;
        }
      },

      /**
       * Both directions, and neither worth an error message:
       *
       *  - the Space has a name -> show it, which is what stops a Space made
       *    on a phone reading as "Space" here.
       *  - the Space has none and this machine holds a real one -> write it
       *    in, so a Space made before names existed acquires one without
       *    anybody retyping anything.
       *
       * Deliberately not awaited by `openWorkspace`: it is housekeeping, and
       * somebody waiting to see their files should not wait on a label.
       */
      async reconcileWorkspaceName(id) {
        try {
          const remote = await get().engine.readWorkspaceName();
          if (get().activeWorkspaceId !== id) return;
          const known = get().workspaces.find((w) => w.id === id);
          if (!known) return;

          if (remote !== null) {
            if (remote === known.name && known.stub !== true) return;
            set((st) => ({
              workspaces: st.workspaces.map((w) => (w.id === id ? { ...w, name: remote, stub: false } : w)),
            }));
            return;
          }

          if (known.stub === true) return;
          await get().engine.renameWorkspace(known.name);
        } catch {
          // A label is not worth an error over a Space that opened.
        }
      },

      async resolveSpaceNames() {
        // Only the placeholders, and only once each: every one costs a grant
        // fetch, a head fetch and a decrypt. Sequential on purpose - this is
        // background work behind a list that already rendered.
        const pending = get().workspaces.filter((w) => w.stub === true);
        for (const w of pending) {
          try {
            const name = await get().engine.readWorkspaceNameById(w.id);
            if (name === null) continue;
            set((st) => ({
              workspaces: st.workspaces.map((x) => (x.id === w.id ? { ...x, name, stub: false } : x)),
            }));
          } catch {
            // Leave the placeholder. A label is not worth an error.
          }
        }
      },

      async renameWorkspace(id, name) {
        set({ busy: true, error: null });
        try {
          // When it does not open, `error` says why, and the Space that is
          // open must not get its name.
          if (get().activeWorkspaceId !== id && !(await get().openWorkspace(id))) return;
          await get().engine.renameWorkspace(name);
          set((st) => ({
            workspaces: st.workspaces.map((w) => (w.id === id ? { ...w, name, stub: false } : w)),
            busy: false,
          }));
        } catch (e) {
          set({ busy: false, error: errorMessage(e, "vault.error.couldNotRenameSpace") });
        }
      },

      async refreshMyWorkspaces() {
        try {
          const mine = await get().engine.listMyWorkspaces();
          set((s) => {
            const known = new Set(s.workspaces.map((w) => w.id));
            // SECURITY: `selfFounded` is ALWAYS `false` here, regardless of
            // the server's `createdByMe` - a discovered entry (one this
            // client did not itself `createWorkspace`) is TOFU, never the
            // hard-anchored founder. `createdByMe`/`globalWorkspaceId` are
            // DISPLAY-ONLY (they drive `shared` + the active-workspace
            // grouping below) - see this module's top-level doc comments and
            // the CRITICAL security invariant in the P2e plan. Do NOT wire
            // `createdByMe` into `selfFounded`.
            const discovered: KnownWorkspace[] = mine
              .filter((m) => !known.has(m.workspaceId))
              .map((m) => ({
                id: m.workspaceId,
                // A placeholder, and marked as one: this machine has never
                // seen the Space's real name. Opening it reads the name the
                // Space itself carries and replaces this.
                name: m.createdByMe ? "Space" : "Shared Space",
                globalWorkspaceId: m.globalWorkspaceId,
                shared: !m.createdByMe,
                selfFounded: false,
                stub: true,
              }));
            return discovered.length > 0 ? { workspaces: [...s.workspaces, ...discovered], spacesFailed: false } : { spacesFailed: false };
          });
          // The list is already on screen; the labels arrive behind it.
          void get().resolveSpaceNames();
        } catch (e) {
          set({ spacesFailed: true, error: errorMessage(e, "vault.error.couldNotCheckForSharedSpaces") });
        }
      },

      mySpacesForActiveWorkspace() {
        const activeId = getActiveGlobalWorkspaceId();
        return get().workspaces.filter(
          (w) => !w.shared && (w.globalWorkspaceId === activeId || w.globalWorkspaceId == null),
        );
      },

      sharedSpaces() {
        return get().workspaces.filter((w) => w.shared);
      },

      async refreshFolder(folderId = "") {
        const spaceId = get().activeWorkspaceId;
        const key = listingKey(spaceId, folderId);
        const ask = (asked.folder = { spaceId, folderId });
        // Re-listing the folder already on screen (after an upload, say)
        // keeps its entries visible; only a different listing starts empty.
        if (key !== get().entriesKey) set({ entries: [], entriesKey: null });
        set({ busy: true, loadingFolder: true, error: null, folderFailed: false });
        try {
          const entries = await get().engine.listFolder(folderId);
          if (asked.folder === ask) set({ entries, entriesKey: key, busy: false, loadingFolder: false });
        } catch (e) {
          if (asked.folder === ask) set({ busy: false, loadingFolder: false, folderFailed: true, error: errorMessage(e, "vault.error.couldNotLoadFolder") });
        }
      },

      async uploadFiles(files, folderId = "", spaceId = get().activeWorkspaceId) {
        // Where the files go is settled here, for all of them. While they are
        // on their way the person may open another Space or folder, switch the
        // storage workspace, or pick more files (which empties a FileList).
        const list = Array.from(files);
        const gw = getActiveGlobalWorkspaceId();
        const key = listingKey(spaceId, folderId);
        const lockedBefore = locks;
        const onScreen = () =>
          locks === lockedBefore && get().activeWorkspaceId === spaceId
          && (asked.folder?.spaceId !== spaceId || asked.folder?.folderId === folderId);
        const send = (name: string, bytes: Uint8Array) => {
          // Also when the Vault is unlocked and the Space open again by now.
          if (locks !== lockedBefore) throw new Error(ENGINE_LOCKED);
          return get().engine.uploadFile(folderId, name, bytes, spaceId);
        };
        const card = (file: UploadingFile | null) => {
          if (locks !== lockedBefore) return;
          set((s) => {
            const uploading = { ...s.uploading };
            if (file) uploading[key] = file;
            else delete uploading[key];
            return { uploading };
          });
        };
        const count = (by: 1 | -1) => {
          // A lock ends the uploads and their count. What is counted now began after it.
          if (locks !== lockedBefore) return;
          set((s) => {
            const { [key]: running = 0, ...others } = s.sending;
            return { sending: running + by > 0 ? { ...others, [key]: running + by } : others };
          });
        };
        if (onScreen()) set({ busy: true, error: null });
        count(1);
        let stored = 0;
        const failed: string[] = [];
        let reason: unknown = null;
        try {
          for (const [i, file] of list.entries()) {
            try {
              card({ name: file.name, index: i + 1, total: list.length });
              // One buffer per file is the floor here, not an oversight: the
              // content-defined chunker (chunkBoundaries, FastCDC) must see the
              // whole file to pick boundaries, and those boundaries are a
              // cross-client dedup contract. Streaming the upload needs a
              // streaming CDC pass in packages/e2ee-core - tracked, not done
              // here (DSK-010). The DOWNLOAD half streams; see downloadEntry.
              const bytes = new Uint8Array(await file.arrayBuffer());
              try {
                await send(file.name, bytes);
              } catch (e) {
                // A Space with no storage workspace cannot take bytes (the API
                // answers 412 `e2ee_scope_required` from chunk-upload-url or
                // commit). Pre-P2e Spaces and Spaces whose workspace was since
                // deleted are in that state; attach this one to the global
                // workspace the upload began in - where the Vault UI already
                // lists it - and retry once. e2ee-client surfaces only the
                // status code in its error text, so the status is what is
                // matched.
                if (!isScopeRequired(e) || !spaceId || !gw) throw e;
                await get().engine.setWorkspaceScope(spaceId, gw);
                set((s) => ({
                  workspaces: s.workspaces.map((w) => (w.id === spaceId ? { ...w, globalWorkspaceId: gw } : w)),
                }));
                await send(file.name, bytes);
              }
              stored++;
            } catch (e) {
              // The lock ended them all. Otherwise the next file has its own chance.
              if (locks !== lockedBefore) throw e;
              failed.push(file.name);
              reason ??= e;
            }
          }
          // The progress card stays until the re-listed folder shows the file.
          if (stored > 0 && onScreen()) await get().refreshFolder(folderId);
          if (stored > 0) {
            toast.success(t("common.status.uploaded"), {
              description: list.length === 1 ? list[0].name : t("common.label.filecountFiles", { fileCount: stored }),
            });
          }
          if (failed.length > 0) throw reason;
          card(null);
        } catch (e) {
          if (locks !== lockedBefore) {
            // The lock ended it, whatever the file on its way failed with.
            toast.error(t("common.error.uploadFailed"), {
              description: t("vault.error.lockedBeforeEveryFileWasUploaded", { count: list.length - stored }),
              duration: 10_000,
            });
            return;
          }
          const said = lastSaid;
          const message = errorMessage(e, "vault.error.couldNotUploadFile");
          card(null);
          // Another folder's screen is not the place for it: the toast tells,
          // and `error` still holds what it held.
          if (onScreen()) set({ busy: false, error: message });
          else lastSaid = said;
          if (list.length === 1) toast.error(t("common.error.uploadFailed"), { description: ownText(message) });
          else {
            toast.error(t("files.error.fileCouldNotBeUploaded", { count: failed.length }), {
              description: `${failed.slice(0, 3).join(", ")}${failed.length > 3 ? ", …" : ""}: ${ownText(message)}`,
            });
          }
        } finally {
          count(-1);
        }
      },

      async downloadEntry(entryId, name, folderId = "") {
        // The save dialog now comes BEFORE decryption, the opposite of the
        // order this used to run in: the sink needs its destination before a
        // chunk can be written, and that removes the window in which the whole
        // plaintext sat in two heaps while the dialog was on screen. `busy`
        // still goes up only for the decrypt, never for the dialog - the
        // dialog is the user's time, so the grid stays interactive. Another
        // Space may be open by the time it is answered: this is the one meant.
        const spaceId = get().activeWorkspaceId;
        set({ error: null });
        let sinkId: string | null = null;
        try {
          const opened = await get().sink.open(name);
          // A cancelled dialog is neither a success nor an error: the user
          // changed their mind.
          if (!opened.ok || !opened.id) return;
          sinkId = opened.id;
          set({ busy: true });
          // Each decrypted chunk goes straight to the file, in manifest order.
          // Neither process ever holds the whole plaintext (DSK-010).
          await get().engine.downloadFileToSink(folderId, entryId, async (bytes, index) => {
            await get().sink.write(sinkId!, bytes, index);
          }, spaceId);
          const { path } = await get().sink.close(sinkId);
          sinkId = null;
          set({ busy: false });
          toast.success(t("vault.status.saved"), { description: path ? t("common.description.savedToPath", { path }) : autoDir(name) });
        } catch (e) {
          // Main removes the partial file on abort, so a failure part-way
          // through never leaves a truncated plaintext that looks complete.
          if (sinkId) await get().sink.abort(sinkId).catch(() => {});
          const message = errorMessage(e, "vault.error.couldNotDownloadFile");
          set({ busy: false, error: message });
          toast.error(t("common.error.downloadFailed"), { description: ownText(message) });
        }
      },

      async refreshMembers() {
        const ask = (asked.members = {});
        set({ busy: true, error: null });
        try {
          const members = await get().engine.listMembers();
          if (asked.members === ask) set({ members, membersFailed: false, busy: false });
        } catch (e) {
          if (asked.members === ask) set({ busy: false, membersFailed: true, error: errorMessage(e, "vault.error.couldNotLoadMembers") });
        }
      },

      async inviteMember(email) {
        set({ busy: true, error: null });
        try {
          await get().engine.inviteMember(email);
          await get().refreshMembers();
          set({ busy: false });
          toast.success(t("common.status.invited"), { description: ltrDir(email) });
        } catch (e) {
          // The engine's directory-lookup failure is worded for a developer
          // ("that user has no E2EE identity"); surface a friendly,
          // user-facing message instead of leaking that phrasing verbatim.
          const message =
            e instanceof Error && e.message.includes("no E2EE identity")
              ? say("vault.label.thatUserHasnTSetUpEncryptionYet")
              : errorMessage(e, "vault.error.couldNotInviteThatUser");
          set({ busy: false, error: message });
          toast.error(t("vault.error.inviteFailed"), { description: ownText(message) });
        }
      },

      async revokeMember(userId, ed25519Pub) {
        set({ busy: true, error: null });
        try {
          await get().engine.revokeMember(userId, ed25519Pub);
          await get().refreshMembers();
          set({ busy: false });
          toast.success(t("vault.label.accessRevoked"));
        } catch (e) {
          const message = errorMessage(e, "vault.error.couldNotRevokeThatMember");
          set({ busy: false, error: message });
          toast.error(t("common.error.revokeFailed"), { description: ownText(message) });
        }
      },

      dismissRecoveryKey() {
        set({ recoveryKeyOnce: null });
      },

      __setEngine(engine) {
        set({ engine });
      },

      __setSink(sink) {
        set({ sink });
      },
    }),
    {
      name: "dosya_vault",
      // The KEK/Session/private keys/recovery key live in memory ONLY -
      // never write them (or the engine instance itself) to localStorage.
      // Persist ONLY the non-secret workspace id+name+selfFounded+
      // globalWorkspaceId+shared hints (selfFounded is itself the
      // client-authored anchor `openWorkspace` relies on - see its doc
      // comment above - so it MUST persist here; globalWorkspaceId/shared
      // are P2e's DISPLAY-ONLY grouping hints, equally non-secret - plain
      // ids, no key material). `members` is likewise in-memory only (cleared
      // on lock/workspace switch) and deliberately excluded: this is an
      // ALLOWLIST, so it drops anything not named here regardless.
      // `ownerUserId` is the account the list belongs to - an id, not a secret.
      partialize: (state) => ({ workspaces: state.workspaces, ownerUserId: state.ownerUserId }),
    },
  ),
);

// Logout and 401-detected expiry tear the account down (session-reset.ts).
// The Vault session is per-account memory, so it goes with it - including a
// recovery key still waiting to be dismissed, which must never outlive the
// account that generated it.
if (typeof window !== "undefined") {
  window.addEventListener(SESSION_RESET_EVENT, () => {
    useVault.getState().lock();
    // The next account re-asks whether an identity exists; answering from the
    // previous account's result would paint its card for a frame.
    useVault.setState({ recoveryKeyOnce: null, hasIdentity: null });
  });
}

// A sentence the store wrote itself follows a language switch; one that has
// since been replaced or cleared, or came from the server, is left alone.
onLocaleChange(() => {
  const said = lastSaid;
  if (!said || useVault.getState().error !== said.text) return;
  useVault.setState({ error: say(said.key) });
});
