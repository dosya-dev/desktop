/**
 * What is in the folders a listing leaves out because they are locked.
 *
 * The server names the topmost locked folders and nothing in them. Once a full
 * listing has passed, the stored listing knows no more either, and a synced
 * file in such a folder would read as deleted. Opened again, the folder comes
 * back with the next changes, but its files do not: they did not change. So
 * what was listed in a locked folder is remembered until a full listing has
 * shown it open.
 *
 * Everything goes by folder id: a download-only pair has no folder rows, and
 * its files may lie under a name the folder had before.
 */
type ListedFolders = ReadonlyMap<string, { parent_id: string | null }>;

export class WithheldFolders {
  /** The locked folders, as the server names them. */
  private top = new Set<string>();
  /** Every folder that was listed in one of them, itself included, with the folder it is in. */
  private inside = new Map<string, string | null>();
  /**
   * Folders of synced files that were not listed when a locked folder turned
   * up that never was: they may be in it. An index that an older version wrote
   * has nothing else to go by.
   */
  private unsure = new Set<string>();
  private readonly rootFolderId: string | null;

  constructor(rootFolderId: string | null, saved: string | undefined) {
    this.rootFolderId = rootFolderId;
    try {
      const { top, inside, unsure } = JSON.parse(saved ?? "null");
      if (![top, inside, unsure].every(Array.isArray)) return;
      this.inside = new Map(inside);
      this.unsure = new Set(unsure);
      this.top = new Set(top);
    } catch { /* the same as nothing remembered */ }
  }

  save(): string {
    return JSON.stringify({ top: [...this.top], inside: [...this.inside], unsure: [...this.unsure] });
  }

  /** The topmost ones, those included that no full listing has shown open yet. */
  ids(): ReadonlySet<string> {
    return this.top;
  }

  /** Whether what is in this folder is left out because of a lock. */
  has(folderId: string | null): boolean {
    if (this.top.size === 0) return false;
    if (this.rootFolderId !== null && this.top.has(this.rootFolderId)) return true;
    return folderId !== null && (this.top.has(folderId) || this.inside.has(folderId) || this.unsure.has(folderId));
  }

  /**
   * A listing named these as locked. `listed` still has the folders as they
   * were before it. Returns whether there is something new to save.
   */
  note(ids: ReadonlySet<string>, listed: ListedFolders, foldersOfSyncedFiles: () => Iterable<string | null>): boolean {
    let news = false;
    let unknown = false;
    for (const id of ids) {
      if (this.top.has(id)) continue;
      if (!listed.has(id) && !this.inside.has(id)) unknown = true;
      this.top.add(id);
      news = true;
    }
    if (ids.size > 0 && [...this.top].some((id) => id === this.rootFolderId || listed.has(id))) {
      for (const [id, folder] of listed) {
        if (this.inside.get(id) === folder.parent_id || !this.liesIn(id, this.top, listed)) continue;
        this.inside.set(id, folder.parent_id);
        news = true;
      }
    }
    if (unknown) {
      for (const id of foldersOfSyncedFiles()) {
        if (!id || id === this.rootFolderId || listed.has(id) || this.inside.has(id) || this.unsure.has(id)) continue;
        this.unsure.add(id);
        news = true;
      }
    }
    return news;
  }

  /** A full listing has finished: `listed` is all that is open now, `ids` what is locked. */
  settle(ids: ReadonlySet<string>, listed: ListedFolders): void {
    this.inside = new Map([...this.inside].filter(([id]) => !listed.has(id) && this.liesIn(id, ids, listed)));
    this.unsure = new Set(ids.size === 0 ? [] : [...this.unsure].filter((id) => !listed.has(id)));
    this.top = new Set(ids);
  }

  /**
   * Whether one of them, or a folder that was in one, is open now. What is in
   * it has to be listed anew: it did not change, so the changes leave it out.
   */
  opened(ids: ReadonlySet<string>, listed: Iterable<{ id: string }>): boolean {
    if (this.top.size === 0) return false;
    for (const id of this.top) if (!ids.has(id)) return true;
    for (const { id } of listed) if (this.has(id)) return true;
    return false;
  }

  /** Whether a folder is one of these, or lies in one. */
  private liesIn(id: string, top: ReadonlySet<string>, listed: ListedFolders): boolean {
    if (this.rootFolderId !== null && top.has(this.rootFolderId)) return true;
    const passed = new Set<string>();
    for (let at: string | null | undefined = id; at && !passed.has(at);) {
      if (top.has(at)) return true;
      passed.add(at);
      const folder = listed.get(at);
      at = folder ? folder.parent_id : this.inside.get(at);
    }
    return false;
  }
}
