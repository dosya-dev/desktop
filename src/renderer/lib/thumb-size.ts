import type { ThumbSize } from "@/lib/file-url";
import { currentBudget } from "@/lib/resource-budget";

/**
 * The thumbnail size for a tile drawn `cssPx` wide: 512 when the tile covers
 * more than 256 device pixels (a large tile, or a HiDPI screen), else 256.
 * The low tier always gets 256: a 512 WebP decodes to four times the memory.
 */
export function gridThumbSize(cssPx: number): ThumbSize {
  if (currentBudget().tier === "low") return 256;
  const dpr = typeof window !== "undefined" && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
  return cssPx * dpr > 256 ? 512 : 256;
}
