/**
 * Mounted once in the app shell (the main window only): keeps the mini player
 * window fed with the player's state and applies its commands
 * (lib/mini-player-bridge.ts). Renders nothing.
 */
import { useEffect } from "react";
import { startMiniPlayerBridge } from "@/lib/mini-player-bridge";

export function MiniPlayerBridge() {
  useEffect(() => startMiniPlayerBridge(), []);
  return null;
}
