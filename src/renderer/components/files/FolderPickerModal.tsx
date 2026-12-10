// apps/desktop/src/renderer/components/files/FolderPickerModal.tsx
//
// The destination picker the file browser uses for Move and Copy, and the
// archive pane uses for Save. It used to live privately inside FileBrowserPage;
// it moved here unchanged when a second caller needed it.
import { useMemo, useRef } from "react";
import { FolderOpen, Loader2 } from "lucide-react";
import { ErrorState } from "@/components/ErrorState";
import { EmptyState } from "@/components/EmptyState";
import { useResourceBudget } from "@/lib/resource-budget";
import { useVirtualizer } from "@tanstack/react-virtual";
import { FolderIcon } from "@/components/files/FileIcon";
import { useT } from "@/lib/i18n";
import { useAutoDir } from "@/lib/bidi-ui";
import { useDialog } from "@/lib/use-dialog";

export type PickerFolder = { id: string; name: string; parent_id: string | null; file_count: number };

export function FolderPickerModal({
  title,
  actionLabel,
  folders,
  selectedId,
  excludeId,
  isPending,
  onSelect,
  onConfirm,
  onClose,
  loading = false,
  failed = false,
  error,
  onRetry,
}: {
  title: string;
  actionLabel: string;
  folders: { id: string; name: string; parent_id: string | null; file_count: number }[];
  selectedId: string | null;
  excludeId?: string;
  isPending: boolean;
  onSelect: (id: string | null) => void;
  onConfirm: () => void;
  onClose: () => void;
  /** The folder list is still on its way: a spinner, never "No folders yet". */
  loading?: boolean;
  /** The folder list did not load: an error with Try again, never "No folders yet". */
  failed?: boolean;
  error?: unknown;
  onRetry?: () => void;
}) {
  const ownDir = useAutoDir();
  const t = useT();
  const dialog = useDialog(onClose);
  type Folder = { id: string; name: string; parent_id: string | null; file_count: number };

  // Flatten the (always-expanded) tree into a single ordered list ONCE, in
  // O(n) via a children map - the old code re-filtered the whole array at every
  // node (O(n²)) and rendered every folder unconditionally. Row 0 is the
  // synthetic "Root" option so the whole thing virtualizes uniformly.
  const rows = useMemo(() => {
    const childrenMap = new Map<string | null, Folder[]>();
    for (const f of folders) {
      if (f.id === excludeId) continue; // drop the excluded folder (and thus its subtree)
      const arr = childrenMap.get(f.parent_id);
      if (arr) arr.push(f);
      else childrenMap.set(f.parent_id, [f]);
    }
    const out: { folder: Folder | null; depth: number }[] = [{ folder: null, depth: 0 }];
    const walk = (parentId: string | null, depth: number) => {
      for (const f of childrenMap.get(parentId) ?? []) {
        out.push({ folder: f, depth });
        walk(f.id, depth + 1);
      }
    };
    walk(null, 0);
    return out;
  }, [folders, excludeId]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const { virtualOverscanRows } = useResourceBudget();
  const ROW_H = 36;
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_H,
    // Text-only rows are cheap, so four times the budget's cushion.
    overscan: virtualOverscanRows * 4,
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30">
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- stops clicks reaching the backdrop; not an interaction (Escape and Tab live in useDialog) */}
      <div
        {...dialog}
        className="mx-4 w-full min-w-0 max-w-sm rounded-xl bg-[var(--color-bg)] shadow-xl outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="border-b px-5 py-4" style={{ borderColor: "var(--color-border)" }}>
          {/* The title quotes the item's name ("Move "<name>""), and a long
              name with no spaces is one unbreakable word that ran past the
              dialog's border. Break it anywhere, cap it at three lines, and
              keep the whole title in the tooltip. Truncating instead would
              cut the verb off in languages that put it after the name. */}
          <h3 className="line-clamp-3 text-lg font-semibold [overflow-wrap:anywhere]" title={title}>{title}</h3>
          <p className="text-xs text-[var(--color-text-muted)]">{t("common.label.selectDestinationFolder")}</p>
        </div>

        <div ref={scrollRef} className="max-h-72 overflow-y-auto p-2">
          <div style={{ height: virtualizer.getTotalSize(), position: "relative", width: "100%" }}>
            {virtualizer.getVirtualItems().map((vi) => {
              const row = rows[vi.index];
              const isRoot = row.folder === null;
              const id = isRoot ? null : row.folder!.id;
              const selected = selectedId === id;
              return (
                <button
                  key={vi.key}
                  onClick={() => onSelect(id)}
                  className={`absolute inset-s-0 flex w-full items-center gap-2.5 rounded-lg pe-3 text-sm transition-colors ${
                    selected
                      ? "bg-[var(--color-primary)]/10 font-medium text-[var(--color-primary-text)]"
                      : "hover:bg-[var(--color-bg-secondary)]"
                  }`}
                  style={{
                    top: 0,
                    height: ROW_H,
                    transform: `translateY(${vi.start}px)`,
                    paddingInlineStart: `${12 + (isRoot ? 0 : row.depth * 20)}px`,
                  }}
                >
                  <FolderIcon fileCount={isRoot ? 1 : row.folder!.file_count} size={16} className="shrink-0" />
                  <span dir={isRoot ? undefined : ownDir} className="min-w-0 truncate" title={isRoot ? undefined : row.folder!.name}>{isRoot ? t("common.label.rootTopLevel") : row.folder!.name}</span>
                </button>
              );
            })}
          </div>

          {loading ? (
            <div className="flex justify-center py-4" aria-busy="true" data-testid="folder-picker-loading">
              <Loader2 size={16} className="animate-spin text-[var(--color-text-muted)]" />
            </div>
          ) : failed ? (
            <ErrorState compact testId="folder-picker-error" icon={FolderOpen} cards="files" error={error} onRetry={onRetry} />
          ) : folders.length === 0 && (
            <EmptyState
              size="compact"
              testId="folder-picker-empty"
              icon={FolderOpen}
              cards="files"
              title={t("common.empty.noFoldersYet")}
              body={t("files.empty.folderPickerBody")}
            />
          )}
        </div>

        <div className="flex justify-end gap-2 border-t px-5 py-4" style={{ borderColor: "var(--color-border)" }}>
          <button
            onClick={onClose}
            className="rounded-lg border px-4 py-2 text-sm"
            style={{ borderColor: "var(--color-border)" }}
          >
            {t("common.cancel")}
          </button>
          <button
            onClick={onConfirm}
            disabled={isPending}
            className="rounded-lg px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)] disabled:opacity-50"
            style={{ background: "var(--color-primary)" }}
          >
            {isPending ? t("common.status.working") : actionLabel}
          </button>
        </div>
      </div>
      <div className="fixed inset-0 -z-10" aria-hidden="true" onClick={onClose} />
    </div>
  );
}
