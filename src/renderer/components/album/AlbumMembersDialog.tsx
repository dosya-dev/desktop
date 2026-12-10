// Share an album: "Everyone in this workspace" with one role, and/or single
// members each with their own role. Owner and editor only (the page hides
// Share otherwise). Saving replaces the album's whole member list
// (PUT /api/albums/:id/members).
//
// Names come from the workspace roster (GET /api/team). A role that may not
// read the roster still gets the everyone switch, and members already on the
// album are kept as they are. Once the roster has loaded, a stored member who
// is no longer in the workspace is dropped on save (the server would refuse
// the whole list for them). At most 100 entries, the server's cap.
// Ported from apps/web/src/components/album/members-dialog.tsx.
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2, Users } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api-client";
import { Modal } from "@/components/files/Modal";
import { useSetAlbumMembers } from "@/lib/use-albums";
import { useWorkspace } from "@/lib/workspace-context";
import type { AlbumMember, AlbumRole } from "@/lib/album-api";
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

/** The workspace's members, or `unavailable` when this role may not list them. */
export function useWorkspaceRoster(enabled: boolean) {
  const ws = useWorkspace().active?.id ?? "";
  const q = useQuery({
    queryKey: rosterQueryKey(ws),
    queryFn: async () => (await api.get<{ ok: boolean; members?: RosterMember[] }>(`/api/team?workspace_id=${encodeURIComponent(ws)}`)).members ?? [],
    enabled: !!ws && enabled,
    retry: false,
    staleTime: 60_000,
  });
  return {
    members: q.data ?? [], unavailable: q.isError, isLoading: q.isLoading && enabled, loaded: q.isSuccess,
    error: q.error, retry: () => { void q.refetch(); }, retrying: q.isFetching,
  };
}

export function initialsOf(name: string | null | undefined): string {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase();
}

function RoleSelect({ value, onChange, label }: { value: AlbumRole; onChange: (r: AlbumRole) => void; label: string }) {
  const t = useT();
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value as AlbumRole)}
      className="h-8 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2 text-sm"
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
  const roster = useWorkspaceRoster(true);
  const save = useSetAlbumMembers();
  // Mounted on open, so the stored list is the starting point every time.
  const wsEntry = members.find((m) => m.principal_type === "workspace");
  const [everyone, setEveryone] = useState(!!wsEntry);
  const [everyoneRole, setEveryoneRole] = useState<AlbumRole>(wsEntry?.role ?? "viewer");
  const [picked, setPicked] = useState<Map<string, AlbumRole>>(
    () => new Map(members.filter((m) => m.principal_type === "user").map((m) => [m.principal_id, m.role])),
  );

  const toggleUser = (id: string) => setPicked((prev) => {
    const next = new Map(prev);
    if (next.has(id)) next.delete(id); else next.set(id, "viewer");
    return next;
  });
  const setUserRole = (id: string, role: AlbumRole) => setPicked((prev) => new Map(prev).set(id, role));

  const inRoster = roster.loaded ? new Set(roster.members.map((m) => m.user_id)) : null;
  const pickedUsers = [...picked].filter(([id]) => id !== ownerId && (!inRoster || inRoster.has(id)));
  const full = pickedUsers.length + (everyone ? 1 : 0) >= MAX_MEMBERS;
  const close = () => { if (!save.isPending) onClose(); };

  const onSave = () => {
    const list: Array<Pick<AlbumMember, "principal_type" | "principal_id" | "role">> = [];
    if (everyone) list.push({ principal_type: "workspace", principal_id: ws, role: everyoneRole });
    for (const [id, role] of pickedUsers) list.push({ principal_type: "user", principal_id: id, role });
    list.splice(MAX_MEMBERS);
    save.mutate({ id: albumId, members: list }, {
      onSuccess: () => onClose(),
      onError: () => toast.error(t("files.error.somethingWentWrong")),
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
            {everyone && <RoleSelect value={everyoneRole} onChange={setEveryoneRole} label={t("album.label.roleForName", { name: everyoneLabel })} />}
            <button
              type="button"
              role="switch"
              aria-checked={everyone}
              aria-labelledby="album-everyone-label"
              data-album-everyone-switch
              onClick={() => setEveryone((v) => !v)}
              className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${everyone ? "bg-[var(--color-primary)]" : "bg-[var(--color-input-border)]"}`}
            >
              <span className={`absolute top-0.5 size-5 rounded-full bg-[var(--color-bg)] shadow transition-[inset-inline-start] ${everyone ? "start-[22px]" : "start-0.5"}`} />
            </button>
          </span>
        </div>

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
                      disabled={role === undefined && full}
                      onChange={() => toggleUser(m.user_id)}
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
                    {role !== undefined && <RoleSelect value={role} onChange={(r) => setUserRole(m.user_id, r)} label={t("album.label.roleForName", { name: m.name })} />}
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        <div className="flex justify-end gap-2">
          <button type="button" onClick={close} disabled={save.isPending} className={BTN_OUTLINE}>{t("common.cancel")}</button>
          <button type="button" data-album-members-save onClick={onSave} disabled={save.isPending} className={BTN_PRIMARY}>
            {save.isPending && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
            {t("common.save")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
