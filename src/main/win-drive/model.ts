/**
 * The dosya drive's data model, pure so it is tested without Windows.
 *
 * Layout under the drive root:
 *   <root>\<workspace name>\<folders and files as in dosya>
 *
 * Every placeholder carries an identity (cfapi stores up to 4 KB per item and
 * hands it back on every callback), so a callback never has to map a path to
 * a dosya id: the identity says which workspace, folder or file it is.
 */

// node --test loads this without a bundler: explicit .ts.
import { windowsUnsafeSegment } from "../sync/ignore-rules.ts";

export type Identity =
  | { kind: "root" }
  | { kind: "workspace"; w: string }
  | { kind: "folder"; w: string; d: string }
  | { kind: "file"; w: string; f: string; v: number; s: number };

export function encodeIdentity(id: Exclude<Identity, { kind: "root" }>): string {
  switch (id.kind) {
    case "workspace": return JSON.stringify({ w: id.w });
    case "folder": return JSON.stringify({ w: id.w, d: id.d });
    case "file": return JSON.stringify({ w: id.w, f: id.f, v: id.v, s: id.s });
  }
}

/** The drive root has no identity of its own; anything unreadable is null. */
export function decodeIdentity(raw: string | undefined | null): Identity | null {
  if (!raw) return { kind: "root" };
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!o || typeof o !== "object" || typeof o.w !== "string" || !o.w) return null;
  if (typeof o.f === "string" && o.f) {
    return { kind: "file", w: o.w, f: o.f, v: Number(o.v) || 0, s: Number(o.s) || 0 };
  }
  if (typeof o.d === "string" && o.d) return { kind: "folder", w: o.w, d: o.d };
  return { kind: "workspace", w: o.w };
}

/** The folder id a listing or create under this directory uses (null = workspace root). */
export function parentFolderOf(id: Identity): { w: string; folderId: string | null } | null {
  if (id.kind === "workspace") return { w: id.w, folderId: null };
  if (id.kind === "folder") return { w: id.w, folderId: id.d };
  return null;
}

export interface RemoteWorkspace {
  id: string;
  name: string;
  e2ee_mode?: number | null;
}

export interface RemoteFolder {
  id: string;
  name: string;
}

export interface RemoteFile {
  id: string;
  name: string;
  size_bytes: number;
  current_version: number;
  updated_at: number;
  source_modified_at?: number | null;
}

export interface PlaceholderEntry {
  name: string;
  identity: string;
  isDirectory: boolean;
  size: number;
  mtimeMs: number;
}

export interface Planned {
  entries: PlaceholderEntry[];
  /** Left out, with why: shown in the drive's status, never silently lost. */
  skipped: { name: string; reason: string }[];
}

/** Server times are unix seconds; placeholders want ms. */
function toMs(sec: number | null | undefined): number {
  return sec && Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0;
}

/**
 * Names Windows can hold, at most one per case-insensitive name. The first
 * one wins: folders before files, then in the server's order, so the same
 * listing always gives the same drive.
 */
function admit(name: string, taken: Set<string>, skipped: Planned["skipped"]): boolean {
  const unsafe = windowsUnsafeSegment(name, "win32");
  if (unsafe) {
    skipped.push({ name, reason: unsafe });
    return false;
  }
  const key = name.toLocaleLowerCase("en-US");
  if (taken.has(key)) {
    skipped.push({ name, reason: "another item has the same name with different capitals" });
    return false;
  }
  taken.add(key);
  return true;
}

/** The drive root: one folder per workspace that can be shown in plain text. */
export function planWorkspaces(workspaces: readonly RemoteWorkspace[]): Planned {
  const out: Planned = { entries: [], skipped: [] };
  const taken = new Set<string>();
  for (const w of workspaces) {
    // End-to-end encrypted workspaces are never decrypted onto disk by the drive.
    if (w.e2ee_mode) {
      out.skipped.push({ name: w.name, reason: "end-to-end encrypted workspace" });
      continue;
    }
    let name = w.name.trim();
    // Two workspaces with one name both get a folder: "Team", "Team (2)".
    if (taken.has(name.toLocaleLowerCase("en-US")) || windowsUnsafeSegment(name, "win32")) {
      const base = name.replace(/[<>:"/\\|?*]/g, "_").replace(/[. ]+$/, "") || "Workspace";
      let n = 2;
      name = base;
      while (taken.has(name.toLocaleLowerCase("en-US"))) name = `${base} (${n++})`;
    }
    if (!admit(name, taken, out.skipped)) continue;
    out.entries.push({ name, identity: encodeIdentity({ kind: "workspace", w: w.id }), isDirectory: true, size: 0, mtimeMs: 0 });
  }
  return out;
}

/** A folder's children, as placeholders. */
export function planChildren(
  workspaceId: string,
  folders: readonly RemoteFolder[],
  files: readonly RemoteFile[],
): Planned {
  const out: Planned = { entries: [], skipped: [] };
  const taken = new Set<string>();
  for (const d of folders) {
    if (!admit(d.name, taken, out.skipped)) continue;
    out.entries.push({ name: d.name, identity: encodeIdentity({ kind: "folder", w: workspaceId, d: d.id }), isDirectory: true, size: 0, mtimeMs: 0 });
  }
  for (const f of files) {
    if (!admit(f.name, taken, out.skipped)) continue;
    out.entries.push({
      name: f.name,
      identity: encodeIdentity({ kind: "file", w: workspaceId, f: f.id, v: f.current_version, s: f.size_bytes }),
      isDirectory: false,
      size: f.size_bytes,
      mtimeMs: toMs(f.source_modified_at) || toMs(f.updated_at),
    });
  }
  return out;
}

/** What one refresh of a folder has to do, given what is on disk now. */
export interface RefreshPlan {
  create: PlaceholderEntry[];
  /** Same item, new version or size: the bytes on disk are stale. */
  update: { name: string; entry: PlaceholderEntry }[];
  /** On disk, gone from dosya. Only placeholders are ever removed. */
  remove: string[];
}

export interface LocalChild {
  name: string;
  /** null when the item is not a placeholder (a new local file, not yet uploaded). */
  identity: string | null;
  /** Placeholder not in sync: a local edit waiting to upload. Never touched by refresh. */
  dirty: boolean;
}

export function planRefresh(remote: Planned, local: readonly LocalChild[]): RefreshPlan {
  const plan: RefreshPlan = { create: [], update: [], remove: [] };
  const localByKey = new Map(local.map((c) => [c.name.toLocaleLowerCase("en-US"), c]));
  const remoteKeys = new Set<string>();
  for (const e of remote.entries) {
    const key = e.name.toLocaleLowerCase("en-US");
    remoteKeys.add(key);
    const here = localByKey.get(key);
    if (!here) {
      plan.create.push(e);
      continue;
    }
    if (here.identity === null || here.dirty) continue; // a local item owns the name for now
    if (here.identity === e.identity) continue;
    const a = decodeIdentity(here.identity);
    const b = decodeIdentity(e.identity);
    // Same file, newer content: update in place (dehydrates unless pinned).
    if (a?.kind === "file" && b?.kind === "file" && a.f === b.f) plan.update.push({ name: here.name, entry: e });
    // A different item under the same name (replaced): remove, then create.
    else {
      plan.remove.push(here.name);
      plan.create.push(e);
    }
  }
  for (const c of local) {
    if (c.identity === null || c.dirty) continue;
    if (!remoteKeys.has(c.name.toLocaleLowerCase("en-US"))) plan.remove.push(c.name);
  }
  return plan;
}

/** cfapi takes data at 4 KiB-aligned offsets, in 4 KiB multiples except at the end of the file. */
export const CF_ALIGN = 4096;

export function alignedRange(offset: number, length: number, fileSize: number): { start: number; end: number } {
  const start = Math.floor(offset / CF_ALIGN) * CF_ALIGN;
  const wanted = Math.min(fileSize, offset + length);
  const end = Math.min(fileSize, Math.ceil(wanted / CF_ALIGN) * CF_ALIGN);
  return { start, end };
}
