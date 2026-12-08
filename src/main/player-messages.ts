/**
 * The messages between the Music player (the main window's renderer) and the
 * mini player window, relayed by main (mini-player-window.ts, which checks
 * every payload against these shapes). Types only, so the preload and the
 * renderer can share them without pulling in main-process code.
 */

/** What the mini window shows. Posted by the main renderer at most 4 times a second. */
export interface PlayerStateMsg {
  title: string;
  artist: string | null;
  /** The song's file id: the cover is its thumbnail with `noraw=1`, never /raw. */
  coverFileId: string | null;
  playing: boolean;
  /** Seconds. */
  position: number;
  /** Seconds; 0 while unknown. */
  duration: number;
  /** Whether the song is one of the member's favourites (omitted while unknown). */
  favourite?: boolean;
}

/** What the mini window can ask the player to do. */
export type PlayerCommand = "toggle" | "next" | "prev" | { seek: number } | "favourite";
