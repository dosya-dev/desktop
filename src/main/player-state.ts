/**
 * Whether the renderer's music player is playing, as it last told main over
 * `player:set-playing`. index.ts forwards changes to the window reclaimer,
 * which holds a hidden window alive while music plays from the tray (the
 * renderer IS the player; destroying it would stop the song).
 *
 * An open mini player window holds the reclaim too, even while paused: it
 * shows and drives the queue that lives in that renderer, so reclaiming it
 * would close the mini window and lose the queue (playerHoldsWindow). So do
 * unfinished uploads, which run in that renderer as well.
 *
 * Kept apart from index.ts so ipc.ts can write it without importing the app
 * entry point. No Electron import: plain state plus listeners.
 */

let playing = false;
const listeners = new Set<(playing: boolean) => void>();

export function isPlayerPlaying(): boolean {
  return playing;
}

let miniOpen = false;
const holdListeners = new Set<(hold: boolean) => void>();

let uploading = false;

/** True while the main window's renderer must not be reclaimed: music plays, a mini window is open, or uploads run. */
export function playerHoldsWindow(): boolean {
  return playing || miniOpen || uploading;
}

function changeHold(update: () => void): void {
  const before = playerHoldsWindow();
  update();
  const after = playerHoldsWindow();
  if (after !== before) for (const fn of [...holdListeners]) fn(after);
}

/** Records the player's state; listeners hear only real changes. */
export function setPlayerPlaying(next: boolean): void {
  if (next === playing) return;
  changeHold(() => { playing = next; });
  for (const fn of [...listeners]) fn(playing);
}

/** Records whether a mini player window is open (mini-player-window.ts says so on open and close). */
export function setMiniPlayerOpen(next: boolean): void {
  if (next === miniOpen) return;
  changeHold(() => { miniOpen = next; });
}

/** Records whether the renderer has unfinished uploads: they run in it, and would end with it. */
export function setUploadsRunning(next: boolean): void {
  if (next === uploading) return;
  changeHold(() => { uploading = next; });
}

/** Hear real changes to playerHoldsWindow(). */
export function onPlayerHoldChange(fn: (hold: boolean) => void): () => void {
  holdListeners.add(fn);
  return () => {
    holdListeners.delete(fn);
  };
}

export function onPlayerPlayingChange(fn: (playing: boolean) => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
