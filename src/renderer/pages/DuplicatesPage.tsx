import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useDialog } from "@/lib/use-dialog";
import { useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CopyX, Folder, Loader2, Trash2 } from "lucide-react";
import { EmptyState } from "@/components/EmptyState";
import { toast } from "sonner";
import { autoDir, useAutoDir } from "@/lib/bidi-ui";
import { ApiError } from "@/lib/api-client";
import { useWorkspace } from "@/lib/workspace-context";
import { usePermissions } from "@/lib/use-permissions";
import { humanSize, timeAgo } from "@/lib/file-type";
import { leftBehind, moveFilesToTrash } from "@/lib/batch-trash";
import {
  allButNewest, deletionPlan, duplicatesQueryKey, fetchDuplicates,
  fullySelectedGroups, selectedBytes, selectedIds, type DuplicatesResponse,
} from "@/lib/duplicates";
import { useT } from "@/lib/i18n";

/** Poll while the scanner is still draining this workspace's candidates. */
const SCAN_POLL_MS = 15_000;
/** Long enough for a slow link, short enough that nobody waits on a dead one. */
const CHECK_TIMEOUT_MS = 15_000;
/** Nobody reads a question in less. A click that comes sooner was meant for the one before it. */
const READ_MS = 500;

export function DuplicatesPage() {
  const ownDir = useAutoDir();
  const t = useT();
  const { active } = useWorkspace();
  const wsId = active?.id ?? "";
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  // batch-delete accepts either permission (delete_own_files is then scoped
  // to the caller's own uploads server-side). Without both, the button only
  // ever produced the 403 toast below.
  const { can } = usePermissions();
  const canDelete = can("delete_any_file") || can("delete_own_files");

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const query = useQuery({
    queryKey: duplicatesQueryKey(wsId),
    queryFn: () => fetchDuplicates(wsId),
    enabled: !!wsId,
    // Keep polling only while the hash scan has candidates left, so a partial
    // answer completes itself instead of looking final.
    refetchInterval: (q) =>
      ((q.state.data as DuplicatesResponse | undefined)?.scanning.pending ?? 0) > 0
        ? SCAN_POLL_MS
        : false,
  });

  const data = query.data;
  const groups = data?.groups ?? [];
  const pending = data?.scanning.pending ?? 0;
  const live = selectedIds(groups, selected);
  const fullGroups = fullySelectedGroups(groups, selected);
  const bytesSelected = selectedBytes(groups, selected);

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const plan = deletionPlan(groups, selected);
  // What the open question asks, and since when if it took the place of another
  // one: the list can change under it, and the check in runDelete can ask again.
  const question = useRef({ plan, since: -Infinity });
  useLayoutEffect(() => {
    if (confirming && question.current.plan !== plan) question.current = { plan, since: performance.now() };
  }, [confirming, plan]);
  const tooSoon = () => performance.now() - question.current.since < READ_MS;
  const dismiss = () => { if (!tooSoon()) setConfirming(false); };
  const confirmDialog = useDialog(dismiss);

  const onPage = useRef(true);
  useEffect(() => {
    onPage.current = true;
    return () => { onPage.current = false; };
  }, []);

  const askDelete = () => {
    question.current = { plan, since: -Infinity };
    setConfirming(true);
    // This window may have been open for hours: bring the question up to date.
    void query.refetch();
  };

  // Nothing the question was about is left: it closes, and says why.
  const nothingLeft = confirming && live.length === 0;
  useEffect(() => {
    if (!nothingLeft) return;
    setConfirming(false);
    toast.error(t("common.error.deleteFailed"), { description: t("duplicates.error.theSelectedFilesCouldNotBeMovedToTrash") });
  }, [nothingLeft, t]);

  /**
   * The list as the server has it now, on the page as well; null when it does
   * not come in time. Asked of the API directly: a refetch of the query waits
   * while the computer is offline, and the files would go to the trash whenever
   * the connection came back.
   */
  const readList = async () => {
    await queryClient.cancelQueries({ queryKey: duplicatesQueryKey(wsId) });
    const request = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => { resolve(null); request.abort(); }, CHECK_TIMEOUT_MS);
    });
    const fresh = await Promise.race([fetchDuplicates(wsId, request.signal), late]).finally(() => clearTimeout(timer));
    if (!fresh) return null;
    queryClient.setQueryData(duplicatesQueryKey(wsId), fresh);
    return fresh.groups;
  };

  const runDelete = async () => {
    if (tooSoon()) return;
    setConfirming(false);
    setDeleting(true);
    try {
      const now = await readList();
      if (!now) {
        toast.error(t("common.error.deleteFailed"), { description: t("common.error.canTReachTheServerCheckYourConnectionAnd") });
      } else if (deletionPlan(now, selected) !== plan) {
        // Another device or a colleague may have trashed the copy that was to
        // stay. Then the answer was given to another question: send nothing and
        // ask again, with "every copy" where it is true now. Whoever has left
        // the page cannot be asked, but hears that nothing was moved.
        if (onPage.current) setConfirming(true);
        else toast.error(t("common.error.deleteFailed"), { description: t("duplicates.error.theSelectedFilesCouldNotBeMovedToTrash") });
      } else {
        const outcome = await moveFilesToTrash(wsId, live);
        if (outcome.moved === live.length) {
          toast.success(t("duplicates.label.movedToTrash"), { description: t("duplicates.description.fileMovedToTrash", { count: live.length }) });
        } else {
          toast.error(...leftBehind(outcome, t("duplicates.error.theSelectedFilesCouldNotBeMovedToTrash")));
        }
        // After a failed request the selection stays, so it can be sent again.
        if (!outcome.error) setSelected(new Set());
        // Refresh both this page and the file listing - a soft delete changes both.
        // After a partial answer the refetch shows what actually happened.
        queryClient.invalidateQueries({ queryKey: duplicatesQueryKey(wsId) });
        queryClient.invalidateQueries({ queryKey: ["files"] });
      }
    } catch (err) {
      toast.error(t("common.error.deleteFailed"), {
        description: err instanceof ApiError ? autoDir(err.message) : t("duplicates.error.theSelectedFilesCouldNotBeMovedToTrash"),
      });
    }
    setDeleting(false);
  };

  return (
    <div className="space-y-5" data-testid="duplicates-page">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold">{t("duplicates.heading.duplicates")}</h1>
          <p className="text-sm text-[var(--color-text-muted)]">
            {t("duplicates.description.identicalFilesByContentNotByName")}
          </p>
        </div>
        {groups.length > 0 && (
          <div className="flex items-center gap-2">
            <button
              data-testid="dup-select-all-but-newest"
              onClick={() => setSelected(new Set(allButNewest(groups)))}
              className="rounded-lg border px-3 py-2 text-sm"
              style={{ borderColor: "var(--color-border)" }}
            >
              {t("duplicates.action.selectAllButNewest")}
            </button>
            <button
              data-testid="dup-clear"
              onClick={() => setSelected(new Set())}
              disabled={live.length === 0}
              className="rounded-lg border px-3 py-2 text-sm disabled:opacity-40"
              style={{ borderColor: "var(--color-border)" }}
            >
              {t("common.action.clear")}
            </button>
            {canDelete && (
              <button
                data-testid="dup-delete"
                onClick={askDelete}
                disabled={live.length === 0 || deleting}
                className="flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium text-white disabled:opacity-50"
                style={{ background: "var(--color-danger)" }}
              >
                {deleting ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
                {live.length > 0 ? t("duplicates.action.deleteCount", { count: live.length }) : t("common.delete")}
              </button>
            )}
          </div>
        )}
      </div>

      {data && data.total_groups > 0 && (
        <p data-testid="dup-summary" className="text-sm text-[var(--color-text-muted)]">
          {live.length > 0
            ? t("duplicates.description.duplicateGroupReclaimableReclaimableSelectedSizeSelected", {
                totalGroups: data.total_groups, reclaimable: humanSize(data.total_wasted_bytes), selectedSize: humanSize(bytesSelected),
              })
            : t("duplicates.description.duplicateGroupReclaimableReclaimable", {
                totalGroups: data.total_groups, reclaimable: humanSize(data.total_wasted_bytes),
              })}
        </p>
      )}

      {pending > 0 && (
        // Without this an incomplete answer is indistinguishable from a complete
        // one, and "no duplicates" would be a lie told confidently.
        <p data-testid="dup-scanning" className="rounded-lg border px-3 py-2 text-xs text-[var(--color-text-muted)]" style={{ borderColor: "var(--color-border)" }}>
          {t("duplicates.description.stillScanningFileThisListWillFillInAs", { pending })}
        </p>
      )}

      {query.isLoading ? (
        <div className="space-y-3">
          {[1, 2, 3].map((i) => <div key={i} className="h-24 animate-pulse rounded-xl bg-[var(--color-bg-tertiary)]" />)}
        </div>
      ) : query.isError ? (
        <EmptyState
          error
          testId="dup-error"
          icon={CopyX}
          title={t("duplicates.error.couldnTCheckForDuplicates")}
          body={t("duplicates.error.nothingWasDeletedTryAgainInAMoment")}
          primary={{ label: t("common.action.tryAgain"), onClick: () => { void query.refetch(); }, testId: "dup-retry" }}
        />
      ) : groups.length === 0 ? (
        <EmptyState
          testId="dup-empty"
          icon={CopyX}
          title={t("duplicates.empty.noDuplicates")}
          body={t("duplicates.description.nothingInThisWorkspaceIsStoredTwice")}
        />
      ) : (
        <div className="space-y-3">
          {groups.map((g) => (
            <div key={g.content_hash} data-testid={`dup-group-${g.content_hash}`} className="rounded-xl border p-4" style={{ borderColor: "var(--color-border)" }}>
              <div className="mb-2 flex items-center justify-between">
                <p dir={g.files[0]?.name != null ? ownDir : undefined} className="truncate text-sm font-semibold">{g.files[0]?.name ?? t("duplicates.label.unnamed")}</p>
                <span className="text-xs text-[var(--color-text-muted)]">
                  {t("duplicates.label.countCopiesReclaimableReclaimable", { count: g.count, reclaimable: humanSize(g.wasted_bytes) })}
                </span>
              </div>
              <div className="space-y-1.5">
                {g.files.map((f, i) => (
                  <label
                    key={f.id}
                    data-testid={`dup-file-${f.id}`}
                    className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-xs hover:bg-[var(--color-bg-secondary)]"
                  >
                    <input
                      type="checkbox"
                      data-testid={`dup-check-${f.id}`}
                      checked={selected.has(f.id)}
                      onChange={() => toggle(f.id)}
                    />
                    <Folder size={11} className="shrink-0 text-[var(--color-text-muted)]" />
                    <button
                      onClick={(e) => { e.preventDefault(); navigate(`/files?panel=${f.id}`); }}
                      dir={f.folder_path != null ? ownDir : undefined}
                      className="flex-1 truncate text-start hover:underline"
                    >
                      {f.folder_path ?? t("file-requests.label.workspaceRoot")}
                    </button>
                    {i === 0 && (
                      <span data-testid={`dup-newest-${f.id}`} className="rounded-full bg-[var(--color-bg-tertiary)] px-1.5 text-xs">
                        {t("duplicates.label.newest")}
                      </span>
                    )}
                    <span className="text-[var(--color-text-muted)]">{timeAgo(f.created_at)}</span>
                  </label>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {confirming && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30">
          <div {...confirmDialog} role="alertdialog" className="w-full max-w-sm rounded-xl bg-[var(--color-bg)] p-6 shadow-xl outline-none">
            <h3 className="text-lg font-semibold">{t("duplicates.heading.moveFileToTrash", { count: live.length })}</h3>
            <p className="mt-2 text-sm text-[var(--color-text-muted)]">
              {t("duplicates.description.thisReclaimsSizeTheyGoToTrashNotStraight", { size: humanSize(bytesSelected) })}
            </p>
            {fullGroups > 0 && (
              // Allowed, but never silently: this is the one selection that
              // leaves no copy of the file behind.
              <p data-testid="dup-full-group-warning" className="mt-3 rounded-lg border px-3 py-2 text-xs text-[var(--color-danger)]" style={{ borderColor: "var(--color-danger)" }}>
                {t("duplicates.description.groupHasEveryCopySelectedNoCopyOfThat", { count: fullGroups })}
              </p>
            )}
            <div className="mt-5 flex justify-end gap-2">
              <button data-testid="dup-confirm-cancel" onClick={dismiss} className="rounded-lg border px-4 py-2 text-sm" style={{ borderColor: "var(--color-border)" }}>
                {t("common.cancel")}
              </button>
              <button
                data-testid="dup-confirm"
                onClick={runDelete}
                className="rounded-lg px-4 py-2 text-sm font-medium text-white"
                style={{ background: "var(--color-danger)" }}
              >
                {t("duplicates.action.moveToTrash")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
