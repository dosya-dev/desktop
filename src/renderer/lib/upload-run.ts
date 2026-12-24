/**
 * What an upload that was started has in common, whatever screen started it:
 * it goes on when the person opens another page, it ends at sign-out, and the
 * hidden window is not reclaimed while it runs (main/player-state.ts).
 */
import { toast } from "sonner";
import { t } from "@/lib/i18n";
import { SESSION_RESET_EVENT } from "@/lib/session-reset";

let session = new AbortController();
window.addEventListener(SESSION_RESET_EVENT, () => {
  session.abort();
  session = new AbortController();
});

let holds = 0;

/** Keeps the hidden window alive until the returned function is called. */
export function holdWindow(): () => void {
  if (holds++ === 0) window.electronAPI?.setUploadsRunning?.(true);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    if (--holds === 0) window.electronAPI?.setUploadsRunning?.(false);
  };
}

/** Runs an upload to its end. The signal is aborted at sign-out: after that, say nothing. */
export async function runUpload<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const release = holdWindow();
  try {
    return await work(session.signal);
  } finally {
    release();
  }
}

/** Names what a drop held and could not be read. */
export function sayUnreadable(paths: readonly string[]): void {
  if (paths.length === 0) return;
  toast.error(t("files.label.fileLeftOut", { rejectedCount: paths.length }), {
    description: paths.slice(0, 3).join(", ") + (paths.length > 3 ? ", …" : ""),
  });
}
