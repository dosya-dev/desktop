import { open as fsOpen, unlink, type FileHandle } from "fs/promises";
import { basename, join } from "path";
import { randomUUID } from "crypto";
import { createRequire } from "node:module";
import { longPath } from "./sync/paths";
import { tMain as t } from "./i18n";

// No top-level `import { app, dialog } from "electron"` here on purpose:
// outside the Electron runtime that named import throws ("electron" is a
// CJS module whose export has no `app`/`dialog` properties to destructure),
// which would make this whole file - and the real cleanup path it holds -
// unloadable under `node --test`. Deferred into the default-deps factory
// below via `require`, so it is only ever reached when `openSink` is called
// without an injected `deps` (i.e. real production use, never a test).
const electronRequire = createRequire(import.meta.url);
function realLanOpenDeps(): LanOpenDeps {
  const { app, dialog } = electronRequire("electron") as typeof import("electron");
  return {
    showSaveDialog: (o) => dialog.showSaveDialog(o),
    downloadsDir: () => app.getPath("downloads"),
  };
}

/**
 * Where a file arriving over LAN Transfer is written.
 *
 * The renderer holds the WebRTC channel but never the destination: it asks to
 * open a file BY NAME, this process puts a save dialog in front of the user,
 * and the handle stays here. So a peer on the network cannot choose where its
 * bytes land, cannot name a path at all, and cannot write anywhere the user
 * did not pick in a dialog. The name it suggests is reduced to its basename
 * first, so "../../../.ssh/authorized_keys" arrives as a suggested filename
 * and nothing more.
 *
 * Bytes are appended as they arrive rather than buffered: a LAN transfer is
 * as large as the sender's disk, and holding it in the renderer's heap first
 * would cap the feature at whatever Chromium allows.
 */

/** Refuse a peer that declares (or streams) something implausible. */
const MAX_FILE_BYTES = 64 * 1024 * 1024 * 1024; // 64 GiB
/** One dialog at a time is the UX; a few handles is the safety limit. */
const MAX_OPEN_SINKS = 4;

interface Sink {
  handle: FileHandle;
  path: string;
  written: number;
  limit: number;
  /** The size the sender announced; 0 when it announced none (or nothing usable). */
  declared: number;
}

const sinks = new Map<string, Sink>();
/**
 * Opens past the limit check that have not reached `sinks.set` yet - they sit
 * on the save dialog, an unbounded wait on a human. Counted against
 * MAX_OPEN_SINKS so concurrent file-start frames cannot all pass the check
 * (Strix 2026-12-01, F50; same as `pendingOpens` in vault-save.ts).
 */
let pendingOpens = 0;

/** How many receive sinks are open. Lets the quit/crash paths be asserted. */
export function openSinkCount(): number {
  return sinks.size;
}

export interface LanOpenResult {
  ok: boolean;
  id?: string;
}

export interface LanOpenDeps {
  showSaveDialog: (opts: { title: string; defaultPath: string }) => Promise<{ canceled: boolean; filePath?: string }>;
  downloadsDir: () => string;
}

export async function openSink(
  name: unknown,
  size: unknown,
  deps: LanOpenDeps = realLanOpenDeps(),
): Promise<LanOpenResult> {
  if (typeof name !== "string" || name.length === 0 || name.length > 500) {
    throw new Error(t("common.error.invalidFileName"));
  }
  const declared = typeof size === "number" && Number.isFinite(size) && size >= 0 ? size : 0;
  if (declared > MAX_FILE_BYTES) throw new Error(t("lan-transfer.error.fileTooLarge"));
  if (sinks.size + pendingOpens >= MAX_OPEN_SINKS) throw new Error(t("lan-transfer.error.tooManyTransfersInProgress"));
  pendingOpens++;
  try {
    // Reduce to a leaf name, then strip anything that could still steer a path.
    const safeName = basename(name).replace(/[/\\]/g, "_").replace(/^\.+/, "") || "received-file";

    const { canceled, filePath } = await deps.showSaveDialog({
      title: t("lan-transfer.window.saveFileFromTheOtherDevice"),
      defaultPath: join(deps.downloadsDir(), safeName),
    });
    if (canceled || !filePath) return { ok: false };

    const handle = await fsOpen(longPath(filePath), "w");
    const id = randomUUID();
    // The limit is the declared size where there is one: a sender that keeps
    // streaming past what it announced is stopped by the write path too, not
    // only by the renderer's own accounting.
    sinks.set(id, { handle, path: filePath, written: 0, limit: declared || MAX_FILE_BYTES, declared });
    return { ok: true, id };
  } finally {
    // Released on every path, or the reservation leaks and tightens the limit.
    pendingOpens--;
  }
}

export async function writeSink(id: unknown, bytes: unknown): Promise<void> {
  const sink = requireSink(id);
  const buf =
    bytes instanceof Uint8Array ? bytes
    : bytes instanceof ArrayBuffer ? new Uint8Array(bytes)
    : null;
  if (!buf) throw new Error(t("common.error.invalidChunk"));
  if (sink.written + buf.byteLength > sink.limit) {
    await destroySink(id as string, true);
    throw new Error(t("lan-transfer.error.transferExceededTheSizeTheSenderDeclared"));
  }
  // A failed write must END the transfer, not just report an error for this
  // one call. Without this, the sink stayed open and valid: the batch was
  // gone (the renderer's batcher clears its buffer before awaiting), later
  // batches still succeeded, and the sender's `file-end` then closed the sink
  // normally - so the user was told the file had been received, and got one
  // with a hole in the middle. Destroying the sink removes the partial file
  // AND invalidates the id, so the `close` that follows cannot succeed.
  // `vault-save.ts` already treats a write error this way; this is the same
  // contract on the LAN path.
  try {
    await sink.handle.write(buf);
  } catch (err) {
    await destroySink(id as string, true);
    // The byte count goes in as text: a raw number, never locale-grouped.
    throw new Error(
      t("lan-transfer.error.writeFailedAfterWrittenBytesThePartialFileWas", {
        written: String(sink.written),
        message: err instanceof Error ? err.message : String(err),
      }),
    );
  }
  sink.written += buf.byteLength;
}

export async function closeSink(id: unknown): Promise<{ path: string }> {
  const sink = requireSink(id);
  // Short of what the sender announced: the file is not complete, whatever
  // the peer's file-end says. Remove it rather than keep a truncated file
  // under the name the user chose (F50; the renderer checks this too).
  if (sink.declared > 0 && sink.written !== sink.declared) {
    await destroySink(id as string, true);
    throw new Error(t("lan-transfer.error.theConnectionClosedMidTransfer"));
  }
  try {
    await sink.handle.close();
  } finally {
    // In a finally, not after the await: a close that rejects left the entry
    // in the map forever, permanently burning one of MAX_OPEN_SINKS and
    // leaving an id the renderer could call again. There is no handle left to
    // retry with either way. (Same contract as `closeVaultSink`.)
    sinks.delete(id as string);
  }
  return { path: sink.path };
}

export async function abortSink(id: unknown): Promise<void> {
  if (typeof id !== "string" || !sinks.has(id)) return; // already gone
  await destroySink(id, true);
}

/** Close every open sink and remove the partial files - used at shutdown. */
export async function abortAllSinks(): Promise<void> {
  for (const id of [...sinks.keys()]) await destroySink(id, true);
}

function requireSink(id: unknown): Sink {
  if (typeof id !== "string") throw new Error(t("lan-transfer.error.invalidTransferId"));
  const sink = sinks.get(id);
  if (!sink) throw new Error(t("lan-transfer.error.noSuchTransfer"));
  return sink;
}

async function destroySink(id: string, removeFile: boolean): Promise<void> {
  const sink = sinks.get(id);
  if (!sink) return;
  sinks.delete(id);
  try { await sink.handle.close(); } catch { /* already closed */ }
  // A half-written file must not be left looking like a real one.
  if (removeFile) { try { await unlink(longPath(sink.path)); } catch { /* nothing to remove */ } }
}
