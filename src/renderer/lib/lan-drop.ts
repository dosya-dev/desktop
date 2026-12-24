/**
 * What was dropped on the LAN Transfer page, files and folders apart.
 *
 * A dropped folder also sits in `dataTransfer.files`, as a phantom file with a
 * size that cannot be read. Uploads walk the folder (dropped-entries.ts); here
 * every file is one save dialog on the other device, so a folder is named and
 * refused instead.
 *
 * Call it from the drop handler itself: `dataTransfer` is empty afterwards.
 */
export function splitDrop(data: DataTransfer): { files: File[]; folders: string[] } {
  const files: File[] = [];
  const folders: string[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== "file") continue;
    const entry = item.webkitGetAsEntry?.();
    if (entry?.isDirectory) {
      folders.push(entry.name);
      continue;
    }
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  if (!files.length && !folders.length) files.push(...Array.from(data.files ?? []));
  return { files, folders };
}
