/**
 * Mounted once in the app shell (the main window only): keeps the mini player
 * window fed with the player's state and applies its commands
 * (lib/mini-player-bridge.ts). Also tells the Windows taskbar whether a song
 * is loaded and playing, for the play/next/previous buttons in its preview
 * (main/win-shell/taskbar.ts; ignored on other platforms). Renders nothing.
 */
import { useEffect } from "react";
import { startMiniPlayerBridge } from "@/lib/mini-player-bridge";
import { useMusicPlayer } from "@/stores/music-player";

export function MiniPlayerBridge() {
  useEffect(() => startMiniPlayerBridge(), []);
  useEffect(() => {
    const send = window.electronAPI?.setTaskbarMedia;
    if (!send) return;
    let last = "";
    const report = () => {
      const s = useMusicPlayer.getState();
      const hasTrack = !!s.queue[s.index];
      const playing = hasTrack && s.playing;
      const key = `${hasTrack}:${playing}`;
      if (key === last) return;
      last = key;
      send({ hasTrack, playing });
    };
    report();
    return useMusicPlayer.subscribe(report);
  }, []);
  return null;
}
