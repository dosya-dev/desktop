/**
 * Which fields of a sync pair the renderer may change through sync:update-pair.
 *
 * The handler used to check three fields and hand the rest of the
 * renderer-supplied object to engine.updatePair(), which spreads it into the
 * saved pair and restarts it. A script in the renderer (the remote ONLYOFFICE
 * api.js runs in a document that holds window.electronAPI) could therefore
 * retarget a pair to another workspace or folder, flip it to push and clear its
 * excludes, with no dialog: the local folder, `.env` and all, uploaded to a
 * folder the attacker reads (bounty report 2026-12-09).
 *
 * The only UI caller is "Reselect folder" (SyncPage.tsx), which sends
 * { localPath, bookmark }. Those two are all this channel accepts; the
 * localPath still goes through the sync-root gate in the handler. Anything else
 * a pair holds is set when the pair is created (behind the native picker) or
 * not at all from the renderer.
 */
export const RENDERER_UPDATABLE_PAIR_FIELDS = ["localPath", "bookmark"] as const;

export type RendererPairUpdate = { localPath?: string; bookmark?: string | null };

/** Validate and narrow a renderer-supplied update; throws on anything else. */
export function rendererPairUpdate(updates: unknown): RendererPairUpdate {
  if (typeof updates !== "object" || updates === null || Array.isArray(updates)) {
    throw new Error("Invalid updates");
  }
  const allowed: readonly string[] = RENDERER_UPDATABLE_PAIR_FIELDS;
  const extra = Object.keys(updates).filter((k) => !allowed.includes(k));
  if (extra.length > 0) {
    throw new Error(`These sync folder settings cannot be changed here: ${extra.join(", ")}`);
  }
  const u = updates as Record<string, unknown>;
  const out: RendererPairUpdate = {};
  if (u.localPath !== undefined) {
    if (typeof u.localPath !== "string") throw new Error("localPath must be a string");
    out.localPath = u.localPath;
  }
  // The sandbox grant travels with the path; only a string or "clear it" is valid.
  if (u.bookmark !== undefined) {
    if (u.bookmark !== null && typeof u.bookmark !== "string") throw new Error("bookmark must be a string");
    out.bookmark = u.bookmark;
  }
  if (out.localPath === undefined && out.bookmark === undefined) throw new Error("Invalid updates");
  return out;
}
