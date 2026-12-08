/**
 * The `dosya-media:` scheme: serves a song kept on this Mac (music-cache.ts)
 * to the Music player's <audio> element as `dosya-media://file/<fileId>`.
 *
 * Registered as privileged in index.ts (standard, secure, stream,
 * supportFetchAPI) and allowed by the renderer's CSP in media-src only. The
 * handler answers Range requests with 206, which is what lets the element
 * seek and read the duration without loading the whole file; a song that is
 * not kept is a 404, and the player falls back to the network next time.
 *
 * The id is checked against a strict pattern before anything is looked up,
 * and the path served is the one the cache's index names - nothing from the
 * URL ever becomes part of a path.
 *
 * No Electron import: index.ts hands `serveKeptFile` to protocol.handle, and
 * node:test runs it over a real file.
 */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname } from "node:path";
import { Readable } from "node:stream";

export const MEDIA_SCHEME = "dosya-media";
const HOST = "file";
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const TYPES: Record<string, string> = {
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  mp4: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  webm: "audio/webm",
  weba: "audio/webm",
  aif: "audio/aiff",
  aiff: "audio/aiff",
};

/** The URL the player loads a kept song from. */
export function mediaUrl(fileId: string): string {
  return `${MEDIA_SCHEME}://${HOST}/${fileId}`;
}

/** The file id in a dosya-media URL, or null when the URL is anything else. */
export function parseMediaUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== `${MEDIA_SCHEME}:` || url.hostname !== HOST || url.search || url.hash) return null;
  const id = url.pathname.slice(1);
  return ID_RE.test(id) ? id : null;
}

/** A single `bytes=` range against `size`: [start, end] inclusive, "none" for no/ignored Range, or "unsatisfiable". */
function parseRange(header: string | null, size: number): [number, number] | "none" | "unsatisfiable" {
  if (!header) return "none";
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return "none"; // multi-range or malformed: serve the whole file
  const [, a, b] = m;
  if (a === "" && b === "") return "none";
  let start: number;
  let end: number;
  if (a === "") {
    const n = Number(b);
    if (n === 0) return "unsatisfiable";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(a);
    end = b === "" ? size - 1 : Math.min(Number(b), size - 1);
  }
  if (start >= size || start > end) return "unsatisfiable";
  return [start, end];
}

export async function serveKeptFile(
  request: Request,
  lookup: (fileId: string) => Promise<string | null>,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
  const fileId = parseMediaUrl(request.url);
  if (!fileId) return new Response(null, { status: 400 });
  const path = await lookup(fileId);
  if (!path) return new Response(null, { status: 404 });
  let size: number;
  try {
    size = (await stat(path)).size;
  } catch {
    return new Response(null, { status: 404 });
  }
  const type = TYPES[extname(path).slice(1).toLowerCase()] ?? "application/octet-stream";
  const base: Record<string, string> = { "Content-Type": type, "Accept-Ranges": "bytes", "Cache-Control": "no-store" };
  const range = parseRange(request.headers.get("range"), size);
  if (range === "unsatisfiable") {
    return new Response(null, { status: 416, headers: { ...base, "Content-Range": `bytes */${size}` } });
  }
  const [start, end] = range === "none" ? [0, size - 1] : range;
  const length = size === 0 ? 0 : end - start + 1;
  const headers: Record<string, string> = { ...base, "Content-Length": String(length) };
  if (range !== "none") headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
  const status = range === "none" ? 200 : 206;
  if (request.method === "HEAD" || length === 0) return new Response(null, { status, headers });
  const body = Readable.toWeb(createReadStream(path, { start, end })) as unknown as ReadableStream<Uint8Array>;
  return new Response(body, { status, headers });
}
