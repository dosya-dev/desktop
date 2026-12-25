/** Squares on the page's photo wall. */
export const WALL_CELLS = 144;

/** One photo landing on the wall. */
export interface WallTile {
  cell: number;
  /** A small JPEG as a data: URL. */
  src: string;
}

/** What the "Receive from phone" page shows. Never carries the pairing token except inside the QR picture. */
export interface PhoneReceiveState {
  phase: "off" | "needs-folder" | "no-network" | "waiting" | "connected" | "receiving" | "done";
  /** The QR code as a data: URL, while a phone can still be paired. */
  qr: string | null;
  folder: string | null;
  device: string | null;
  /** The phone is still counting: `files` and `bytes` will grow, so nothing can be said about the time. */
  planning: boolean;
  files: number;
  bytes: number;
  filesDone: number;
  bytesDone: number;
  failed: number;
  bytesPerSecond: number;
  /** How long the run has taken. */
  seconds: number;
  /** The day the newest arrival was taken, ms. */
  takenAt: number | null;
  /** Much slower than Wi-Fi can be, and whether this computer's own band is why. */
  slow: "this-computer" | "unknown" | null;
}
