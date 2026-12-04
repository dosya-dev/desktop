import { useEffect, useRef, useState } from "react";
import { announce, subscribeAnnouncements, syncAnnounceState, type SyncAnnounceState } from "@/lib/announce";
import { useSyncHasError, useSyncHasPairs, useSyncPaused, useSyncSyncing } from "@/lib/sync-store";
import { useT } from "@/lib/i18n";
import type { MessageKey } from "../../../i18n/keys";

/** How long a sync state has to hold before it is read out. */
export const SYNC_SETTLE_MS = 2000;

const SYNC_MESSAGES: Record<Exclude<SyncAnnounceState, "none">, MessageKey> = {
  paused: "navigation.tooltip.syncPaused",
  error: "navigation.tooltip.syncError",
  syncing: "navigation.status.syncing",
  idle: "sync.status.allSynced",
};

/**
 * Reads sync state changes out loud. A pair can flick between syncing and
 * idle every few seconds, so a state is only said once it has held for
 * SYNC_SETTLE_MS, and never twice in a row. The state at mount is not said:
 * it is what the title bar already shows.
 */
function useSyncAnnouncements() {
  const t = useT();
  const state = syncAnnounceState({
    hasPairs: useSyncHasPairs(),
    paused: useSyncPaused(),
    hasError: useSyncHasError(),
    syncing: useSyncSyncing(),
  });
  const said = useRef<SyncAnnounceState | null>(null);

  useEffect(() => {
    if (said.current === null) {
      said.current = state;
      return;
    }
    if (state === said.current) return;
    const timer = setTimeout(() => {
      said.current = state;
      if (state !== "none") announce(t(SYNC_MESSAGES[state]));
    }, SYNC_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [state, t]);
}

/** The app's one visually hidden polite live region (see lib/announce.ts). */
export function LiveAnnouncer() {
  const [message, setMessage] = useState("");
  useSyncAnnouncements();

  useEffect(() => {
    let frame: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = subscribeAnnouncements((text) => {
      // Empty first, then the text: a region whose content does not change
      // is not read again, and the same words can be news a second time.
      setMessage("");
      clearTimeout(frame);
      frame = setTimeout(() => setMessage(text), 50);
    });
    return () => {
      clearTimeout(frame);
      unsubscribe();
    };
  }, []);

  return (
    <div role="status" aria-live="polite" aria-atomic="true" className="sr-only" data-testid="live-announcer">
      {message}
    </div>
  );
}
