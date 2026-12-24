/**
 * What a pair knows about the folders around its protected files, to tell a
 * renamed folder from a protected file that was put into another one.
 *
 * The names alone do not tell: both read `old/.vscode` to `work/.vscode`. What
 * tells them apart is the folder around the place. It is the same one on the
 * server, or it was not there in the pass before, so that nothing in it is
 * trusted yet. Every other move is refused. Mirrors the CLI's
 * sensitive-renames.ts and sensitive-edits.ts.
 */
import { indexPathKey, type SyncIndex } from "./index-db";
import type { ListedFile, SqliteRemoteStore } from "./remote-store";
import { sensitiveTail } from "./sensitive-path";
import type { SyncFileRecord } from "./types";

/**
 * How long a folder counts as new. The upload of a renamed folder and the
 * deletion of the old one can reach this computer in different passes.
 */
const NEW_FOR_MS = 7 * 24 * 60 * 60 * 1000;
/** Most places looked at for one renamed folder, and most of its files looked for in each. */
const MAX_PLACES = 50;
const MAX_SAMPLES = 20;
/** Most entries of a kind that are kept over a restart. */
const MAX_KEPT = 2000;

interface Kept {
  /** Folders with a refused file in them that were new here: id, and since when. */
  folders: Record<string, number>;
  /**
   * The folder that was last at a path, where the folder rows of the index do
   * not say it: one that was renamed while a file in it could not follow yet,
   * or one that took the name of another.
   */
  was: Record<string, string>;
  /** Edits that were not sent: file id, and the MD5 of the edit. */
  held: Record<string, string>;
}

type Listing = Pick<SqliteRemoteStore, "folders" | "folderPaths" | "maxChangeSeq" | "relPathsUnderKey" | "iterFiles" | "filesAtKey">;

const headOf = (path: string, n: number): string => path.split("/").slice(0, -n).join("/");
const tailOf = (path: string, n: number): string => path.split("/").slice(-n).join("/").normalize("NFC");

export class ProtectedFolders {
  private readonly fresh = new Map<string, number>();
  private readonly renamed = new Map<string, string>();
  private seq = -1;
  private kept: Kept | null = null;

  constructor(private readonly index: SyncIndex, private readonly pairId: string, private readonly rootId: string | null) {}

  static key(pairId: string): string {
    return `protected-folders:${pairId}`;
  }

  /** Read which folders are new or have another path. Before a pass writes anything: it fills the new ones. */
  look(listing: Listing | null | undefined): void {
    const seq = listing?.maxChangeSeq?.() ?? 0;
    if (!listing || seq === this.seq || seq === 0) return;
    this.seq = seq;
    this.renamed.clear();
    let changed = false;
    let rows: Set<string> | undefined;
    for (const { remoteId, oldPath } of this.index.changedFolders(this.pairId)) {
      const path = listing.folderPaths().get(remoteId);
      // The row of a renamed folder stays at its old path. Another folder that
      // takes that name is not the renamed one.
      const known = path ? this.read().was[path] ?? this.index.getFolder(this.pairId, path)?.remoteId : undefined;
      if (path && known !== undefined && known !== remoteId) {
        this.read().was[path] = remoteId;
        changed = true;
      }
      if (oldPath !== null) this.renamed.set(oldPath, remoteId);
      // One that has a row, or files that are in sync here, was made here or is known.
      else if (path && !this.fresh.has(remoteId) && !(rows ??= this.index.folderIds(this.pairId)).has(remoteId)
        && !this.index.hasFilesUnder(this.pairId, path)) this.fresh.set(remoteId, Date.now());
    }
    if (changed) this.write();
  }

  /** The folder around the protected place of a listed file: its id, and its path. */
  private around(listing: Listing, file: Pick<ListedFile, "folderId" | "relPath">): { id: string | null; path: string; depth: number } | null {
    const tail = file.relPath === null ? null : sensitiveTail(file.relPath);
    if (!tail) return null;
    let id = file.folderId;
    for (let up = tail.length - 1; up > 0; up--) {
      if (id === null || id === this.rootId) return null;
      id = listing.folders.get(id)?.parent_id ?? null;
    }
    return { id, path: headOf(file.relPath!, tail.length), depth: tail.length };
  }

  /** Whether the folder around the file at `from` is the one around `file` now, or that one is new here. */
  sameFolder(listing: Listing | null | undefined, from: string, file: Pick<ListedFile, "folderId" | "relPath">): boolean {
    const at = listing ? this.around(listing, file) : null;
    if (!at) return false;
    const old = headOf(from, at.depth);
    if (at.id === this.rootId || at.id === null) return at.id === this.rootId && old === "";
    if (this.isNew(at.id)) return true;
    const before = this.renamed.get(old) ?? this.read().was[old] ?? this.index.getFolder(this.pairId, old)?.remoteId;
    return old !== "" && before === at.id;
  }

  /** The path of the folder around a listed file when it is new here, or null. */
  newPlace(listing: Listing, file: Pick<ListedFile, "folderId" | "relPath">): string | null {
    const at = this.around(listing, file);
    return at?.id && at.id !== this.rootId && this.isNew(at.id) ? at.path : null;
  }

  private isNew(id: string): boolean {
    const since = this.fresh.get(id) ?? this.read().folders[id];
    return since !== undefined && Date.now() - since < NEW_FOR_MS;
  }

  /** A file in this folder was refused: that the folder is new has to outlast this pass. */
  keepPlace(listing: Listing | null | undefined, file: Pick<ListedFile, "folderId" | "relPath">): void {
    const id = listing ? this.around(listing, file)?.id : null;
    if (!id || !this.isNew(id) || this.read().folders[id] !== undefined) return;
    this.read().folders[id] = this.fresh.get(id)!;
    this.write();
  }

  /** A file that may follow its folder could not. The next pass must still know that it may. */
  keepMove(listing: Listing | null | undefined, from: string, file: Pick<ListedFile, "folderId" | "relPath">): void {
    const at = listing ? this.around(listing, file) : null;
    const old = at ? headOf(from, at.depth) : "";
    if (!at?.id || old === "" || this.read().was[old] !== undefined) return;
    this.read().was[old] = at.id;
    this.write();
  }

  heldEdit(fileId: string): string | undefined {
    return this.read().held[fileId];
  }

  /** Remember an edit that was not sent, or forget it. Saved again with the same bytes, it is no newer edit. */
  holdEdit(fileId: string, md5: string | undefined): void {
    if (this.read().held[fileId] === md5) return;
    if (md5 === undefined) delete this.read().held[fileId];
    else this.read().held[fileId] = md5;
    this.write();
  }

  private read(): Kept {
    if (this.kept) return this.kept;
    let stored: Partial<Kept> = {};
    try { stored = JSON.parse(this.index.getMeta(ProtectedFolders.key(this.pairId)) ?? "{}"); } catch { /* unreadable: nothing counts as new */ }
    const own = <T>(value: Record<string, T> | undefined): Record<string, T> => Object.assign(Object.create(null), value);
    return (this.kept = { folders: own(stored.folders), was: own(stored.was), held: own(stored.held) });
  }

  private write(): void {
    const kept = this.read();
    for (const [id, since] of Object.entries(kept.folders)) if (Date.now() - since >= NEW_FOR_MS) delete kept.folders[id];
    for (const [path, id] of Object.entries(kept.was)) {
      const row = this.index.getFolder(this.pairId, path)?.remoteId;
      if (row === id || (row === undefined && !this.index.hasFilesUnder(this.pairId, path))) delete kept.was[path];
    }
    for (const part of [kept.folders, kept.was, kept.held]) for (const key of Object.keys(part).slice(0, -MAX_KEPT)) delete part[key];
    this.index.setMeta(ProtectedFolders.key(this.pairId), JSON.stringify(kept));
  }
}

/**
 * Refused files in new folders, to be found by their names from the protected
 * one on. Made once per pass: hundreds of files can share one name.
 */
export class Arrivals {
  private readonly byTail = new Map<string, ListedFile[]>();
  private readonly byPath = new Map<string, ListedFile>();
  private readonly places = new Map<ListedFile, string>();
  private readonly lengths: number[];
  /** For a deleted folder: where it went, the best guess first. */
  private readonly goals = new Map<string, string[]>();
  private readonly emptied = new Map<string, boolean>();

  constructor(private readonly listing: Listing, folders: ProtectedFolders, files: ListedFile[]) {
    // Two vaults can hold the same plugin: the one uploaded last is the renamed one.
    for (const f of [...files].sort((a, b) => b.updatedAt - a.updatedAt)) {
      const place = folders.newPlace(listing, f);
      if (place === null) continue;
      this.places.set(f, place);
      this.byPath.set(f.relPath!.normalize("NFC"), f);
      const tail = sensitiveTail(f.relPath!)!.join("/");
      const list = this.byTail.get(tail);
      if (list) list.push(f);
      else this.byTail.set(tail, [f]);
    }
    this.lengths = [...new Set([...this.byTail.keys()].map((tail) => tail.split("/").length))].sort((a, b) => b - a);
  }

  get size(): number {
    return this.places.size;
  }

  get sizes(): Set<number> {
    return new Set([...this.places.keys()].map((f) => f.sizeBytes));
  }

  files(): ListedFile[] {
    return [...this.places.keys()];
  }

  placeOf(file: ListedFile): string {
    return this.places.get(file) ?? "";
  }

  /** The arrivals `path` can have become, and the folder it was in. */
  for(path: string): { list: ListedFile[]; tail: string; old: string } | null {
    for (const n of this.lengths) {
      const tail = tailOf(path, n);
      const list = this.byTail.get(tail);
      if (list && list.length > 0) return { list, tail, old: headOf(path, n) };
    }
    return null;
  }

  /** It belongs to a file here now. */
  take(file: ListedFile): void {
    const list = this.byTail.get(sensitiveTail(file.relPath!)!.join("/"));
    const at = list?.indexOf(file) ?? -1;
    if (at !== -1) list!.splice(at, 1);
    this.places.delete(file);
    this.byPath.delete(file.relPath!.normalize("NFC"));
  }

  /**
   * What the file became, the likeliest first: in the new folder that has
   * most of the old one's other files, at the same place and of the same size.
   * Folders that fit equally well all count, the one uploaded last first.
   */
  goalsOf(found: { list: ListedFile[]; tail: string; old: string }, stillHere: (dir: string) => SyncFileRecord[]): ListedFile[] {
    const { list, tail, old } = found;
    let places = this.goals.get(old);
    if (!places) {
      places = list.slice(0, MAX_PLACES).map((f) => this.placeOf(f));
      if (places.length > 1 && old !== "") {
        const samples = stillHere(old).slice(0, MAX_SAMPLES);
        const scores = places.map((place) => samples.filter((r) =>
          this.listing.filesAtKey(indexPathKey(`${place}/${r.localPath.slice(old.length + 1)}`)).some((f) => f.sizeBytes === r.localSizeBytes)).length);
        const best = Math.max(...scores);
        places = places.filter((_, i) => scores[i] === best);
      }
      this.goals.set(old, places);
    }
    return places.flatMap((place) => this.byPath.get(`${place}/${tail}`.normalize("NFC")) ?? []);
  }

  /** Whether nothing is left of the folder `old` on the server, apart from `place`. */
  isGone(old: string, place: string): boolean {
    const known = this.emptied.get(old);
    if (known !== undefined) return known;
    const inPlace = `${indexPathKey(place)}/`;
    let gone = true;
    const paths = old === ""
      ? (function* (listing) { for (const f of listing.iterFiles()) if (f.relPath) yield f.relPath; })(this.listing)
      : this.listing.relPathsUnderKey(indexPathKey(old));
    for (const path of paths) if (!indexPathKey(path).startsWith(inPlace)) { gone = false; break; }
    this.emptied.set(old, gone);
    return gone;
  }
}
