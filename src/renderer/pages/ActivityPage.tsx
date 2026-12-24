import { useState, useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { useWorkspace } from "@/lib/workspace-context";
import { useAvatarVersion, avatarUrl } from "@/lib/avatar-version";
import { formatRelative } from "@/lib/format";
import { actionLabel, actionColor, actionSentenceKey } from "@/lib/activity-labels";
import { formatters, useT } from "@/lib/i18n";
import { richText } from "@/lib/rich-text";
import { ErrorState } from "@/components/ErrorState";
import { EmptyState } from "@/components/EmptyState";
import { ChevronLeft, ChevronRight, History } from "lucide-react";

interface Activity {
  id: string;
  action: string;
  entity_type: string;
  entity_id: string;
  created_at: number;
  user_name: string | null;
  user_id: string | null;
  user_email: string | null;
  user_avatar: string | null;
  meta: {
    name?: string;
    email?: string;
    old_name?: string;
    new_name?: string;
    file_count?: number;
    via?: string;
  } | null;
}

interface ActivityResponse {
  ok: boolean;
  activities: Activity[];
  pagination: {
    page: number;
    per_page: number;
    total: number;
    total_pages: number;
  };
}

function getInitials(name: string | null): string {
  if (!name) return "?";
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "")).toUpperCase() || "?";
}

export function ActivityPage() {
  const { active } = useWorkspace();
  const { user } = useAuth();
  const avatarVersion = useAvatarVersion((s) => s.version);
  const t = useT();
  // Same grouping as the header's ICU total, so "1,234" reads alike in both.
  const { formatNumber } = formatters();
  const [page, setPage] = useState(1);
  const [apiBase, setApiBase] = useState("");
  const perPage = 50;

  useEffect(() => {
    window.electronAPI.getApiBase().then(setApiBase);
  }, []);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ["activity", active?.id, page],
    queryFn: () =>
      api.get<ActivityResponse>(
        `/api/activity?workspace_id=${active?.id}&page=${page}&per_page=${perPage}`,
      ),
    enabled: !!active,
  });

  const activities = data?.activities ?? [];
  const pagination = data?.pagination;

  return (
    <div className="space-y-5" data-testid="activity-page">
      {/* Header */}
      <div>
        <h1 className="text-2xl font-semibold">{t("activity.heading.activityLog")}</h1>
        <p className="text-sm text-[var(--color-text-muted)]">
          {isLoading
            ? t("activity.status.loading")
            : isError
              ? t("activity.error.couldnTLoadActivityCheckYourConnectionAndTry")
              : pagination
                ? t("activity.description.totalActivitiesInThisWorkspace", { total: pagination.total })
                : activities.length > 0
                  ? t("activity.description.activitiecountActivities", { activitieCount: activities.length })
                  : t("activity.empty.noActivityYet")}
        </p>
      </div>

      {/* Activity List */}
      {!isLoading && isError ? (
        <ErrorState testId="activity-error" icon={History} cards="rows" title={t("activity.error.couldnTLoadActivity")} onRetry={() => { void refetch(); }} />
      ) : !isLoading && activities.length === 0 ? (
        <EmptyState testId="activity-empty" icon={History} cards="rows" title={t("activity.empty.noActivityYet")} body={t("activity.empty.uploadsSharesAndChangesInThisWorkspaceShowUpHere")} />
      ) : (
      <div
        className="overflow-hidden rounded-xl border bg-[var(--color-bg)]"
        style={{ borderColor: "var(--color-border)" }}
      >
        {isLoading ? (
          <div className="space-y-0">
            {Array.from({ length: 8 }).map((_, i) => (
              <div
                key={i}
                className="flex items-start gap-3 border-b px-5 py-3.5"
                style={{ borderColor: "var(--color-bg-tertiary)" }}
              >
                <div className="h-9 w-9 shrink-0 animate-pulse rounded-full bg-[var(--color-bg-tertiary)]" />
                <div className="flex-1 space-y-2">
                  <div className="h-4 w-3/4 animate-pulse rounded bg-[var(--color-bg-tertiary)]" />
                  <div className="h-3 w-1/4 animate-pulse rounded bg-[var(--color-bg-tertiary)]" />
                </div>
              </div>
            ))}
          </div>
        ) : (
          activities.map((a, i) => {
            const sentenceKey = actionSentenceKey(a.action);
            const color = actionColor(a.action);
            const initials = getInitials(a.user_name);
            const userName = a.user_name ?? t("activity.label.someone");

            // Build meta tags
            const tags: string[] = [];
            if (a.meta?.name) tags.push(a.meta.name);
            if (a.meta?.email) tags.push(a.meta.email);
            if (a.meta?.old_name && a.meta?.new_name)
              tags.push(`${a.meta.old_name} → ${a.meta.new_name}`);
            if (a.meta?.file_count) tags.push(t("common.label.filecountFiles", { fileCount: a.meta.file_count }));
            if (a.meta?.via) tags.push(t("activity.label.viaVia", { via: a.meta.via }));

            const actorName = (
              <span className="font-semibold text-[var(--color-text)]">
                {userName}
              </span>
            );

            return (
              <div
                key={a.id}
                className="flex items-start gap-3 border-b px-5 py-3.5 transition-colors hover:bg-[var(--color-bg-secondary)]"
                style={{
                  borderColor:
                    i === activities.length - 1
                      ? "transparent"
                      : "var(--color-bg-tertiary)",
                }}
              >
                {/* Avatar - use /api/me/avatar for current user, initials for others */}
                {a.user_avatar && user && a.user_id === user.id && apiBase ? (
                  <img
                    key={user.id}
                    src={avatarUrl(apiBase, user.id, avatarVersion)}
                    alt=""
                    className="h-9 w-9 shrink-0 rounded-full object-cover"
                  />
                ) : (
                  <div
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-bold text-white"
                    style={{ background: color }}
                  >
                    {initials}
                  </div>
                )}

                {/* Body */}
                <div className="min-w-0 flex-1">
                  <p className="text-sm leading-relaxed text-[var(--color-text-secondary)]">
                    {/* One message per row, keyed by the event code; the
                        person's name lands wherever the language puts {actor}. */}
                    {sentenceKey ? (
                      richText(t, sentenceKey, {}, { actor: actorName })
                    ) : (
                      <>
                        {actorName} {actionLabel(a.action)}
                      </>
                    )}
                  </p>
                  <p className="mt-0.5 text-xs text-[var(--color-text-muted)]">
                    {formatRelative(a.created_at)}
                  </p>
                  {tags.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {tags.map((tag, ti) => (
                        <span
                          key={ti}
                          title={tag}
                          className="max-w-full truncate rounded-full bg-[var(--color-bg-tertiary)] px-2 py-0.5 text-[11px] font-medium text-[var(--color-text-secondary)]"
                        >
                          {tag}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
      )}

      {/* Pagination */}
      {pagination && pagination.total_pages > 1 && (
        <div className="flex items-center justify-between">
          <p className="text-xs text-[var(--color-text-muted)]">
            {richText(t, "activity.label.startToEndOfTotal", {}, {
              start: <span className="font-medium text-[var(--color-text)]">{formatNumber((pagination.page - 1) * pagination.per_page + 1)}</span>,
              end: (
                <span className="font-medium text-[var(--color-text)]">
                  {formatNumber(Math.min(pagination.page * pagination.per_page, pagination.total))}
                </span>
              ),
              total: <span className="font-medium text-[var(--color-text)]">{formatNumber(pagination.total)}</span>,
            })}
          </p>
          <div className="flex items-center gap-1">
            <button
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              aria-label={t("common.tooltip.previousPage")}
              disabled={page <= 1}
              className="flex h-8 w-8 items-center justify-center rounded-lg border text-sm disabled:opacity-30"
              style={{ borderColor: "var(--color-border)" }}
            >
              <ChevronLeft size={14} className="rtl:-scale-x-100" />
            </button>
            {buildPageNumbers(page, pagination.total_pages).map((p, i) =>
              p === "..." ? (
                <span
                  key={`dots-${i}`}
                  className="px-1 text-xs text-[var(--color-text-muted)]"
                >
                  ...
                </span>
              ) : (
                <button
                  key={p}
                  onClick={() => setPage(p as number)}
                  className={`flex h-8 min-w-8 items-center justify-center rounded-lg border px-2 text-xs font-medium ${
                    page === p
                      ? "border-[var(--color-text)] bg-[var(--color-text)] text-white"
                      : "hover:bg-[var(--color-bg-secondary)]"
                  }`}
                  style={{
                    borderColor:
                      page === p
                        ? "var(--color-text)"
                        : "var(--color-border)",
                  }}
                >
                  {p}
                </button>
              ),
            )}
            <button
              onClick={() =>
                setPage((p) => Math.min(pagination.total_pages, p + 1))
              }
              disabled={page >= pagination.total_pages}
              aria-label={t("common.tooltip.nextPage")}
              className="flex h-8 w-8 items-center justify-center rounded-lg border text-sm disabled:opacity-30"
              style={{ borderColor: "var(--color-border)" }}
            >
              <ChevronRight size={14} className="rtl:-scale-x-100" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function buildPageNumbers(
  current: number,
  total: number,
): (number | "...")[] {
  if (total <= 7) {
    return Array.from({ length: total }, (_, i) => i + 1);
  }
  const pages: (number | "...")[] = [1];
  if (current > 3) pages.push("...");
  for (
    let i = Math.max(2, current - 1);
    i <= Math.min(total - 1, current + 1);
    i++
  ) {
    pages.push(i);
  }
  if (current < total - 2) pages.push("...");
  pages.push(total);
  return pages;
}
