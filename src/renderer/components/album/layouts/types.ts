// What the album page hands each layout body (Gallery now; Trip, Story and
// Board plug in the same way). The page owns selection, the viewer and the
// right-click menu; a body only draws the album's photos its own way and
// reports, through onFilesChange, the files it shows in the order it shows
// them, so the viewer's previous/next and Remove's Live-pair lookup follow
// what is on screen. Ported from apps/web/src/components/album/layouts/types.ts.
import type { MouseEvent as ReactMouseEvent } from "react";
import type { LibraryResult } from "@/lib/use-library";
import type { LibraryItem } from "@/lib/library-request";

export interface AlbumBodyProps {
  albumId: string;
  /** The album's Library feed (useAlbumItems), as the page loads it. */
  items: LibraryResult;
  selected: Set<string>;
  /** Owners and editors only: everyone else gets no checkboxes. */
  selectable: boolean;
  favourites: Set<string>;
  activeId: string | null;
  /** The page refuses full_lock files itself; a body may pass every tap through. */
  onOpen(f: LibraryItem): void;
  onToggleSelect(id: string): void;
  onSelectMany(ids: string[]): void;
  onFavourite(id: string): void;
  onContextMenu(e: ReactMouseEvent, f: LibraryItem): void;
  /** The files on screen, in screen order. A body that shows the feed as it comes need not call it. */
  onFilesChange?(files: LibraryItem[]): void;
}
