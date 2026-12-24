// Share an album: "Everyone in this workspace" with one role, and/or single
// members each with their own role. Owner and editor only (the page hides
// Share otherwise). A save sends the list next to the one it was made on
// (PUT /api/albums/:id/members), so it changes only what was changed here,
// whatever another window saved meanwhile (lib/use-member-draft.ts).
//
// Names come from the workspace roster (GET /api/team). A role that may not
// read the roster still gets the everyone switch, and members already on the
// album are kept as they are, as is everybody else the dialog has no name for.
// At most 100 entries, the server's cap. When the server refuses a list all
// the same, the dialog says why and goes on from the list as it is by then.
// Ported from apps/web/src/components/album/members-dialog.tsx.
import { useQuery } from "@tanstack/react-query";
import { Loader2, Users } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api-client";
import { Modal } from "@/components/files/Modal";
import { useRereadAlbum, useSetAlbumMembers } from "@/lib/use-albums";
import { memberRefusal, useMemberDraft } from "@/lib/use-member-draft";
import { useWorkspace } from "@/lib/workspace-context";
import type { AlbumMember, AlbumMemberEntry, AlbumRole } from "@/lib/album-api";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState, isNotFoundError } from "@/components/ErrorState";
import { useT } from "@/lib/i18n";
import type { MessageKey } from "../../../i18n/keys";
import { BTN_OUTLINE, BTN_PRIMARY } from "./buttons";

export interface RosterMember {
  user_id: string;
  name: string;
  email: string;
  avatar_url: string | null;
}

export const ALBUM_ROLES: { id: AlbumRole; labelKey: MessageKey }[] = [
  { id: "viewer", labelKey: "common.label.viewer" },
  { id: "contributor", labelKey: "album.label.contributor" },
  { id: "editor", labelKey: "common.heading.editor" },
];

/** PUT /api/albums/:id/members takes at most this many entries. */
export const MAX_MEMBERS = 100;

export const rosterQueryKey = (ws: string) => ["albums", ws, "__roster"] as const;

/**
 * The workspace's members, or `unavailable` when this role may not list them.
 *
 * `reread` is for a dialog that saves a member list: it asks again at every
 * opening, and `loaded` waits for that answer. Names read earlier do not know
 * somebody who has joined since, and that is not somebody who has left. If only
 * that second read fails, the names it has are still good to pick from.
 */
export function useWorkspaceRoster(enabled: boolean, reread = false) {
  const ws = useWorkspace().active?.id ?? "";
  const q = useQuery({
    queryKey: rosterQueryKey(ws),
    queryFn: async () => (await api.get<{ ok: boolean; members?: RosterMember[] }>(`/api/team?workspace_id=${encodeURIComponent(ws)}`)).members ?? [],
    enabled: !!ws && enabled,
    retry: false,
    staleTime: reread ? 0 : 60_000,
  });
  return {
    members: q.data ?? [], unavailable: q.isError && (!q.data || isNotFoundError(q.error)),
    isLoading: q.isLoading && enabled, loaded: q.isSuccess && (!reread || q.fetchStatus === "idle"),
    error: q.error, retry: () => { void q.refetch(); }, retrying: q.isFetching,
  };
}

export function initialsOf(name: string | null | undefined): string {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase();
}

function RoleSelect({ value, onChange, label, disabled }: { value: AlbumRole; onChange: (r: AlbumRole) => void; label: string; disabled: boolean }) {
  const t = useT();
  return (
    <select
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value as AlbumRole)}
      className="h-8 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2 text-sm disabled:opacity-50"
    >
      {ALBUM_ROLES.map((r) => <option key={r.id} value={r.id}>{t(r.labelKey)}</option>)}
    </select>
  );
}

export function AlbumMembersDialog({ albumId, ownerId, members, onClose }: {
  albumId: string;
  /** The album's creator: never listed as a member (the server drops them anyway). */
  ownerId: string;
  members: AlbumMember[];
  onClose: () => void;
}) {
  const t = useT();
  const ws = useWorkspace().active?.id ?? "";
  const roster = useWorkspaceRoster(true, true);
  const save = useSetAlbumMembers();
  const saving = save.isPending;
  // Mounted on open, so all of this starts over from the stored list every time.
  const reread = useRereadAlbum(albumId, true);
  const draft = useMemberDraft(members, saving);
  const { base, everyone, everyoneRole, picked } = draft;

  const pickedUsers = [...picked].filter(([id]) => id !== ownerId);
  // Somebody who has left the workspace takes no place: their row goes with the next save.
  const inRoster = roster.loaded ? new Set(roster.members.map((m) => m.user_id)) : null;
  const entries = pickedUsers.filter(([id]) => !inRoster || inRoster.has(id)).length + (everyone ? 1 : 0);
  const full = entries >= MAX_MEMBERS;
  // The workspace entry counts toward the cap: with 100 people it cannot be turned on without dropping someone.
  const everyoneBlocked = !everyone && full;
  const close = () => { if (!saving) onClose(); };

  const onSave = () => {
    const list: AlbumMemberEntry[] = [];
    if (everyone) list.push({ principal_type: "workspace", principal_id: ws, role: everyoneRole });
    for (const [id, role] of pickedUsers) list.push({ principal_type: "user", principal_id: id, role });
    save.mutate({ id: albumId, members: list, base }, {
      onSuccess: () => onClose(),
      onError: (err) => {
        const refusal = memberRefusal(err, "album.description.sharingFull");
        toast.error(t(refusal?.reason ?? "files.error.somethingWentWrong"));
        if (!refusal) return;
        roster.retry();
        draft.goOn(base, refusal.gone, reread());
      },
    });
  };

  const people = roster.members.filter((m) => m.user_id !== ownerId);
  const everyoneLabel = t("album.label.everyoneInThisWorkspace");

  return (
    <Modal onClose={close} maxWidth={448} labelledBy="album-share-title">
      <div data-album-members-dialog className="flex flex-col gap-4">
        <h2 id="album-share-title" className="m-0 text-lg font-semibold">{t("common.heading.share")}</h2>

        <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--color-border)] p-3">
          <span className="flex items-center gap-3">
            <span className="flex size-9 items-center justify-center rounded-full bg-[var(--color-primary)]/10 text-[var(--color-primary)]">
              <Users size={16} aria-hidden="true" />
            </span>
            <span id="album-everyone-label" className="text-sm font-medium">{everyoneLabel}</span>
          </span>
          <span className="flex items-center gap-2">
            {everyone && <RoleSelect value={everyoneRole} onChange={draft.setEveryoneRole} disabled={saving} label={t("album.label.roleForName", { name: everyoneLabel })} />}
            <button
              type="button"
              role="switch"
              aria-checked={everyone}
              aria-labelledby="album-everyone-label"
              data-album-everyone-switch
              aria-describedby={everyoneBlocked ? "album-members-full" : undefined}
              disabled={saving || everyoneBlocked}
              onClick={() => draft.setEveryone(!everyone)}
              className={`relative h-6 w-11 shrink-0 rounded-full transition-colors disabled:opacity-50 ${everyone ? "bg-[var(--color-primary)]" : "bg-[var(--color-input-border)]"}`}
            >
              <span className={`absolute top-0.5 size-5 rounded-full bg-[var(--color-bg)] shadow transition-[inset-inline-start] ${everyone ? "start-[22px]" : "start-0.5"}`} />
            </button>
          </span>
        </div>

        {full && <p id="album-members-full" data-album-members-full className="m-0 text-sm text-[var(--color-text-secondary)]">{t("album.description.sharingFull")}</p>}

        {/* A role that may not list members (403) is by design; any other failure can be asked again. */}
        {roster.unavailable && isNotFoundError(roster.error) ? (
          <EmptyState size="inline" icon={Users} title={t("album.empty.membersAreHidden")} body={t("album.description.memberListUnavailable")} />
        ) : roster.unavailable ? (
          <ErrorState compact inline testId="album-roster-error" icon={Users} cards="rows" title={t("album.error.weCouldNotLoadTheMemberList")} error={roster.error} onRetry={roster.retry} retrying={roster.retrying} />
        ) : roster.isLoading ? (
          <div className="flex justify-center py-6"><Loader2 size={20} className="animate-spin text-[var(--color-text-muted)]" aria-hidden="true" /></div>
        ) : people.length === 0 ? (
          <EmptyState size="inline" data-album-members-empty="" icon={Users} title={t("album.empty.noOneElseHereYet")} body={t("album.empty.peopleYouInviteToThisWorkspaceShowUpHere")} />
        ) : (
          <div className="flex flex-col gap-1">
            <p className="m-0 text-xs font-medium text-[var(--color-text-secondary)]">{t("common.label.members")}</p>
            <ul className="m-0 -mx-1 flex max-h-72 list-none flex-col overflow-y-auto p-0">
              {people.map((m) => {
                const role = picked.get(m.user_id);
                const id = `album-member-${m.user_id}`;
                return (
                  <li key={m.user_id} className="flex items-center gap-3 rounded-lg px-1 py-1.5">
                    <input
                      id={id}
                      type="checkbox"
                      checked={role !== undefined}
                      disabled={saving || (role === undefined && full)}
                      onChange={() => draft.setPerson(m.user_id, role === undefined ? "viewer" : null)}
                      className="size-4 accent-[var(--color-primary)]"
                      data-user={m.user_id}
                    />
                    <label htmlFor={id} className="flex min-w-0 flex-1 items-center gap-2.5">
                      <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--color-bg-tertiary)] text-xs font-semibold">{initialsOf(m.name)}</span>
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-medium" dir="auto">{m.name}</span>
                        <span className="block truncate text-xs text-[var(--color-text-secondary)]" dir="auto">{m.email}</span>
                      </span>
                    </label>
                    {role !== undefined && <RoleSelect value={role} onChange={(r) => draft.setPerson(m.user_id, r)} disabled={saving} label={t("album.label.roleForName", { name: m.name })} />}
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        <div className="flex justify-end gap-2">
          <button type="button" onClick={close} disabled={saving} className={BTN_OUTLINE}>{t("common.cancel")}</button>
          {/* The focus is on this button when a save starts, and stays there: `disabled` would drop it, and Escape and Tab with it. */}
          <button type="button" data-album-members-save onClick={() => { if (!saving) onSave(); }} aria-disabled={saving || undefined} aria-busy={saving || undefined} className={`${BTN_PRIMARY} aria-disabled:opacity-50`}>
            {saving && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
            {t("common.save")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
