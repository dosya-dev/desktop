import type { MessageKey } from "../../../i18n/keys";

/** The Album tabs, in order. Albums owns /album and one album at /album/:id. */
export const ALBUM_TABS: { to: string; labelKey: MessageKey }[] = [
  { to: "/album", labelKey: "album.label.albums" },
  { to: "/album/photos", labelKey: "common.heading.photos" },
  { to: "/album/people", labelKey: "album.label.people" },
  { to: "/album/places", labelKey: "album.label.places" },
  { to: "/album/archive", labelKey: "album.label.archive" },
];

const OTHER_SEGMENTS = new Set(ALBUM_TABS.filter((tab) => tab.to !== "/album").map((tab) => tab.to.split("/")[2]));

/**
 * Which tab a path lights: every tab owns its own path and what is under it;
 * a search place page (/album/search/place/:key) belongs to Photos, where the
 * search runs; anything else is one album.
 */
export function activeAlbumTab(pathname: string): string {
  const segment = pathname.replace(/\/+$/, "").split("/")[2];
  if (segment === "search") return "/album/photos";
  if (!segment || !OTHER_SEGMENTS.has(segment)) return "/album";
  return `/album/${segment}`;
}
