/**
 * The main window's side of the mini player (src/main/mini-player-window.ts).
 *
 * The main window's renderer IS the player, so while a mini window exists
 * (main says so over onMiniPlayerOpen, and answers isMiniPlayerOpen when the
 * bridge starts) it tells main what is playing, at most
 * 4 times a second, and null once the queue clears, which closes the mini
 * window. It applies the commands the mini window sends back. With no mini
 * window it posts nothing and asks the server nothing.
 *
 * "favourite" toggles the current song in the member's file favourites, the
 * same /api/favourites the Files page stars with. The set is read once per
 * mini window and workspace, so the heart starts right. A failed read is not
 * retried until the next mini window or workspace (no request loop offline):
 * the heart stays hidden meanwhile.
 */
import type { PlayerCommand, PlayerStateMsg } from "../../main/player-messages";
import { api } from "@/lib/api-client";
import { getActiveWorkspaceId, onWorkspaceChange } from "@/lib/workspace-context";
import { useMusicPlayer } from "@/stores/music-player";

/** 4 posts a second at most. */
export const STATE_INTERVAL_MS = 250;

interface Bridge {
  sendPlayerState?: (state: PlayerStateMsg | null) => void;
  onPlayerCommand?: (cb: (command: PlayerCommand) => void) => () => void;
  onMiniPlayerOpen?: (cb: (open: boolean) => void) => () => void;
  isMiniPlayerOpen?: () => Promise<boolean>;
}

export function startMiniPlayerBridge(bridge: Bridge | undefined = window.electronAPI as Bridge | undefined): () => void {
  if (!bridge?.sendPlayerState || !bridge.onPlayerCommand || !bridge.onMiniPlayerOpen) return () => {};
  const send = bridge.sendPlayerState;
  let miniOpen = false;

  // ── Favourites ──────────────────────────────────────────────────
  let favourites: Set<string> | null = null;
  /** The workspace the set (or the attempt at it) belongs to; null = not tried. */
  let favouritesFor: string | null = null;
  const resetFavourites = () => {
    favourites = null;
    favouritesFor = null;
  };
  /** One attempt per mini window and workspace, success or not. */
  const loadFavourites = (ws: string) => {
    if (favouritesFor === ws) return;
    favouritesFor = ws;
    favourites = null;
    api
      .get<{ ok: boolean; files?: { file_id: string }[] }>(`/api/favourites?workspace_id=${encodeURIComponent(ws)}`)
      .then(
        (res) => {
          if (favouritesFor !== ws || !res?.ok || !res.files) return;
          favourites = new Set(res.files.map((f) => f.file_id));
          schedule(); // the heart can show now
        },
        () => {
          /* stays unknown until the next mini window or workspace */
        },
      );
  };
  const toggleFavourite = async () => {
    const s = useMusicPlayer.getState();
    const track = s.queue[s.index];
    const ws = getActiveWorkspaceId();
    if (!track || !ws || !favourites || favouritesFor !== ws) return;
    const set = favourites;
    const fileId = track.fileId;
    const was = set.has(fileId);
    // Show the change at once; put it back if the server says no.
    if (was) set.delete(fileId); else set.add(fileId);
    schedule();
    try {
      if (was) await api.delete(`/api/favourites?workspace_id=${encodeURIComponent(ws)}&file_id=${encodeURIComponent(fileId)}`);
      else await api.post("/api/favourites", { file_id: fileId, workspace_id: ws });
    } catch {
      if (was) set.add(fileId); else set.delete(fileId);
      schedule();
    }
  };

  // ── State, throttled ────────────────────────────────────────────
  let lastSentAt = -Infinity;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let sentEmpty = true; // nothing to close before the first song

  const snapshot = (): PlayerStateMsg | null => {
    const s = useMusicPlayer.getState();
    const track = s.queue[s.index];
    if (!track) return null;
    const msg: PlayerStateMsg = {
      title: track.title,
      artist: track.artist ?? null,
      coverFileId: track.fileId,
      playing: s.playing,
      position: Math.max(0, Number.isFinite(s.position) ? s.position : 0),
      duration: Math.max(0, Number.isFinite(s.duration) ? s.duration : 0),
    };
    if (favourites) msg.favourite = favourites.has(track.fileId);
    return msg;
  };

  const stopTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };

  const flush = () => {
    timer = null;
    if (!miniOpen) return;
    lastSentAt = Date.now();
    const msg = snapshot();
    if (!msg) {
      if (sentEmpty) return;
      sentEmpty = true;
      send(null);
      return;
    }
    sentEmpty = false;
    const ws = getActiveWorkspaceId();
    if (ws) loadFavourites(ws);
    send(msg);
  };

  function schedule() {
    if (!miniOpen) return;
    // An emptied queue closes the mini window straight away.
    if (useMusicPlayer.getState().queue.length === 0) {
      stopTimer();
      flush();
      return;
    }
    if (timer) return;
    const wait = lastSentAt + STATE_INTERVAL_MS - Date.now();
    if (wait <= 0) flush();
    else timer = setTimeout(flush, wait);
  }

  const offStore = useMusicPlayer.subscribe(() => schedule());
  const offWorkspace = onWorkspaceChange(resetFavourites);
  /** True once main has said open or closed since this bridge started: newer than the start-up ask. */
  let heardFromMain = false;
  const setMiniOpen = (open: boolean) => {
    miniOpen = open;
    stopTimer();
    resetFavourites(); // each mini window reads them afresh, once
    if (!open) return;
    sentEmpty = useMusicPlayer.getState().queue.length === 0;
    lastSentAt = -Infinity;
    // A mini window opened with nothing queued has nothing to show.
    if (sentEmpty) send(null);
    else flush();
  };
  const offMini = bridge.onMiniPlayerOpen((open) => {
    heardFromMain = true;
    setMiniOpen(open);
  });
  // A bridge can start while a mini window is already open: the main window
  // came back from a page without the app shell (the editors), which unmounted
  // the previous bridge. Ask once, so the mini window does not freeze.
  let stopped = false;
  if (typeof bridge.isMiniPlayerOpen === "function") {
    bridge.isMiniPlayerOpen().then(
      (open) => { if (!stopped && !heardFromMain && open === true) setMiniOpen(true); },
      () => { /* no answer: wait for the next open */ },
    );
  }
  const offCommand = bridge.onPlayerCommand((command) => {
    const p = useMusicPlayer.getState();
    if (command === "toggle") p.toggle();
    else if (command === "next") p.next();
    else if (command === "prev") p.prev();
    else if (command === "favourite") void toggleFavourite();
    else if (command && typeof command === "object" && typeof command.seek === "number") p.seek(command.seek);
  });

  return () => {
    stopped = true;
    offStore();
    offWorkspace();
    offMini();
    offCommand();
    stopTimer();
  };
}
