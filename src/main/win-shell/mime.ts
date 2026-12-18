/**
 * MIME type from a file name, for uploads that start from a path (File
 * Explorer's "Upload to dosya", Send To) rather than a browser File, which
 * would carry Chromium's own type. Copied from apps/api/src/lib/mime.ts
 * (desktop vendors rather than imports app code); the server stores the type
 * the client sends, so an unknown one would make a photo an octet-stream.
 */
const MIME_MAP: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".tiff": "image/tiff",
  ".tif": "image/tiff",
  ".avif": "image/avif",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".avi": "video/x-msvideo",
  ".mkv": "video/x-matroska",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".m4a": "audio/mp4",
  ".pdf": "application/pdf",
  ".epub": "application/epub+zip",
  ".mobi": "application/x-mobipocket-ebook",
  ".azw": "application/vnd.amazon.ebook",
  ".azw3": "application/vnd.amazon.ebook",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".vcf": "text/vcard",
  ".vcard": "text/vcard",
  ".json": "application/json",
  ".xml": "application/xml",
  ".md": "text/markdown",
  ".sql": "text/plain",
  ".log": "text/plain",
  ".yaml": "text/plain",
  ".yml": "text/plain",
  ".zip": "application/zip",
  ".rar": "application/vnd.rar",
  ".7z": "application/x-7z-compressed",
  ".tar": "application/x-tar",
  ".gz": "application/gzip",
  ".iso": "application/x-iso9660-image",
  ".img": "application/octet-stream",
  ".js": "text/plain",
  ".ts": "text/plain",
  ".py": "text/plain",
  ".html": "text/plain",
  ".css": "text/plain",
  ".svg": "image/svg+xml",
};

export function mimeForName(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  return MIME_MAP[name.slice(dot).toLowerCase()] ?? "";
}
