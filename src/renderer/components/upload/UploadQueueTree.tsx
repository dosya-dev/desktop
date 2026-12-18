import { useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { Check, ChevronRight, Loader2, AlertCircle, RefreshCw, X } from "lucide-react";
import { FileIcon, FolderIcon } from "@/components/files/FileIcon";
import { formatBytes } from "@/lib/format";
import { useT } from "@/lib/i18n";
import {
  buildUploadTree, visibleRows, countRows, type UploadFolderNode, type UploadLeaf,
} from "@/lib/upload-tree";
import { useAutoDir } from "@/lib/bidi-ui";
import { useWindowedRows } from "@/lib/use-windowed-rows";

export interface UploadQueueItem {
  file: File;
  id: string;
  status: "pending" | "uploading" | "done" | "error";
  progress: number; // 0-100 byte-level
  bytesUploaded: number;
  error?: string;
  /** The server's own sentence (takes its own direction), not a translation. */
  errorRaw?: boolean;
  // Destination captured at enqueue time. Uploads must never retarget when
  // the active workspace/folder changes mid-queue. The location is not part of
  // this: files land wherever the workspace was created, which no upload can
  // override.
  workspaceId: string;
  folderId: string | null;
  /** Folder path inside a folder upload ("Photos/2024"); "" for a loose file. */
  relativePath: string;
  /** The new file's id once done (the upload-finished notification's "Copy link"). */
  fileId?: string | null;
}

/**
 * Past this many rows only the top-level folders start open: a 2,000-file drop
 * expanded in full is the flat list this view exists to replace.
 */
const OPEN_ALL_LIMIT = 50;

const STATE: Record<UploadQueueItem["status"], UploadLeaf["state"]> = {
  pending: "pending", uploading: "active", done: "done", error: "error",
};

const toLeaf = (item: UploadQueueItem): UploadLeaf => ({
  path: item.relativePath,
  size: item.file.size,
  bytesDone: item.bytesUploaded,
  state: STATE[item.status],
});

const INDENT = 18;

/**
 * A counts line whose "N failed" tail is red. The line with the failures is
 * one catalog message; when it starts with the line without them (English,
 * Turkish) the rest is the tail to colour, otherwise the whole line shows
 * plain rather than splitting the sentence.
 */
export function CountsLine({ base, withFailed }: { base: string; withFailed: string | null }): ReactNode {
  if (withFailed === null) return base;
  if (!withFailed.startsWith(base)) return withFailed;
  return (
    <>
      {base}
      <span className="text-[var(--color-danger)]">{withFailed.slice(base.length)}</span>
    </>
  );
}

export function UploadQueueTree({
  queue,
  onRetry,
  onRemove,
}: {
  queue: UploadQueueItem[];
  onRetry: (ids: string[]) => void;
  onRemove: (ids: string[]) => void;
}) {
  const tree = useMemo(() => buildUploadTree(queue, toLeaf), [queue]);
  // Only what the user toggled is stored; everything else follows the default,
  // so folders arriving later in a long upload pick up the right state.
  const [toggled, setToggled] = useState<Map<string, boolean>>(new Map());
  // Counted, not built: this ran a whole second visibleRows per flush.
  const openAll = useMemo(() => countRows(tree) <= OPEN_ALL_LIMIT, [tree]);
  const isOpen = useCallback(
    (f: UploadFolderNode<UploadQueueItem>) => toggled.get(f.path) ?? (openAll || !f.path.includes("/")),
    [toggled, openAll],
  );
  const toggle = (f: UploadFolderNode<UploadQueueItem>) =>
    setToggled((prev) => new Map(prev).set(f.path, !isOpen(f)));

  const rows = useMemo(() => visibleRows(tree, isOpen), [tree, isOpen]);
  const t = useT();

  // A big drop lists thousands of rows: past the threshold only the ones in
  // view (the box is max-h-80) are mounted.
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const rowKey = (i: number) => {
    const node = rows[i].node;
    return node.kind === "folder" ? `d:${node.path}` : node.item.id;
  };
  const win = useWindowedRows({
    count: rows.length,
    scroller,
    estimate: () => 42,
    getKey: rowKey,
  });

  // Keyboard, the ARIA tree pattern: one Tab stop (roving tabindex), Up/Down
  // between visible rows, Right opens a folder or steps into it, Left closes
  // it or steps out to its parent, Enter/Space toggle, Home/End jump. Tab from
  // a row reaches that row's own Retry/Remove buttons.
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const keyIndex = useMemo(() => {
    const m = new Map<string, number>();
    rows.forEach((r, i) => m.set(r.node.kind === "folder" ? `d:${r.node.path}` : r.node.item.id, i));
    return m;
  }, [rows]);
  const tabKey = focusKey !== null && keyIndex.has(focusKey) ? focusKey : rows.length > 0 ? rowKey(0) : null;
  const pendingFocus = useRef<string | null>(null);
  const rowElement = (key: string): HTMLElement | null => {
    for (const el of scroller?.querySelectorAll<HTMLElement>("[data-tree-key]") ?? []) {
      if (el.getAttribute("data-tree-key") === key) return el;
    }
    return null;
  };
  const focusRow = (i: number) => {
    const key = rowKey(i);
    setFocusKey(key);
    const el = rowElement(key);
    if (el) { el.focus(); return; }
    pendingFocus.current = key;
    win.scrollToIndex(i);
  };
  useLayoutEffect(() => {
    const key = pendingFocus.current;
    if (key === null) return;
    const el = rowElement(key);
    if (el) { pendingFocus.current = null; el.focus(); }
  });

  const onTreeKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    // Keys on a row's own buttons are theirs.
    if (target.getAttribute("role") !== "treeitem") return;
    const i = keyIndex.get(target.getAttribute("data-tree-key") ?? "");
    if (i === undefined) return;
    const { node, depth } = rows[i];
    const last = rows.length - 1;
    let to = -1;
    switch (e.key) {
      case "ArrowDown": to = Math.min(last, i + 1); break;
      case "ArrowUp": to = Math.max(0, i - 1); break;
      case "Home": to = 0; break;
      case "End": to = last; break;
      case "ArrowRight":
      case "ArrowLeft": {
        // Right steps in, Left steps out - mirrored in a right-to-left layout.
        const rtl = getComputedStyle(target).direction === "rtl";
        const inward = (e.key === "ArrowRight") !== rtl;
        if (node.kind === "folder" && inward !== isOpen(node)) { e.preventDefault(); toggle(node); return; }
        if (inward) { if (node.kind === "folder" && rows[i + 1]?.depth > depth) to = i + 1; }
        else for (let j = i - 1; j >= 0; j--) if (rows[j].depth === depth - 1) { to = j; break; }
        if (to < 0) { e.preventDefault(); return; }
        break;
      }
      case "Enter":
      case " ":
        if (node.kind === "folder") { e.preventDefault(); toggle(node); }
        return;
      default:
        return;
    }
    e.preventDefault();
    focusRow(to);
  };

  return (
    // eslint-disable-next-line jsx-a11y/interactive-supports-focus -- roving tabindex: the treeitems take focus, not the tree
    <div ref={setScroller} className="max-h-80 overflow-auto" role="tree" aria-label={t("upload.heading.uploadQueue")} onKeyDown={onTreeKey}>
      <div ref={win.boxRef} className="space-y-0.5" style={win.windowed ? { paddingTop: win.padTop, paddingBottom: win.padBottom } : undefined}>
      {win.rows.map(({ index }) => {
        const { node, depth, setSize, posInSet } = rows[index];
        // Where the row sits in the tree, since a big drop mounts only a few.
        const pos = { level: depth + 1, setSize, posInSet };
        return node.kind === "folder" ? (
          <FolderRow
            key={`d:${node.path}`}
            index={index}
            measure={win.measure}
            pos={pos}
            treeKey={`d:${node.path}`}
            tabbable={tabKey === `d:${node.path}`}
            onFocusRow={setFocusKey}
            folder={node}
            depth={depth}
            open={isOpen(node)}
            onToggle={() => toggle(node)}
            onRetry={() => onRetry(node.items.filter((i) => i.status === "error").map((i) => i.id))}
            onRemove={() => onRemove(node.items.filter((i) => i.status !== "done").map((i) => i.id))}
          />
        ) : (
          <FileRow
            key={node.item.id}
            index={index}
            measure={win.measure}
            pos={pos}
            treeKey={node.item.id}
            tabbable={tabKey === node.item.id}
            onFocusRow={setFocusKey}
            item={node.item}
            depth={depth}
            onRetry={() => onRetry([node.item.id])}
            onRemove={() => onRemove([node.item.id])}
          />
        );
      })}
      </div>
    </div>
  );
}

/** Windowing hooks for a row: its index and the measuring ref. */
interface RowSlot {
  index: number;
  measure: (el: Element | null) => void;
  pos: { level: number; setSize: number; posInSet: number };
  /** The row's key in the tree's roving focus, and whether it holds the Tab stop. */
  treeKey: string;
  tabbable: boolean;
  onFocusRow: (key: string) => void;
}

/** A treeitem's focus props: in the Tab order only while it is the tree's current row. */
function rowFocusProps(slot: RowSlot) {
  return {
    "data-tree-key": slot.treeKey,
    tabIndex: slot.tabbable ? 0 : -1,
    onFocus: (e: React.FocusEvent<HTMLElement>) => { if (e.target === e.currentTarget) slot.onFocusRow(slot.treeKey); },
  };
}

const ROW_FOCUS = "focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-primary)]";
/** A row's action buttons: shown on hover, and while the row or a button in it has keyboard focus. */
const ROW_ACTIONS = "shrink-0 flex gap-0.5 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 group-has-[:focus-visible]:opacity-100 transition-opacity";

function FolderRow({
  index, measure, pos, folder, depth, open, onToggle, onRetry, onRemove, ...slot
}: RowSlot & {
  folder: UploadFolderNode<UploadQueueItem>;
  depth: number;
  open: boolean;
  onToggle: () => void;
  onRetry: () => void;
  onRemove: () => void;
}) {
  const ownDir = useAutoDir();
  const pct = folder.totalBytes > 0 ? Math.round((folder.doneBytes / folder.totalBytes) * 100) : 0;
  const finished = folder.doneCount === folder.fileCount;
  const unfinished = folder.fileCount - folder.doneCount;
  const t = useT();
  const counts = { doneCount: folder.doneCount, fileCount: folder.fileCount, totalBytes: formatBytes(folder.totalBytes) };
  return (
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/interactive-supports-focus -- tabIndex comes from rowFocusProps; Enter and arrows are handled by the tree's onTreeKey
    <div
      ref={measure}
      data-index={index}
      // eslint-disable-next-line jsx-a11y/role-has-required-aria-props -- ARIA 1.2 does not require aria-selected on treeitem, and this tree has no selection
      role="treeitem"
      aria-level={pos.level}
      aria-setsize={pos.setSize}
      aria-posinset={pos.posInSet}
      aria-expanded={open}
      aria-label={folder.name}
      {...rowFocusProps({ index, measure, pos, ...slot })}
      className={`group flex items-center gap-2 rounded-lg px-3 py-2 text-sm hover:bg-[var(--color-bg-secondary)] cursor-pointer select-none ${ROW_FOCUS}`}
      style={{ paddingInlineStart: `${12 + depth * INDENT}px` }}
      onClick={onToggle}
    >
      <ChevronRight
        size={14}
        className={`shrink-0 text-[var(--color-text-muted)] transition-transform duration-150 ${open ? "rotate-90" : "rtl:rotate-180"}`}
      />
      <FolderIcon fileCount={folder.fileCount} size={16} />
      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between gap-2">
          <span dir={ownDir} className="min-w-0 truncate font-medium" title={folder.name}>{folder.name}</span>
          <span className="text-xs text-[var(--color-text-muted)] shrink-0">
            <CountsLine
              base={t("upload.label.donecountFileCountFilesTotalBytes", counts)}
              withFailed={folder.errorCount > 0
                ? t("upload.error.donecountFileCountFilesTotalBytesErrorCountFailed", { ...counts, errorCount: folder.errorCount })
                : null}
            />
          </span>
        </div>
        {!finished && (
          <div role="progressbar" aria-label={folder.name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} className="mt-1 h-1 w-full rounded-full bg-[var(--color-border)]">
            <div
              className="h-1 rounded-full transition-[width] duration-300"
              style={{
                width: `${Math.max(pct, 1)}%`,
                background: folder.errorCount > 0 && folder.activeCount === 0 ? "var(--color-danger)" : "var(--color-primary)",
              }}
            />
          </div>
        )}
      </div>
      {finished ? (
        <Check size={16} className="text-[var(--color-primary-text)] shrink-0" />
      ) : (
        <div className={ROW_ACTIONS}>
          {folder.errorCount > 0 && (
            <button
              tabIndex={slot.tabbable ? 0 : -1}
              onClick={(e) => { e.stopPropagation(); onRetry(); }}
              className="rounded p-1 text-[var(--color-text-muted)] hover:text-[var(--color-primary-text)]"
              title={t("upload.tooltip.retryFailedInThisFolder")}
            >
              <RefreshCw size={13} />
            </button>
          )}
          {unfinished > 0 && (
            <button
              tabIndex={slot.tabbable ? 0 : -1}
              onClick={(e) => { e.stopPropagation(); onRemove(); }}
              className="rounded p-1 text-[var(--color-text-muted)] hover:text-[var(--color-danger)]"
              title={t("upload.tooltip.removeThisFolderSUnfinishedUploads")}
            >
              <X size={13} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function FileRow({
  index, measure, pos, item, depth, onRetry, onRemove, ...slot
}: RowSlot & {
  item: UploadQueueItem;
  depth: number;
  onRetry: () => void;
  onRemove: () => void;
}) {
  const ownDir = useAutoDir();
  const t = useT();
  return (
    <div
      ref={measure}
      data-index={index}
      // eslint-disable-next-line jsx-a11y/role-has-required-aria-props -- ARIA 1.2 does not require aria-selected on treeitem, and this tree has no selection
      role="treeitem"
      aria-level={pos.level}
      aria-setsize={pos.setSize}
      aria-posinset={pos.posInSet}
      {...rowFocusProps({ index, measure, pos, ...slot })}
      className={`group flex items-center gap-3 rounded-lg px-3 py-2 text-sm hover:bg-[var(--color-bg-secondary)] ${ROW_FOCUS}`}
      // A file sits under its folder's name, past where the chevron would be.
      style={{ paddingInlineStart: `${12 + depth * INDENT + (depth > 0 ? 22 : 0)}px` }}
    >
      {/* Status icon */}
      {item.status === "done" ? (
        <Check size={16} className="text-[var(--color-primary-text)] shrink-0" />
      ) : item.status === "uploading" ? (
        <Loader2 size={16} className="animate-spin text-[var(--color-primary-text)] shrink-0" />
      ) : item.status === "error" ? (
        <AlertCircle size={16} className="text-[var(--color-danger)] shrink-0" />
      ) : (
        <FileIcon name={item.file.name} size={16} className="shrink-0" />
      )}

      {/* File info + progress */}
      <div className="flex-1 min-w-0">
        <div className="flex min-w-0 items-center justify-between">
          <span dir={ownDir} className="min-w-0 truncate text-sm" title={item.file.name}>{item.file.name}</span>
          <span className="text-xs text-[var(--color-text-muted)] ms-2 shrink-0">
            {item.status === "uploading"
              ? `${formatBytes(item.bytesUploaded)} / ${formatBytes(item.file.size)}`
              : formatBytes(item.file.size)}
          </span>
        </div>
        {/* Per-file progress bar */}
        {item.status === "uploading" && (
          <div role="progressbar" aria-label={item.file.name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(item.progress)} className="mt-1 h-1 w-full rounded-full bg-[var(--color-border)]">
            <div
              className="h-1 rounded-full transition-[width] duration-200"
              style={{ width: `${Math.max(item.progress, 1)}%`, background: "var(--color-primary)" }}
            />
          </div>
        )}
        {item.status === "error" && item.error && (
          <p dir={item.errorRaw ? ownDir : undefined} className="mt-0.5 text-[11px] text-[var(--color-danger)] truncate" title={item.error}>{item.error}</p>
        )}
      </div>

      {/* Actions */}
      <div className={ROW_ACTIONS}>
        {item.status === "error" && (
          <button tabIndex={slot.tabbable ? 0 : -1} onClick={onRetry} className="rounded p-1 text-[var(--color-text-muted)] hover:text-[var(--color-primary-text)]" title={t("common.retry")}>
            <RefreshCw size={13} />
          </button>
        )}
        {(item.status === "pending" || item.status === "uploading" || item.status === "error") && (
          <button tabIndex={slot.tabbable ? 0 : -1} onClick={onRemove} className="rounded p-1 text-[var(--color-text-muted)] hover:text-[var(--color-danger)]" title={t("common.remove")}>
            <X size={13} />
          </button>
        )}
      </div>
    </div>
  );
}
