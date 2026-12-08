/**
 * Whether Music is open to this member in the active workspace: the admin
 * switched it on (`music_enabled`), the workspace is not end-to-end encrypted
 * (the server cannot read tags it cannot decrypt) and the role holds
 * `access_music`.
 *
 * `usePermissions().can()` answers TRUE while the map loads, so the gate waits
 * for `permissions` itself: a Music entry never appears and then vanishes.
 */
import { usePermissions } from "@/lib/use-permissions";
import { useWorkspace } from "@/lib/workspace-context";
import { flagsOf } from "@/lib/workspace-flags";

export type MusicState = "loading" | "on" | "off";

export function useMusicState(): MusicState {
  const { active, isLoading } = useWorkspace();
  const { permissions, isError } = usePermissions();
  if (!active) return isLoading ? "loading" : "off";
  const flags = flagsOf(active);
  if (flags.music_enabled !== 1 || flags.e2ee_mode) return "off";
  // A failed permissions read fails closed: no endless spinner.
  if (permissions === undefined) return isError ? "off" : "loading";
  return permissions.access_music === true ? "on" : "off";
}

export function useMusicEnabled(): boolean {
  return useMusicState() === "on";
}
