/**
 * What a file from a phone may be called on this computer.
 *
 * The phone is a paired device, but it is still the network: it suggests a
 * name and nothing more. The result is always one path segment, and only ever
 * a photo or video, so a paired phone cannot drop a program into the folder.
 */

const MEDIA_EXTENSIONS = new Set([
  "heic", "heif", "hif", "jpg", "jpeg", "png", "gif", "webp", "avif", "jxl", "tif", "tiff", "bmp",
  "dng", "raw", "cr2", "cr3", "nef", "arw", "raf", "orf", "rw2", "srw", "pef",
  "mov", "mp4", "m4v", "3gp", "3g2", "avi", "mkv", "webm", "mpg", "mpeg", "mts", "m2ts", "hevc",
]);

export type FileKind = "original" | "alternate" | "pairedVideo" | "edited" | "editedVideo";
export const FILE_KINDS: readonly FileKind[] = ["original", "alternate", "pairedVideo", "edited", "editedVideo"];

const WINDOWS_DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

/** One path segment without anything a file system or a reader trips over. */
export function safeSegment(raw: string, fallback: string): string {
  const cleaned = [...raw
    .normalize("NFC")
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")]
    .slice(0, 80)
    .join("")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  if (!cleaned) return fallback;
  return WINDOWS_DEVICE.test(cleaned.split(".")[0]) ? `_${cleaned}` : cleaned;
}

export function stemOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return safeSegment(dot > 0 ? name.slice(0, dot) : name, "photo");
}

/** The extension in the case the phone gave it, or null when it is not a photo or video. */
export function mediaExtension(name: string): string | null {
  const ext = name.slice(name.lastIndexOf(".") + 1);
  return name.includes(".") && MEDIA_EXTENSIONS.has(ext.toLowerCase()) ? ext : null;
}

/** Both halves of a Live Photo share a stem; an edited copy says that it is one. */
export function fileNameFor(stem: string, kind: FileKind, ext: string): string {
  return `${stem}${kind === "edited" || kind === "editedVideo" ? "-edited" : ""}.${ext}`;
}
