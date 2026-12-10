// Link activity: what visitors wrote on the album's links, one link at a
// time, oldest first within the loaded window (chat order, the newest at the
// bottom; "Load older" on top pages further back - the server pages newest
// first). Read-only for text on desktop: there is no reply box (reply from
// the web app). What the caller may do comes only from the link's server
// `can` block: `moderate` (false on a revoked link) shows delete, after
// "Are you sure?", and block / unblock; Unblock is hidden for a visitor
// blocked only through the album owner's account block. A visitor's email
// shows when the server sent it (owners and editors only).
//
// Comment bodies and names are visitor text: rendered as plain text nodes,
// never as HTML and never linkified.
import { useEffect, useMemo, useState } from "react";
import { Ban, Loader2, MessageSquare, Trash2 } from "lucide-react";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { toast } from "sonner";
import { Modal } from "@/components/files/Modal";
import type { AlbumLink, LinkComment } from "@/lib/album-api";
import { useDeleteLinkComment, useLinkComments, useSetVisitorBlocked } from "@/lib/use-album-links";
import { formatDate, formatRelative } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { BTN_DANGER, BTN_OUTLINE } from "./buttons";

const MARK = "shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold";

export function LinkActivityPanel({ albumId, links, onClose, initialLinkId }: {
  albumId: string;
  /** The link a notification named (?activity=<linkId>); ignored when it is not among `links`. */
  initialLinkId?: string | null;
  /** The album's links, newest first (the list route's order). */
  links: AlbumLink[];
  onClose: () => void;
}) {
  const t = useT();
  const [linkId, setLinkId] = useState<string | null>(
    () => (initialLinkId && links.some((l) => l.id === initialLinkId) ? initialLinkId : links[0]?.id ?? null),
  );
  // A notification for another link while the panel is open switches to it.
  useEffect(() => {
    if (initialLinkId && links.some((l) => l.id === initialLinkId)) setLinkId(initialLinkId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialLinkId]);
  const link = links.find((l) => l.id === linkId) ?? links[0] ?? null;
  const canModerate = !!link?.can.moderate;
  const thread = useLinkComments(albumId, link?.id ?? null);
  const del = useDeleteLinkComment(albumId);
  const block = useSetVisitorBlocked(albumId);
  const [deleting, setDeleting] = useState<LinkComment | null>(null);
  const fail = () => toast.error(t("files.error.somethingWentWrong"));

  // Oldest first by (created_at, id) within the loaded window, whatever order the pages came in.
  const comments = useMemo(
    () => (thread.data?.pages.flatMap((p) => p.comments) ?? []).slice()
      .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    [thread.data],
  );

  const linkLabel = (l: AlbumLink) => {
    const state = l.revoked ? t("album.links.revoked") : l.live ? t("album.links.live") : null;
    return [l.title || formatDate(l.created_at), state].filter(Boolean).join(" · ");
  };

  return (
    <>
      <Modal onClose={onClose} maxWidth={560} labelledBy="link-activity-title">
        <div data-link-activity className="flex max-h-[80vh] flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="link-activity-title" className="m-0 text-lg font-semibold">{t("album.links.activity")}</h2>
            {links.length > 1 && (
              <select
                data-link-select
                aria-label={t("album.links.activity")}
                value={link?.id ?? ""}
                onChange={(e) => setLinkId(e.target.value)}
                className="h-8 max-w-[60%] rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] px-2 text-sm"
              >
                {links.map((l) => <option key={l.id} value={l.id}>{linkLabel(l)}</option>)}
              </select>
            )}
          </div>
          {link && (
            <p className="m-0 text-xs text-[var(--color-text-muted)] tabular-nums">
              {t("album.links.counts", { views: link.counts.views, comments: link.counts.comments, hearts: link.counts.hearts })}
            </p>
          )}

          <div className="min-h-0 flex-1 overflow-y-auto">
            {thread.isLoading ? (
              <Loader2 size={18} className="mx-auto my-6 block animate-spin text-[var(--color-text-muted)]" aria-label={t("common.status.loading")} />
            ) : thread.isError ? (
              <ErrorState compact icon={MessageSquare} cards="rows" title={t("album.error.weCouldNotLoadTheComments")} error={thread.error} onRetry={() => void thread.refetch()} retrying={thread.isFetching} />
            ) : comments.length === 0 ? (
              <EmptyState size="compact" data-no-comments="" icon={MessageSquare} cards="rows" title={t("album.links.noComments")} body={t("album.empty.whenVisitorsWriteOnThisLinkItShowsUpHere")} />
            ) : (
              <>
              {thread.hasNextPage && (
                <button type="button" data-action="load-older" disabled={thread.isFetchingNextPage} onClick={() => void thread.fetchNextPage()} className={`${BTN_OUTLINE} mx-auto mb-3 flex`}>
                  {thread.isFetchingNextPage && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
                  {t("album.links.loadOlder")}
                </button>
              )}
              <ul className="m-0 flex list-none flex-col divide-y divide-[var(--color-border)] p-0">
                {comments.map((c) => (
                  <CommentRow
                    key={c.id}
                    comment={c}
                    canModerate={canModerate}
                    busy={block.isPending}
                    onDelete={() => setDeleting(c)}
                    onBlock={(visitorId, blocked) => link && block.mutate({ linkId: link.id, visitorId, blocked }, { onError: fail })}
                  />
                ))}
              </ul>
              </>
            )}
          </div>

          {canModerate && <p className="m-0 text-xs text-[var(--color-text-muted)]">{t("album.links.blockHint")}</p>}
          <div className="flex justify-end">
            <button type="button" onClick={onClose} className={BTN_OUTLINE}>{t("common.close")}</button>
          </div>
        </div>
      </Modal>

      {deleting && link && (
        <Modal
          onClose={() => { if (!del.isPending) setDeleting(null); }}
          role="alertdialog"
          labelledBy="link-comment-delete-title"
          describedBy="link-comment-delete-description"
        >
          <div data-delete-confirm className="flex flex-col gap-4">
            <h2 id="link-comment-delete-title" className="m-0 text-lg font-semibold">{t("common.heading.areYouSure")}</h2>
            <p id="link-comment-delete-description" className="m-0 text-sm text-[var(--color-text-secondary)]">{t("album.links.deleteConfirm")}</p>
            <div className="flex justify-end gap-2">
              <button type="button" data-autofocus onClick={() => setDeleting(null)} disabled={del.isPending} className={BTN_OUTLINE}>{t("common.cancel")}</button>
              <button
                type="button"
                data-action="confirm-delete-comment"
                disabled={del.isPending}
                onClick={() => del.mutate({ linkId: link.id, commentId: deleting.id }, {
                  onSuccess: () => setDeleting(null),
                  onError: () => { setDeleting(null); fail(); },
                })}
                className={BTN_DANGER}
              >
                {del.isPending && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
                {t("album.links.delete")}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}

function CommentRow({ comment: c, canModerate, busy, onDelete, onBlock }: {
  comment: LinkComment;
  canModerate: boolean;
  busy: boolean;
  onDelete: () => void;
  onBlock: (visitorId: string, blocked: boolean) => void;
}) {
  const t = useT();
  const a = c.author;
  const visitor = a.kind === "visitor" ? a : null;
  return (
    <li data-comment={c.id} className="flex flex-col gap-1.5 py-3">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span data-comment-author className="min-w-0 truncate text-sm font-semibold" dir="auto">{a.name}</span>
        {a.kind === "member" && (
          <span data-mark="owner" className={`${MARK} bg-[var(--color-primary)]/10 text-[var(--color-primary)]`}>{t("album.links.ownerMark")}</span>
        )}
        {visitor?.dosya_user && (
          <span data-mark="dosya-user" className={`${MARK} bg-[var(--color-bg-secondary)] text-[var(--color-text-secondary)]`}>{t("album.links.dosyaUser")}</span>
        )}
        {visitor?.blocked && (
          <span data-mark="blocked" className={`${MARK} bg-[var(--color-danger)]/10 text-[var(--color-danger)]`}>{t("album.links.blocked")}</span>
        )}
        {/* created_at is unix SECONDS, the unit formatRelative takes. */}
        <span className="ms-auto shrink-0 text-xs text-[var(--color-text-muted)]">{formatRelative(c.created_at)}</span>
      </div>
      {visitor?.email && (
        <span data-comment-email className="text-xs text-[var(--color-text-muted)]" dir="ltr">{visitor.email}</span>
      )}
      <p data-comment-body className="m-0 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]" dir="auto">{c.body}</p>
      {canModerate && (
        <div className="flex flex-wrap gap-1.5">
          <button type="button" data-action="delete-comment" onClick={onDelete} className={`${BTN_OUTLINE} h-7 px-2.5 text-xs`}>
            <Trash2 size={13} aria-hidden="true" />{t("album.links.delete")}
          </button>
          {visitor && !(visitor.blocked && visitor.blocked_via === "account") && (
            <button
              type="button"
              data-action={visitor.blocked ? "unblock" : "block"}
              disabled={busy}
              onClick={() => onBlock(visitor.visitor_id, !visitor.blocked)}
              className={`${BTN_OUTLINE} h-7 px-2.5 text-xs`}
            >
              <Ban size={13} aria-hidden="true" />{visitor.blocked ? t("album.links.unblock") : t("album.links.block")}
            </button>
          )}
        </div>
      )}
    </li>
  );
}
