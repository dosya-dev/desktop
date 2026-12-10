/**
 * How much music is kept on this Mac, for the "On this Mac" tab in MusicLayout.
 * Null while the `musicUsage` bridge is missing or answering, so the tab
 * shows no size rather than a wrong one. Asked again whenever something is
 * kept, removed or cleared (lib/music-keep.ts).
 */
import { useEffect, useState } from "react";
import { onKeptChange } from "@/lib/music-keep";

type UsageBridge = { musicUsage?: () => Promise<{ bytes: number; files: number }> };

export function useMusicKeptBytes(enabled: boolean): number | null {
  const [bytes, setBytes] = useState<number | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const usage = (window.electronAPI as unknown as UsageBridge | undefined)?.musicUsage;
    if (typeof usage !== "function") return;
    let live = true;
    const read = () => {
      usage().then(
        (u) => { if (live) setBytes(typeof u?.bytes === "number" ? u.bytes : null); },
        () => { if (live) setBytes(null); },
      );
    };
    read();
    const off = onKeptChange(read);
    return () => { live = false; off(); };
  }, [enabled]);
  return enabled ? bytes : null;
}
