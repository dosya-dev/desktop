/**
 * Ported from apps/web/src/hooks/use-album-enabled.ts - keep the two in step.
 *
 * Whether Album is open to this member in the active workspace: the admin
 * switched it on (`album_enabled`), the workspace is not end-to-end encrypted
 * (the server cannot read photos it cannot decrypt), and the role holds
 * `access_album`. The album routes answer 404 `album_not_enabled` otherwise,
 * so the sidebar row hides rather than leading to a dead page.
 *
 * Waits for the permission map (can() alone fails open while it loads, which
 * would flash the row for a role without the permission).
 */
import { usePermissions } from "@/lib/use-permissions";
import { useWorkspace } from "@/lib/workspace-context";

export type AlbumStatus = "loading" | "on" | "off";

export function useAlbumStatus(): AlbumStatus {
  const { active } = useWorkspace();
  const { can, permissions, isError } = usePermissions();
  if (!active) return "loading";
  if (active.album_enabled !== 1 || active.e2ee_mode) return "off";
  if (permissions) return can("access_album") ? "on" : "off";
  return isError ? "off" : "loading";
}

export function useAlbumEnabled(): boolean {
  return useAlbumStatus() === "on";
}

/**
 * Whether search inside Album > Photos is open: Album is on for this member
 * and the admin also switched on `album_search_enabled` for the workspace.
 * The search routes answer 404 `album_search_not_enabled` otherwise.
 */
export function useAlbumSearchEnabled(): boolean {
  const on = useAlbumEnabled();
  const { active } = useWorkspace();
  return on && active?.album_search_enabled === 1;
}

/**
 * Whether Memories show on Album > Photos: Album is on for this member and
 * the admin also switched on `album_memories_enabled` for the workspace. The
 * Memories routes answer 404 `album_memories_not_enabled` otherwise.
 */
export function useAlbumMemoriesEnabled(): boolean {
  const on = useAlbumEnabled();
  const { active } = useWorkspace();
  return on && active?.album_memories_enabled === 1;
}

/**
 * Whether album share links are open: Album is on for this member and the
 * admin also switched on `album_links_enabled` for the workspace. The link
 * routes answer 404 `album_links_not_enabled` otherwise. Who may make a link
 * (create_share_links, owner or editor) is the caller's own check.
 */
export function useAlbumLinksEnabled(): boolean {
  const on = useAlbumEnabled();
  const { active } = useWorkspace();
  return on && active?.album_links_enabled === 1;
}
