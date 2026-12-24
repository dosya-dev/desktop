/** What the "Receive from phone" page shows. Never carries the pairing token except inside the QR picture. */
export interface PhoneReceiveState {
  phase: "off" | "needs-folder" | "no-network" | "waiting" | "connected" | "receiving" | "done";
  /** The QR code as a data: URL, while a phone can still be paired. */
  qr: string | null;
  folder: string | null;
  device: string | null;
  files: number;
  bytes: number;
  filesDone: number;
  bytesDone: number;
  failed: number;
  lastName: string | null;
}
