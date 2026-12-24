import type { SyncConfig } from "./sync/types";

interface Engine {
  getConfig(): Promise<Pick<SyncConfig, "pauseOnBattery">>;
  getStatus(): { globalPaused: boolean };
  pauseAllTransient(): Promise<void>;
  resumeAllTransient(): Promise<void>;
}

/**
 * "Pause on battery": pause on unplug and resume on plug-in, and follow the
 * setting when it is switched on or off in between. Only what was paused here
 * is resumed, so a pause the person chose is never lifted.
 */
export function batteryPause(engine: () => Engine | null): (onBattery: boolean) => Promise<void> {
  let batteryPaused = false;
  return async (onBattery) => {
    const sync = engine();
    if (!sync) return;
    // Never rejects: most callers do not catch, and a slow engine start can
    // make the config read time out. Battery state is reconciled again on the
    // next power event or wake.
    let enabled: boolean;
    try {
      enabled = (await sync.getConfig()).pauseOnBattery === true;
    } catch (err) {
      console.warn("[sync] battery state not applied, config unavailable:", err instanceof Error ? err.message : err);
      return;
    }
    // Transient pause: never persists pausedGlobally. If the app dies on
    // battery before the resume, the next launch must not come up wedged
    // in a paused state nobody chose (the 2026-08-20 empty-Sync-tab trap).
    if (enabled && onBattery && !sync.getStatus().globalPaused) {
      batteryPaused = true;
      sync.pauseAllTransient().catch(() => {});
    } else if (batteryPaused && !(enabled && onBattery)) {
      batteryPaused = false;
      sync.resumeAllTransient().catch(() => {});
    }
  };
}
