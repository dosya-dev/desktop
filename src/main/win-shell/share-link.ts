/**
 * "Copy dosya link" (File Explorer) and the "Copy link" button on the
 * upload-finished notification: one request that makes a link with the
 * workspace's defaults (expiry, password rules), the same call the app's own
 * "Copy share link" makes. Pure, so it is tested without Electron.
 */

/** What a link is made for. A bundle is several files from one upload. */
export type LinkTarget =
  | { workspaceId: string; kind: "file"; id: string }
  | { workspaceId: string; kind: "folder"; id: string }
  | { workspaceId: string; kind: "bundle"; ids: string[] };

/** The share-bundle route refuses more files than this. */
export const BUNDLE_MAX = 100;

export function linkRequest(t: LinkTarget): { path: string; body: Record<string, unknown> } {
  // No expiry named: the API applies the workspace's default, as "Copy share link" does.
  if (t.kind === "bundle") return { path: "/api/files/share-bundle", body: { file_ids: t.ids.slice(0, BUNDLE_MAX), workspace_id: t.workspaceId } };
  if (t.kind === "folder") return { path: `/api/folders/${encodeURIComponent(t.id)}/share`, body: {} };
  return { path: `/api/files/${encodeURIComponent(t.id)}/share`, body: {} };
}

/** The link's URL from the API's answer, or null when none was made. */
export function linkUrlFrom(status: number, data: unknown): string | null {
  if (status < 200 || status >= 300 || !data || typeof data !== "object") return null;
  const d = data as { ok?: unknown; url?: unknown; link?: { url?: unknown } };
  if (d.ok === false) return null;
  const url = typeof d.link?.url === "string" ? d.link.url : typeof d.url === "string" ? d.url : null;
  return url && /^https:\/\//.test(url) ? url : null;
}

/** The API's own reason when it refused (already in the user's language), else null. */
export function linkErrorFrom(data: unknown): string | null {
  const e = data && typeof data === "object" ? (data as { error?: unknown }).error : null;
  return typeof e === "string" && e.trim() ? e.trim().slice(0, 300) : null;
}
