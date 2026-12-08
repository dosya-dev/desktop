/**
 * The workspace row as GET /api/workspaces returns it carries admin flags the
 * shared `Workspace` type does not declare. Read them through this view
 * instead of widening the shared type.
 */
import type { Workspace } from "@dosya-dev/shared";

export interface WorkspaceFlags {
  /** 1 when the admin switched Music on for this workspace. */
  music_enabled?: number | null;
  album_enabled?: number | null;
  /** Truthy when the workspace is end-to-end encrypted. */
  e2ee_mode?: number | string | boolean | null;
}

export type WorkspaceWithFlags = Workspace & WorkspaceFlags;

export function flagsOf(ws: Workspace | null | undefined): WorkspaceFlags {
  return (ws ?? {}) as WorkspaceWithFlags;
}
