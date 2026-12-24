// apps/desktop/src/renderer/lib/text-drafts.ts
//
// Unsaved editor text kept in localStorage, so a crash or a forced quit does
// not lose an edit. Saving is explicit (every save is a new version), which is
// exactly why the in-between text needs somewhere to live.
//
// Keyed by workspace, file and the version the edit started from: a draft
// written against v3 is about v3's text. It names the person who wrote it,
// because the next one at this computer may be somebody else. One that names
// nobody (from an earlier release, or written while it was not known who is
// signed in) is offered to whoever opens the file. Storage can be missing,
// full or throw (private mode, cleared site data), so every access is guarded
// and a failure simply means "no draft".
//
// Framework-free with no "@/" imports, so it runs under `node --test`
// (text-drafts.test.ts). The web app's copy is the same file.

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

export interface DraftFile { workspaceId: string; fileId: string }
/** `place` 2 and up lies beside the first draft of the same version. */
export interface DraftRef extends DraftFile { version: number; place?: number }
export interface Draft { text: string; savedAt: number; by?: string }
/** Where a draft lies and what it says there, word for word. */
export interface DraftEntry extends DraftRef { raw: string }
export type StoredDraft = Draft & DraftEntry;

const PREFIX = "dosya_text_draft:";
/** So many texts of one version lie side by side; after that the oldest one makes room. */
const MAX_PLACES = 5;

/** The browser's storage, or null where even asking for it throws. */
export function draftStorage(): DraftStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function draftKey(ref: DraftRef): string {
  const place = ref.place && ref.place > 1 ? `:${ref.place}` : "";
  return `${PREFIX}${ref.workspaceId}:${ref.fileId}:v${ref.version}${place}`;
}

function draftKeys(storage: DraftStorage, prefix = PREFIX): string[] {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i);
    if (k?.startsWith(prefix)) keys.push(k);
  }
  return keys;
}

function parseDraft(raw: string | null): Draft | null {
  if (!raw) return null;
  try {
    const d = JSON.parse(raw) as Partial<Draft> | null;
    if (typeof d?.text !== "string" || typeof d.savedAt !== "number") return null;
    return { text: d.text, savedAt: d.savedAt, ...(typeof d.by === "string" ? { by: d.by } : {}) };
  } catch {
    return null;
  }
}

/** Every readable draft of one file, whatever version it was written against. */
function draftsOf(storage: DraftStorage, file: DraftFile): StoredDraft[] {
  const prefix = `${PREFIX}${file.workspaceId}:${file.fileId}:v`;
  return draftKeys(storage, prefix).flatMap((key) => {
    const raw = storage.getItem(key);
    const draft = parseDraft(raw);
    const [version, place] = key.slice(prefix.length).split(":").map(Number);
    if (!raw || !draft || !Number.isInteger(version)) return [];
    return [{ ...draft, workspaceId: file.workspaceId, fileId: file.fileId, version, place, raw }];
  });
}

/** What was written, or null when it did not fit or may not be: the edit is still in the editor. */
export function saveDraft(storage: DraftStorage, ref: DraftRef, text: string, now: number, by?: string | null): string | null {
  const raw = JSON.stringify({ text, savedAt: now, ...(by ? { by } : {}) });
  try {
    storage.setItem(draftKey(ref), raw);
    return raw;
  } catch {
    return null;
  }
}

/** Takes a draft out, unless something else has been written in its place since. */
export function removeDraft(storage: DraftStorage | null, draft: DraftEntry): void {
  try {
    const key = draftKey(draft);
    if (storage?.getItem(key) === draft.raw) storage.removeItem(key);
  } catch { /* nothing to remove if storage is unavailable */ }
}

/**
 * The draft worth offering when the file opens: this person's latest that says
 * something else than the file does. One written against an older version
 * counts too, its text is just as unsaved; whoever restores it has to save
 * it as a conflict (see the editor page). A draft that says what the file says
 * was saved after all, and goes.
 */
export function draftToOffer(
  storage: DraftStorage | null,
  ref: DraftRef,
  file: { text: string; updatedAtSec: number },
  by: string | null,
): StoredDraft | null {
  if (!storage) return null;
  try {
    const found: StoredDraft[] = [];
    for (const draft of draftsOf(storage, ref)) {
      if (draft.by !== undefined && draft.by !== by) continue;
      if (draft.text === file.text) removeDraft(storage, draft);
      // Without version numbers only the clock can say whether the file
      // changed after the draft was written (`updatedAtSec` is the API's seconds).
      else if (draft.version || ref.version || draft.savedAt > file.updatedAtSec * 1000) found.push(draft);
    }
    found.sort((a, b) => b.version - a.version || b.savedAt - a.savedAt);
    return found[0] ?? null;
  } catch {
    return null;
  }
}

/** Somebody signed in: what another person left unsaved here is not theirs to find. */
export function dropDraftsOfOthers(storage: DraftStorage | null, userId: string): void {
  if (!storage) return;
  try {
    for (const key of draftKeys(storage)) {
      const by = parseDraft(storage.getItem(key))?.by;
      if (by !== undefined && by !== userId) storage.removeItem(key);
    }
  } catch { /* nothing to drop if storage is unavailable */ }
}

/** A deliberate sign-out leaves nobody's text behind. */
export function clearAllDrafts(storage: DraftStorage | null): void {
  if (!storage) return;
  try {
    for (const key of draftKeys(storage)) storage.removeItem(key);
  } catch { /* nothing to clear if storage is unavailable */ }
}

/**
 * The desktop app empties the whole storage when a session ends. Takes note of
 * what is not saved; the returned function puts it back. The window that asks
 * may still belong to the last person, so a draft that names somebody else is
 * kept as it is: it is offered to nobody but them, and goes when another
 * person signs in. One that names nobody is taken for `by`'s, and says so from
 * then on: earlier releases left none behind when somebody else's session ended.
 */
export function holdDrafts(storage: DraftStorage | null, by: string): () => void {
  if (!storage) return () => {};
  const held: { key: string; raw: string; value: string }[] = [];
  try {
    for (const key of draftKeys(storage)) {
      const raw = storage.getItem(key);
      const draft = parseDraft(raw);
      if (raw && draft) held.push({ key, raw, value: draft.by === undefined ? JSON.stringify({ ...draft, by }) : raw });
    }
  } catch { /* nothing to keep if storage is unavailable */ }
  return () => {
    for (const { key, raw, value } of held) {
      try {
        // Anything else that is there by now was typed during the wipe, so it is newer.
        const there = storage.getItem(key);
        if (there === null || there === raw) storage.setItem(key, value);
      } catch { /* the next one may still fit */ }
    }
  };
}

export interface EditorDraft {
  /** There is unsaved text. */
  keep(version: number, text: string, now: number, by: string | null): void;
  /** It was saved, copied or given up. */
  drop(): void;
  /** The text is back to what was saved. Undoing a Restore does not give that draft up. */
  takenBack(): void;
  /** Restore: from here on the open text is that draft, and what is made of it. */
  goOnWith(draft: StoredDraft, now: number): void;
}

/**
 * Where one open editor keeps its text: under the version's own key, or beside
 * it when another text lies there already (the draft on offer, a second tab).
 * It touches only what it wrote itself, so a text leaves the storage because
 * it was saved or given up, never because somebody typed on.
 *
 * A Restore can be undone and redone, so the restored draft and what was typed
 * before it both stay as they are, and the work goes on beside them. A save
 * takes out the ones it holds.
 */
export function createEditorDraft(storage: DraftStorage | null, file: DraftFile): EditorDraft {
  type Kept = { entry: DraftEntry; text: string };
  let own: Kept | null = null;
  let before: Kept | null = null;
  let restored: Kept | null = null;
  /** The open text came out of `restored`: not undone, or redone since. */
  let fromRestored = false;
  // Whose text this is stays so, also when their session ends or another
  // person's begins while the editor is open.
  let author: string | null = null;

  const lies = (s: DraftStorage, kept: Kept) => s.getItem(draftKey(kept.entry)) === kept.entry.raw;
  const remove = (kept: Kept | null) => { if (kept) removeDraft(storage, kept.entry); };

  /** A free place, or else the one whose text is the oldest. */
  const freePlace = (s: DraftStorage, version: number): DraftEntry => {
    let oldest = { place: 1, savedAt: Infinity };
    for (let place = 1; place <= MAX_PLACES; place++) {
      const raw = s.getItem(draftKey({ ...file, version, place }));
      if (raw === null) return { ...file, version, place, raw: "" };
      const savedAt = parseDraft(raw)?.savedAt ?? -Infinity; // unreadable: no loss
      if (savedAt < oldest.savedAt) oldest = { place, savedAt };
    }
    return { ...file, version, place: oldest.place, raw: "" };
  };

  return {
    keep(version, text, now, by) {
      author ??= by;
      if (!storage) return;
      try {
        if (restored && text === restored.text && lies(storage, restored)) {
          // Restored just now, or redone: it lies there already.
          if (fromRestored) remove(own);
          else before = own ?? before;
          own = null;
          fromRestored = true;
          return;
        }
        if (fromRestored && before && text === before.text) {
          // The Restore was undone.
          remove(own);
          own = before;
          before = null;
          fromRestored = false;
        }
        const there = own && storage.getItem(draftKey(own.entry));
        if (!own || (there !== null && there !== own.entry.raw)) own = { entry: freePlace(storage, version), text };
        const raw = saveDraft(storage, own.entry, text, now, author);
        if (raw) own = { entry: { ...own.entry, raw }, text };
      } catch { /* unavailable: the edit is still in the editor */ }
    },
    drop() {
      remove(own);
      remove(before);
      if (fromRestored) remove(restored);
      own = before = restored = null;
      fromRestored = false;
    },
    takenBack() {
      remove(own);
      remove(before);
      own = before = null;
      fromRestored = false; // the restored one is left where it lies
    },
    goOnWith(draft, now) {
      before = own;
      own = null;
      fromRestored = true;
      restored = { entry: { ...draft }, text: draft.text };
      try {
        // Written anew, so that the tab it came from no longer takes it for its own.
        if (storage && lies(storage, restored)) {
          const raw = saveDraft(storage, draft, draft.text, Math.max(now, draft.savedAt + 1), draft.by);
          if (raw) restored.entry.raw = raw;
        }
      } catch { /* unavailable: the text is in the editor */ }
    },
  };
}
