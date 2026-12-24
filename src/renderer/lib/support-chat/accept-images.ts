import { toast } from "sonner";
import { formatBytes } from "@/lib/format";
import { t } from "@/lib/i18n";

const MAX_BYTES = 5 * 1024 * 1024;
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

/**
 * The attached images plus the new ones the server will take, with a message for each one left out.
 * Picked and pasted images both pass here: one the server refuses fails the whole message.
 */
export function addImages(current: File[], more: File[], max: number): File[] {
  const next = [...current];
  for (const f of more) {
    if (next.length >= max) { toast.error(t("common.error.tooManyFilesInOneGo")); break; }
    if (!IMAGE_TYPES.includes(f.type)) { toast.error(t("common.error.fileTypeNotSupported"), { description: f.name }); continue; }
    if (f.size > MAX_BYTES) {
      toast.error(t("lan-transfer.error.fileTooLarge"), { description: `${f.name} (${formatBytes(f.size)} / ${formatBytes(MAX_BYTES)})` });
      continue;
    }
    next.push(f);
  }
  return next;
}
