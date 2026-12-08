import { useEffect, useState, type CSSProperties } from "react";
import { apiBase } from "@/lib/api-client";
import { useWorkspaceIconVersion, workspaceIconUrl } from "@/lib/workspace-icon-version";
import { useAutoDir } from "@/lib/bidi-ui";

interface BadgeWorkspace {
  id: string;
  icon_initials?: string | null;
  icon_color?: string | null;
  icon_image_url?: string | null;
}

/** WCAG relative luminance of a #rrggbb colour, or null for anything else. */
function luminance(hex: string): number | null {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(((n >> 16) & 255) / 255) + 0.7152 * lin(((n >> 8) & 255) / 255) + 0.0722 * lin((n & 255) / 255);
}

/**
 * Ink for initials on a workspace colour: black or white, whichever reads
 * better. The colour is the user's pick, not the theme's, so the theme's
 * primary label (white in light mode) put white on blue at 3.5:1.
 */
export function inkOn(color: string): string | null {
  const l = luminance(color);
  if (l == null) return null;
  // Pure black, not the theme's near-black: the palette's violet (#8b5cf6) is
  // 4.2:1 against both white and #181818, and 5.0:1 against black.
  return 1.05 / (l + 0.05) >= (l + 0.05) / 0.05 ? "#ffffff" : "#000000";
}

/**
 * A workspace's square badge: its uploaded logo when it has one, otherwise
 * its initials on the workspace colour. Size, radius and type size come from
 * `className`, so each surface keeps its own dimensions. A logo that fails to
 * load falls back to the initials instead of a broken image.
 */
export function WorkspaceBadge({ ws, className = "" }: { ws: BadgeWorkspace | null | undefined; className?: string }) {
  const ownDir = useAutoDir();
  const version = useWorkspaceIconVersion((s) => s.version);
  const src = ws?.icon_image_url ? workspaceIconUrl(apiBase(), ws.id, version) : null;
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  // A new URL (another workspace, or a fresh upload) gets a fresh attempt.
  useEffect(() => setFailedSrc(null), [src]);
  const showImage = !!src && failedSrc !== src;

  const style: CSSProperties = showImage
    ? { background: "var(--color-bg-tertiary)" }
    : ws?.icon_color
      ? { background: ws.icon_color, color: inkOn(ws.icon_color) ?? undefined }
      : { background: "var(--color-primary)" };

  return (
    <div
      dir={ownDir}
      className={`flex shrink-0 items-center justify-center overflow-hidden font-semibold text-[var(--color-primary-fg)] ${className}`}
      style={style}
    >
      {showImage ? (
        <img src={src} alt="" className="h-full w-full object-cover" onError={() => setFailedSrc(src)} />
      ) : (
        ws?.icon_initials || "?"
      )}
    </div>
  );
}
