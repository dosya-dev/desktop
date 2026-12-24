// The dialogs behind the Files right-click menu, for pages that are not the
// Files browser (the Album feeds). The Files browser keeps the same dialogs
// inline because they share its folder, selection and trash state; this is
// the file-only subset, built on the same modals and endpoints:
// Share, Get info, Rename, Copy/Move to a folder, Lock, Hide, Delete (with a
// Live Photo's video), Report, Comments, Version history, Upload new version,
// Open in system app, Open in editor and Download.
//
// Left out because they need folder context Album does not have: nothing in
// the file menu - Album shows every file item; "paste into a folder" and the
// folder branch of the menu are Files-only.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api, ApiError } from "@/lib/api-client";
import { autoDir } from "@/lib/bidi-ui";
import { nameError } from "@/lib/policy-error";
import { liveTwinIdOf } from "@/lib/live-photos";
import { LIBRARY_QUERY_ROOT, type LibraryItem } from "@/lib/library-request";
import { ALBUMS_QUERY_ROOT } from "@/lib/use-albums";
import { isUploadCancelled, uploadFileInParts } from "@/lib/upload-in-parts";
import { runUpload } from "@/lib/upload-run";
import { uploadTransport } from "@/lib/upload-transport";
import { useT } from "@/lib/i18n";
import { richText } from "@/lib/rich-text";
import { Modal } from "@/components/files/Modal";
import { FolderPickerModal } from "@/components/files/FolderPickerModal";
import { FileDetailPanel } from "@/components/files/FileDetailPanel";
import { LockModal, type LockTarget } from "@/components/files/LockModal";
import { HideModal } from "@/components/files/HideModal";
import { FileInfoDialog, type InfoTarget } from "@/components/files/FileInfoDialog";
import { ShareModal, type ShareTarget } from "@/components/files/ShareModal";
import { downloadViaDialog } from "@/components/files/FileViewer";
import { ReportDialog } from "@/components/safety/ReportDialog";
import type { ReportTarget } from "@/lib/safety-api";
import type { FileMenuHandlers } from "@/components/files/FileContextMenu";

export interface FileActionDialogs {
  /** The menu handlers for one file; extra ones (View) come from the caller. */
  handlersFor: (file: LibraryItem) => Omit<FileMenuHandlers, "onView" | "onFavourite">;
  /** The open dialogs; render once, anywhere. */
  element: ReactNode;
}

export function useFileActionDialogs({ wsId, onGone, onChanged, onView }: {
  wsId: string;
  /** The detail panel's View button. */
  onView?: (file: LibraryItem) => void;
  /** Files that left the view (deleted, moved), so the list can drop them now. */
  onGone?: (ids: string[]) => void;
  onChanged?: () => void;
}): FileActionDialogs {
  const t = useT();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [share, setShare] = useState<{ target: ShareTarget; name: string } | null>(null);
  const [info, setInfo] = useState<InfoTarget | null>(null);
  const [rename, setRename] = useState<{ id: string; name: string } | null>(null);
  const [renameName, setRenameName] = useState("");
  const [picker, setPicker] = useState<{ mode: "copy" | "move"; file: LibraryItem } | null>(null);
  const [pickerFolder, setPickerFolder] = useState<string | null>(null);
  const [lock, setLock] = useState<LockTarget | null>(null);
  const [hide, setHide] = useState<{ id: string; name: string; type: "file" } | null>(null);
  const [del, setDel] = useState<LibraryItem | null>(null);
  const [report, setReport] = useState<ReportTarget | null>(null);
  const [panel, setPanel] = useState<{ file: LibraryItem; tab: "info" | "comments"; versions?: boolean } | null>(null);
  const versionInput = useRef<HTMLInputElement | null>(null);
  const versionTarget = useRef<string | null>(null);
  const refresh = useCallback(() => {
    void qc.invalidateQueries({ queryKey: ["files"] });
    void qc.invalidateQueries({ queryKey: [LIBRARY_QUERY_ROOT] });
    // Albums grid, Places and Trip/Story bodies list the same files.
    void qc.invalidateQueries({ queryKey: [ALBUMS_QUERY_ROOT, wsId] });
    onChanged?.();
  }, [qc, wsId, onChanged]);
  const fail = (e: unknown, fallback: string) => toast.error(e instanceof ApiError ? autoDir(e.message) : e instanceof Error ? e.message : fallback);
  const twinOf = (f: LibraryItem) => liveTwinIdOf(f, (id) => api.get(`/api/files/${id}`));

  const renameMut = useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) => {
      const problem = nameError(name, "file");
      if (problem) throw new Error(problem);
      return api.put(`/api/files/${id}/rename`, { name });
    },
    onSuccess: () => { refresh(); setRename(null); toast.success(t("files.label.renamed")); },
    onError: (e) => fail(e, t("common.error.renameFailed")),
  });

  const { data: tree, isLoading: treeLoading, isError: treeFailed, error: treeError, refetch: refetchTree } = useQuery({
    queryKey: ["folders-tree", wsId],
    queryFn: () => api.get<{ ok: boolean; folders: { id: string; name: string; parent_id: string | null; file_count: number }[] }>(`/api/folders/tree?workspace_id=${wsId}`),
    enabled: !!wsId && !!picker,
  });
  const pick = useMutation({
    mutationFn: async ({ mode, file, target }: { mode: "copy" | "move"; file: LibraryItem; target: string | null }) => {
      const call = (id: string) => (mode === "copy" ? api.post(`/api/files/${id}/copy`, { folder_id: target }) : api.put(`/api/files/${id}/move`, { folder_id: target }));
      await call(file.id);
      const twin = await twinOf(file);
      // A Live Photo goes as a pair; a refusal for the video is a warning, the photo already went.
      if (twin) {
        try { await call(twin); } catch (e) {
          // One that is in the folder already has nothing left to do.
          if (e instanceof ApiError && e.data?.code === "same_place") return;
          toast.warning(mode === "copy" ? t("files.error.photoCopiedButVideoCouldNotBeCopied") : t("files.error.countLivePhotoVideosCouldNotBeMoved", { count: 1 }));
        }
      }
    },
    onSuccess: (_d, v) => {
      refresh();
      toast.success(v.mode === "copy" ? t("files.label.copiedSuccessfully") : t("files.status.movedSuccessfully"));
      setPicker(null); setPickerFolder(null);
    },
    onError: (e, v) => fail(e, t(v.mode === "copy" ? "common.error.copyFailed" : "common.error.moveFailed")),
  });

  const del_ = useMutation({
    mutationFn: async (f: LibraryItem) => {
      const twin = await twinOf(f);
      // trash_only: a plain DELETE erases a file that is in the trash already.
      await api.delete(`/api/files/${f.id}?trash_only=1`);
      if (twin) {
        try { await api.delete(`/api/files/${twin}?trash_only=1`); } catch { toast.warning(t("files.error.photoDeletedButVideoCouldNotBeDeleted")); }
      }
      return twin;
    },
    onSuccess: (twin, f) => {
      onGone?.([f.id, ...(twin ? [twin] : [])]);
      toast.success(t("files.heading.deleted"));
      refresh();
      setDel(null);
    },
    onError: (e) => fail(e, t("common.error.deleteFailed")),
  });

  const uploadVersion = async (fileId: string, file: File) => runUpload(async (signal) => {
    try {
      await uploadFileInParts(
        { file, fileName: file.name, mimeType: file.type, workspaceId: wsId, fileId, lastModifiedMs: file.lastModified, signal },
        uploadTransport,
      );
      if (signal.aborted) return;
      toast.success(t("files.label.versionUploaded"), { description: t("files.description.theFileNowPointsToYourNewVersion") });
      refresh();
    } catch (err) {
      if (signal.aborted || isUploadCancelled(err)) return;
      const why = err instanceof ApiError && err.message ? autoDir(err.message) : err instanceof Error && err.message ? err.message : t("files.error.theNewVersionCouldNotBeUploaded");
      toast.error(t("common.error.uploadFailed"), { description: why });
    }
  });

  const handlersFor = (f: LibraryItem): Omit<FileMenuHandlers, "onView" | "onFavourite"> => ({
    onOpenInEditor: () => navigate(`/editor/${f.id}`),
    onEditText: () => navigate(`/text-editor/${f.id}`, { state: { back: true } }),
    onDownload: () => { void downloadViaDialog(f); },
    onShare: () => setShare({ target: { kind: "file", fileIds: [f.id] }, name: f.name }),
    onComments: () => setPanel({ file: f, tab: "comments" }),
    onInfo: () => setInfo({ type: "file", item: f }),
    onRename: () => { setRename({ id: f.id, name: f.name }); setRenameName(f.name); },
    onCopy: () => { setPicker({ mode: "copy", file: f }); setPickerFolder(null); },
    onMove: () => { setPicker({ mode: "move", file: f }); setPickerFolder(null); },
    onOpenInSystemApp: () => {
      window.electronAPI.openFile(f.id, f.name).catch(() => toast.error(t("files.error.failedToOpenFile")));
    },
    onUploadVersion: () => { versionTarget.current = f.id; versionInput.current?.click(); },
    onVersionHistory: () => setPanel({ file: f, tab: "info", versions: true }),
    onLock: () => setLock({ id: f.id, name: f.name, type: "file", size_bytes: f.size_bytes, extension: f.extension, lock_mode: f.lock_mode }),
    onHide: () => setHide({ id: f.id, name: f.name, type: "file" }),
    onDelete: () => setDel(f),
    onReport: () => setReport({ type: "file", id: f.id, name: f.name, workspaceId: wsId }),
  });

  const element = (
    <>
      {share && <ShareModal open target={share.target} name={share.name} workspaceId={wsId} onClose={() => { setShare(null); refresh(); }} />}
      {lock && <LockModal open target={lock} onClose={() => setLock(null)} onDone={refresh} />}
      {hide && <HideModal open target={hide} workspaceId={wsId} onClose={() => setHide(null)} onDone={refresh} />}
      {info && <FileInfoDialog target={info} onClose={() => setInfo(null)} />}
      {report && <ReportDialog target={report} onClose={() => setReport(null)} />}
      {rename && (
        <Modal onClose={() => setRename(null)}>
          <h3 className="mb-4 text-lg font-semibold">{t("files.heading.rename")}</h3>
          <input
            type="text"
            value={renameName}
            onChange={(e) => setRenameName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && renameName && renameMut.mutate({ id: rename.id, name: renameName })}
            aria-label={t("common.label.name")}
            autoFocus
            className="mb-4 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:border-[var(--color-primary)]"
            style={{ borderColor: "var(--color-border)" }}
          />
          <div className="flex justify-end gap-2">
            <button onClick={() => setRename(null)} className="rounded-lg border px-4 py-2 text-sm" style={{ borderColor: "var(--color-border)" }}>{t("common.cancel")}</button>
            <button
              data-confirm-rename
              onClick={() => renameName && renameMut.mutate({ id: rename.id, name: renameName })}
              className="rounded-lg px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)]"
              style={{ background: "var(--color-primary)" }}
            >
              {t("common.action.rename")}
            </button>
          </div>
        </Modal>
      )}
      {del && (
        <Modal onClose={() => setDel(null)} role="alertdialog">
          <h3 className="m-0 text-lg font-semibold">{t("files.heading.deleteItemCount", { count: 1 })}</h3>
          <p data-delete-sentence className="mt-1 break-all text-sm text-[var(--color-text-secondary)]">
            {richText(t, "files.description.areYouSureYouWantToDeleteName", {}, { name: <strong>{del.name}</strong> })}
          </p>
          <div className="mt-5 flex justify-end gap-2">
            <button data-autofocus onClick={() => setDel(null)} className="rounded-lg border px-4 py-2 text-sm" style={{ borderColor: "var(--color-border)" }}>{t("common.cancel")}</button>
            <button data-confirm-delete disabled={del_.isPending} onClick={() => del_.mutate(del)} className="rounded-lg bg-[var(--color-danger)] px-4 py-2 text-sm font-medium text-white hover:opacity-90">{t("common.delete")}</button>
          </div>
        </Modal>
      )}
      {picker && (
        <FolderPickerModal
          title={t(picker.mode === "copy" ? "files.tooltip.copyCopyTargetName" : "files.tooltip.moveMoveTargetName", picker.mode === "copy" ? { copyTargetName: picker.file.name } : { moveTargetName: picker.file.name })}
          actionLabel={picker.mode === "copy" ? t("files.action.copyHere") : t("files.action.moveHere")}
          folders={tree?.folders ?? []}
          loading={treeLoading}
          failed={treeFailed && !tree}
          error={treeError}
          onRetry={() => { void refetchTree(); }}
          selectedId={pickerFolder}
          isPending={pick.isPending}
          onSelect={setPickerFolder}
          onConfirm={() => pick.mutate({ mode: picker.mode, file: picker.file, target: pickerFolder })}
          onClose={() => { setPicker(null); setPickerFolder(null); }}
        />
      )}
      {panel && (
        <FileDetailPanel
          key={`${panel.file.id}:${panel.tab}:${panel.versions ? "v" : ""}`}
          file={panel.file}
          workspaceId={wsId}
          initialTab={panel.tab}
          showVersions={panel.versions}
          onClose={() => setPanel(null)}
          onCopy={() => { setPicker({ mode: "copy", file: panel.file }); setPickerFolder(null); }}
          onDelete={() => setDel(panel.file)}
          onShare={(id, name) => setShare({ target: { kind: "file", fileIds: [id] }, name })}
          onView={(f) => { setPanel(null); onView?.(f as LibraryItem); }}
          onRefresh={refresh}
        />
      )}
      <input
        ref={versionInput}
        type="file"
        data-version-input
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          const id = versionTarget.current;
          if (file && id) void uploadVersion(id, file);
          versionTarget.current = null;
          e.target.value = "";
        }}
      />
    </>
  );

  return { handlersFor, element };
}
