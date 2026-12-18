import type { MessageKey } from "../../../i18n/keys";
import { deviceKind, type DeviceKind } from "../../lib/device-kind";

/**
 * The Music tabs, in order: MusicLayout's tab bar, the only navigation inside
 * Music now that the sidebar has one Music row under Files. `also` lists the
 * other first segments a tab owns (a playlist or album page, /music/lists/:id,
 * lights Playlists, as the sidebar's Playlists row used to).
 */
export const MUSIC_TABS: { id: string; to: string; labelKey: MessageKey; also?: string[] }[] = [
  { id: "listen", to: "/music/listen", labelKey: "music.label.listenNow" },
  { id: "playlists", to: "/music/playlists", labelKey: "music.label.playlists", also: ["lists"] },
  { id: "albums", to: "/music/albums", labelKey: "music.label.albums" },
  { id: "artists", to: "/music/artists", labelKey: "music.label.artists" },
  { id: "songs", to: "/music/songs", labelKey: "music.label.songs" },
  { id: "offline", to: "/music/offline", labelKey: "music.label.onThisMac" },
];

/** "On this Mac" as the platform says it: the offline tab and its page heading. */
export const ON_THIS_DEVICE: Record<DeviceKind, MessageKey> = {
  mac: "music.label.onThisMac",
  pc: "music.label.onThisPc",
  computer: "music.label.onThisComputer",
};

/** MUSIC_TABS with the offline tab named for this platform (On this Mac / PC / computer). */
export function musicTabs(kind: DeviceKind = deviceKind()): typeof MUSIC_TABS {
  return MUSIC_TABS.map((tab) => (tab.id === "offline" ? { ...tab, labelKey: ON_THIS_DEVICE[kind] } : tab));
}

/** Which tab a /music path lights (its id), or null for a path no tab owns. */
export function activeMusicTab(pathname: string): string | null {
  const segment = pathname.replace(/\/+$/, "").split("/")[2];
  if (!segment) return null;
  const tab = MUSIC_TABS.find((t) => t.to.split("/")[2] === segment || (t.also ?? []).includes(segment));
  return tab?.id ?? null;
}
