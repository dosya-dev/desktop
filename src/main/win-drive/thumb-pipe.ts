/**
 * The thumbnail pipe between File Explorer and the running app (Windows).
 *
 * Explorer asks dosya-shell.dll (IThumbnailProvider) for a preview of a file in
 * the dosya drive. The DLL runs in a COM surrogate without the user's session,
 * so it asks this app over a per-user named pipe; the app answers with the
 * server-made thumbnail. The file itself is never downloaded for a preview.
 *
 * Wire format (keep in step with FetchThumb in native/windows/DosyaShell/src/shell.cpp):
 *   request  u32le size (pixels Explorer wants), u32le n, n bytes UTF-8 path
 *   reply    u32le n, n bytes image (n = 0: no thumbnail)
 *
 * Plain Node (no Electron) so scripts/drive-thumbs-smoke.mjs runs the same server.
 */
import { createServer, type Server, type Socket } from "node:net";
import { userInfo } from "node:os";

/** Must match ThumbPipeName() in shell.cpp: one pipe per Windows user. */
export function thumbPipeName(user: string = userInfo().username): string {
  return `\\\\.\\pipe\\dosya-drive-thumbs-${user}`;
}

/** The sizes the API serves (ThumbSize in renderer/lib/file-url.ts): the smallest that covers `cx`. */
export function thumbSizeFor(cx: number): 128 | 256 | 512 | 1600 {
  if (cx <= 128) return 128;
  if (cx <= 256) return 256;
  if (cx <= 512) return 512;
  return 1600;
}

export interface ThumbRequest {
  size: number;
  path: string;
}

const MAX_PATH_BYTES = 64 * 1024;
/** Larger replies are dropped; the DLL refuses past 16 MB anyway. */
export const MAX_THUMB_BYTES = 8 * 1024 * 1024;

/**
 * Parse one request from the bytes read so far: the request, "more" when it
 * is still incomplete, or null when it can never be valid.
 */
export function parseThumbRequest(buf: Buffer): ThumbRequest | "more" | null {
  if (buf.length < 8) return "more";
  const size = buf.readUInt32LE(0);
  const n = buf.readUInt32LE(4);
  if (n === 0 || n > MAX_PATH_BYTES || size > 10_000) return null;
  if (buf.length < 8 + n) return "more";
  if (buf.length > 8 + n) return null;
  const path = buf.subarray(8, 8 + n).toString("utf8");
  if (path.includes("\0")) return null;
  return { size, path };
}

export function encodeThumbReply(bytes: Uint8Array | null): Buffer {
  const body = bytes && bytes.length <= MAX_THUMB_BYTES ? Buffer.from(bytes) : Buffer.alloc(0);
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

export type ThumbHandler = (req: ThumbRequest) => Promise<Uint8Array | null>;

/** Serve thumbnails on the pipe. A handler failure or timeout answers "none". */
export function startThumbServer(
  handler: ThumbHandler,
  opts: { name?: string; timeoutMs?: number; log?: (m: string, err?: unknown) => void } = {},
): { close(): void; server: Server } {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const server = createServer((socket: Socket) => {
    let buf = Buffer.alloc(0);
    let answered = false;
    const answer = (bytes: Uint8Array | null) => {
      if (answered) return;
      answered = true;
      socket.end(encodeThumbReply(bytes));
    };
    socket.setTimeout(timeoutMs + 5_000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk: Buffer) => {
      if (answered) return;
      buf = Buffer.concat([buf, chunk]);
      const req = parseThumbRequest(buf);
      if (req === "more") return;
      if (req === null) {
        answer(null);
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      });
      Promise.race([handler(req), timeout])
        .then((bytes) => answer(bytes))
        .catch((err) => {
          opts.log?.("[drive] thumbnail failed", err);
          answer(null);
        })
        .finally(() => clearTimeout(timer));
    });
  });
  server.on("error", (err) => opts.log?.("[drive] thumbnail pipe stopped", err));
  server.listen(opts.name ?? thumbPipeName());
  return { server, close: () => server.close() };
}
