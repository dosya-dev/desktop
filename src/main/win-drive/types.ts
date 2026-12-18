/** Shapes shared by main, the preload and Settings. Types only: no imports. */

export type DriveStatus =
  | { supported: false }
  | { supported: true; enabled: boolean; connected: boolean; root: string; lastError: string | null; skipped: number };

export type DriveToggleResult =
  | { ok: true }
  | { ok: false; reason: "unsupported" | "not-empty" | "unsynced" | "failed"; message?: string };
