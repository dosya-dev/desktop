import { useState, useId } from "react";
import { ErrorState, isNotFoundError } from "@/components/ErrorState";
import { EmptyState } from "@/components/EmptyState";
import { useDialog } from "@/lib/use-dialog";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Users,
  UserPlus,
  Mail,
  Link2,
  MoreHorizontal,
  Trash2,
  Clock,
  Shield,
  Crown,
  User,
  Eye,
} from "lucide-react";
import { api, ApiError } from "@/lib/api-client";
import { useWorkspace } from "@/lib/workspace-context";
import { usePermissions } from "@/lib/use-permissions";
import { canGrantRole } from "@/lib/role-grant";
import { formatDate, formatRelative } from "@/lib/format";
import { toast } from "sonner";
import { autoDir, Bdi, useAutoDir } from "@/lib/bidi-ui";
import { isValidEmail } from "@dosya-dev/shared";
import { useT } from "@/lib/i18n";
import { richText } from "@/lib/rich-text";
import type { MessageKey } from "../../i18n/keys";

interface TeamResponse {
  ok: boolean;
  workspace: { name: string; icon_initials: string; icon_color: string };
  members: {
    membership_id: string;
    user_id: string;
    role_id: string;
    joined_at: number;
    name: string;
    email: string;
    is_you: boolean;
  }[];
  invites: {
    id: string;
    email: string;
    role_id: string;
    created_at: number;
    expires_at: number;
    invited_by_name: string | null;
  }[];
  activity: {
    id: string;
    action: string;
    metadata: string | null;
    created_at: number;
    user_name: string | null;
  }[];
  stats: { members: number; pending: number; shares_this_week: number };
}

/** One entry of GET /api/roles. */
interface WorkspaceRole {
  id: string;
  name: string;
  is_builtin: boolean;
  is_custom: boolean;
  permissions: Record<string, boolean>;
}

const CUSTOM_ROLE_COLOR = "#8b5cf6";
/** The violet as text: 20% toward the ink, so >= 4.5:1 on light and dark surfaces (the raw violet is 4.2:1 on white). */
const CUSTOM_ROLE_TEXT = "color-mix(in oklab, #8b5cf6, var(--color-text) 20%)";

/** Built-in role ids to their catalog names; custom role names are shown as the server sends them. */
const ROLE_LABELS: Record<string, { label: MessageKey; color: string; icon: React.ReactNode }> = {
  // Theme inks, so each role label reads at >= 4.5:1 in light and dark. The fixed
  // hexes were 2.2:1 (owner green) and 3.7:1 (admin blue) in light, and the grey
  // and brown dropped under 4.5:1 in dark.
  role_owner: { label: "common.label.owner", color: "var(--brand-text)", icon: <Crown size={12} /> },
  role_admin: { label: "common.label.admin", color: "var(--tone-note-ink)", icon: <Shield size={12} /> },
  role_member: { label: "common.label.member", color: "var(--color-text-secondary)", icon: <User size={12} /> },
  role_viewer: { label: "common.label.viewer", color: "var(--tone-warn-ink)", icon: <Eye size={12} /> },
};

export function TeamPage() {
  const fid = useId();
  const ownDir = useAutoDir();
  const t = useT();
  const { active } = useWorkspace();
  const queryClient = useQueryClient();
  const [showInvite, setShowInvite] = useState(false);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState("role_member");
  const [removeTarget, setRemoveTarget] = useState<{ id: string; name: string } | null>(null);
  const inviteDialog = useDialog(() => setShowInvite(false));
  const removeDialog = useDialog(() => setRemoveTarget(null));

  const { can, permissions: myPerms } = usePermissions();
  const canManageRoles = can("manage_roles");
  const canInvite = can("invite_members");

  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ["team", active?.id],
    queryFn: () =>
      api.get<TeamResponse>(`/api/team?workspace_id=${active?.id}`),
    enabled: !!active,
  });

  // The workspace's roles, so both the invite dropdown and the per-member role
  // select can offer CUSTOM roles. This app only ever listed the three builtin
  // ones, so a workspace could define a role in the web app and never assign
  // it from here.
  const { data: rolesData } = useQuery({
    queryKey: ["roles", active?.id],
    queryFn: () => api.get<{ ok: boolean; roles: WorkspaceRole[] }>(`/api/roles?workspace_id=${active!.id}`),
    enabled: !!active?.id,
    staleTime: 60_000,
  });
  const allRoles = rolesData?.roles ?? [];
  // role_owner is excluded: ownership is transferred, never assigned.
  const assignableRoles = allRoles.filter((r) => r.id !== "role_owner");
  // Only what the server would accept from THIS caller (role-grant.ts mirrors
  // its rule, which reads only our permissions, never our role id): the
  // pickers used to offer every role and the first feedback was the 403.
  // While our own permissions are still loading nothing is hidden, the same
  // fail-open stance as can().
  const grantableRoles = myPerms
    ? assignableRoles.filter((r) => canGrantRole(myPerms, r))
    : assignableRoles;
  // Built-in roles by their catalog name (the server stores them lowercase,
  // "admin"), custom roles by the name the workspace gave them.
  const roleNameOf = (id: string): string =>
    ROLE_LABELS[id] ? t(ROLE_LABELS[id].label) : (allRoles.find((r) => r.id === id)?.name ?? id);
  // The default of role_member may itself be out of reach (a custom-role
  // inviter who cannot upload may not hand out Member), so the value the
  // dropdown shows is also the one that is sent.
  const inviteRoleId = grantableRoles.some((r) => r.id === inviteRole) ? inviteRole : (grantableRoles[0]?.id ?? inviteRole);

  const inviteMut = useMutation({
    mutationFn: () =>
      api.post("/api/team/invite", {
        workspace_id: active!.id,
        email: inviteEmail,
        // `role`, not `role_id`. The endpoint reads `payload.role` and falls
        // back to role_member when it is absent, so every invite this app has
        // ever sent arrived as a Member - picking Admin or Viewer in the
        // dropdown below changed nothing, and the request still returned 200
        // so there was no error to notice. The server now also accepts
        // `role_id` for copies of this app that predate this fix.
        role: inviteRoleId,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["team"] });
      setShowInvite(false);
      setInviteEmail("");
      toast.success(t("common.label.invitationSent"));
    },
    onError: (err) => {
      toast.error(err instanceof ApiError ? autoDir(err.message) : t("team.error.failedToSendInvite"));
    },
  });

  const removeMut = useMutation({
    mutationFn: (id: string) =>
      api.delete(`/api/team/members/${id}`, { workspace_id: active!.id }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["team"] });
      setRemoveTarget(null);
      toast.success(t("team.label.memberRemoved"));
    },
    onError: (err) => {
      toast.error(err instanceof ApiError ? autoDir(err.message) : t("team.error.failedToRemoveMember"));
    },
  });

  /**
   * Move a member to another role.
   *
   * There was no way to do this from any client: PUT /api/team/members/:id
   * only wrote root_folder_id, so a role was fixed at invite time and the only
   * way to change one was to remove the person and invite them again. Combined
   * with the `role_id`/`role` bug above, that meant this app could produce
   * nothing but Members, permanently.
   */
  const roleMut = useMutation({
    mutationFn: ({ membershipId, roleId }: { membershipId: string; roleId: string }) =>
      api.put(`/api/team/members/${membershipId}`, { role_id: roleId }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["team"] });
      toast.success(t("team.label.roleUpdated"));
    },
    onError: (err) => {
      toast.error(err instanceof ApiError ? autoDir(err.message) : t("team.error.failedToChangeRole"));
    },
  });

  const revokeInviteMut = useMutation({
    // POST: the route only defines POST, so the DELETE this used to send got
    // a 405 that nothing surfaced - the invite stayed pending and the button
    // looked like it had done nothing.
    mutationFn: (id: string) =>
      api.post(`/api/team/invites/${id}/revoke`, { workspace_id: active!.id }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["team"] });
      toast.success(t("team.label.inviteRevoked"));
    },
    onError: (err) => {
      toast.error(err instanceof ApiError ? autoDir(err.message) : t("team.error.failedToRevokeInvite"));
    },
  });

  const members = data?.members ?? [];
  const invites = data?.invites ?? [];
  const activity = data?.activity ?? [];
  const stats = data?.stats;

  return (
    <div className="flex h-full gap-6" data-testid="team-page">
      {/* Main Content */}
      <div className="flex-1 space-y-6">
        <div className="flex items-center justify-between">
          <h1 className="text-2xl font-semibold">{t("common.label.team")}</h1>
          {/* The endpoints behind this need invite_members. */}
          {canInvite && (
            <button
              onClick={() => setShowInvite(true)}
              className="flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)]"
              style={{ background: "var(--color-primary)" }}
            >
              <UserPlus size={16} />
              {t("common.action.invite")}
            </button>
          )}
        </div>

        {/* Stats */}
        <div className="grid grid-cols-3 gap-4">
          <MiniStat label={t("common.action.members")} value={stats?.members ?? 0} />
          <MiniStat label={t("team.label.pendingInvites")} value={stats?.pending ?? 0} />
          <MiniStat label={t("team.label.sharesThisWeek")} value={stats?.shares_this_week ?? 0} />
        </div>

        {/* Members Table */}
        <div>
          <h2 className="mb-3 text-sm font-semibold">{t("common.action.members")}</h2>
          {isLoading ? (
            <div className="space-y-2">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="h-14 animate-pulse rounded-lg bg-[var(--color-bg-tertiary)]" />
              ))}
            </div>
          ) : (
            <div className="overflow-auto rounded-xl border" style={{ borderColor: "var(--color-border)" }}>
              <table className="w-full text-start text-sm">
                <thead>
                  <tr className="border-b bg-[var(--color-bg-secondary)]" style={{ borderColor: "var(--color-border)" }}>
                    <th className="px-4 py-2.5 text-start text-xs font-medium text-[var(--color-text-muted)]">{t("common.label.member")}</th>
                    <th className="px-4 py-2.5 text-start text-xs font-medium text-[var(--color-text-muted)]">{t("team.label.role")}</th>
                    <th className="px-4 py-2.5 text-start text-xs font-medium text-[var(--color-text-muted)]">{t("team.column.joined")}</th>
                    <th className="w-10 px-4 py-2.5 text-start"></th>
                  </tr>
                </thead>
                <tbody>
                  {/* GET /api/team answers 403 to a role that may not see the
                      roster (a folder-confined member, for one). That used to
                      render as "No members yet", which is false. */}
                  {isError && (
                    <tr>
                      <td colSpan={4} className="p-3">
                        {/* A 403 is the role; asking again cannot change it. */}
                        <ErrorState
                          compact
                          inline
                          icon={Users}
                          testId="team-members-error"
                          title={t("team.error.couldNotLoadMembers")}
                          description={isNotFoundError(error) ? t("team.error.yourRoleMayNotAllowViewingThem") : undefined}
                          error={error}
                          onRetry={isNotFoundError(error) ? undefined : () => { void refetch(); }}
                          retrying={isFetching}
                        />
                      </td>
                    </tr>
                  )}
                  {!isError && members.length === 0 && (
                    <tr>
                      <td colSpan={4} className="p-3">
                        <EmptyState
                          size="inline"
                          testId="team-members-empty"
                          icon={Users}
                          title={t("team.empty.noMembersYet")}
                          body={t("team.empty.inviteTeammatesByEmailToGiveThemAccess")}
                          primary={canInvite ? { label: t("common.action.invite"), icon: UserPlus, onClick: () => setShowInvite(true) } : undefined}
                        />
                      </td>
                    </tr>
                  )}
                  {members.map((m) => {
                    const builtin = ROLE_LABELS[m.role_id];
                    const role = builtin
                      ? { label: t(builtin.label), color: builtin.color, icon: builtin.icon }
                      : { label: roleNameOf(m.role_id), color: "var(--color-text-secondary)", icon: null };
                    return (
                      <tr key={m.membership_id} className="border-b last:border-0" style={{ borderColor: "var(--color-border)" }}>
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-3">
                            <div
                              className="flex h-8 w-8 items-center justify-center rounded-full text-xs font-medium text-[var(--color-primary-fg)]"
                              style={{ background: "var(--color-primary)" }}
                            >
                              {m.name.charAt(0).toUpperCase()}
                            </div>
                            <div>
                              <p className="font-medium">
                                <Bdi>{m.name}</Bdi>
                                {m.is_you && (
                                  <span className="ms-1.5 text-xs text-[var(--color-text-muted)]">{t("common.label.you")}</span>
                                )}
                              </p>
                              <p dir="ltr" className="ltr-value text-xs text-[var(--color-text-muted)]">{m.email}</p>
                            </div>
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          {/* A control, not a label, for anyone who may manage
                              roles. The owner's row stays a badge (ownership
                              moves by transfer) and so does your own (the
                              endpoint refuses self-changes). */}
                          {canManageRoles && !m.is_you && m.role_id !== "role_owner" ? (
                            <select
                              value={m.role_id}
                              disabled={roleMut.isPending}
                              aria-label={t("team.accessibility.roleForMName", { mName: m.name })}
                              onChange={(e) => roleMut.mutate({ membershipId: m.membership_id, roleId: e.target.value })}
                              className="rounded-md border px-2 py-1 text-xs"
                              style={{ borderColor: "var(--color-border)", background: "var(--color-bg)" }}
                            >
                              {/* A role we could not grant stays visible as
                                  the current value, but cannot be chosen. */}
                              {!grantableRoles.some((r) => r.id === m.role_id) && (
                                <option value={m.role_id} disabled>{roleNameOf(m.role_id)}</option>
                              )}
                              {grantableRoles.map((r) => (
                                <option key={r.id} value={r.id}>{roleNameOf(r.id)}</option>
                              ))}
                            </select>
                          ) : (
                            <span
                              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium"
                              style={{ color: role.color, background: `color-mix(in oklab, ${role.color} 9%, transparent)` }}
                            >
                              {role.icon}
                              {role.label}
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-xs text-[var(--color-text-muted)]">
                          {formatDate(m.joined_at)}
                        </td>
                        <td className="px-4 py-3">
                          {/* Removal needs manage_roles - the endpoint checks
                              that permission now instead of comparing role
                              ids. This button used to be shown to every
                              member, viewers included. */}
                          {!m.is_you && m.role_id !== "role_owner" && canManageRoles && (
                            <button
                              onClick={() =>
                                setRemoveTarget({ id: m.membership_id, name: m.name })
                              }
                              aria-label={t("team.heading.removeMember")}
                              className="rounded p-1 text-[var(--color-text-muted)] hover:bg-[var(--color-bg-tertiary)] hover:text-[var(--color-danger)]"
                            >
                              <Trash2 size={14} />
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Pending Invites */}
        {invites.length > 0 && (
          <div>
            <h2 className="mb-3 text-sm font-semibold">
              {richText(t, "team.heading.pendingInvitesInviteCount", {}, {
                inviteCount: (
                  <span className="ms-2 rounded-full bg-[var(--color-bg-tertiary)] px-2 py-0.5 text-xs">
                    {invites.length}
                  </span>
                ),
              })}
            </h2>
            <div className="space-y-2">
              {invites.map((inv) => (
                <div
                  key={inv.id}
                  className="flex items-center justify-between rounded-lg border px-4 py-3"
                  style={{ borderColor: "var(--color-border)" }}
                >
                  <div className="flex items-center gap-3">
                    <Mail size={16} className="text-[var(--color-text-muted)]" />
                    <div>
                      <p dir="ltr" className="ltr-value text-sm font-medium">{inv.email}</p>
                      <p className="text-xs text-[var(--color-text-muted)]">
                        {inv.invited_by_name
                          ? t("team.description.invitedDateByInvitedByName", { date: formatRelative(inv.created_at), invitedByName: inv.invited_by_name })
                          : t("team.description.invitedDate", { date: formatRelative(inv.created_at) })}
                      </p>
                    </div>
                  </div>
                  {/* Revoking needs the same invite_members that sending did. */}
                  {canInvite && (
                    <button
                      onClick={() => revokeInviteMut.mutate(inv.id)}
                      disabled={revokeInviteMut.isPending}
                      className="rounded px-2 py-1 text-xs text-[var(--color-danger)] hover:bg-red-50 disabled:opacity-50"
                    >
                      {t("common.action.revoke")}
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Right Sidebar */}
      <div className="w-64 space-y-4">
        {/* Recent Activity */}
        <div className="rounded-xl border p-4" style={{ borderColor: "var(--color-border)" }}>
          <h3 className="mb-3 text-sm font-semibold">{t("team.heading.recentActivity")}</h3>
          {activity.length > 0 ? (
            <div className="space-y-2">
              {activity.slice(0, 6).map((a) => (
                <div key={a.id} className="flex items-start gap-2">
                  <div className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--color-primary)]" />
                  <div>
                    <p className="text-xs">
                      <span dir={ownDir} className="font-medium">{a.user_name}</span>{" "}
                      <span dir={ownDir} className="text-[var(--color-text-secondary)]">{a.action}</span>
                    </p>
                    <p className="text-xs text-[var(--color-text-muted)]">
                      {formatRelative(a.created_at)}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <EmptyState size="inline" testId="team-activity-empty" icon={Clock} title={t("common.label.noRecentActivity")} />
          )}
        </div>

        {/* Role Guide */}
        <div className="rounded-xl border p-4" style={{ borderColor: "var(--color-border)" }}>
          <h3 className="mb-3 text-sm font-semibold">{t("team.heading.roleGuide")}</h3>
          <div className="space-y-2.5">
            {Object.entries(ROLE_LABELS).map(([id, role]) => (
              <div key={id} className="flex items-center gap-2">
                <div className="h-2.5 w-2.5 rounded-full" style={{ background: role.color }} />
                <span className="text-xs font-medium" style={{ color: role.color }}>
                  {t(role.label)}
                </span>
              </div>
            ))}
            {/* The workspace's own roles, which the four built-ins above never
                covered, with how much each one grants. */}
            {allRoles.filter((r) => !r.is_builtin).map((r) => {
              const granted = Object.values(r.permissions ?? {}).filter(Boolean).length;
              return (
                <div key={r.id} className="flex items-center gap-2">
                  <div className="h-2.5 w-2.5 rounded-full" style={{ background: CUSTOM_ROLE_COLOR }} />
                  <span dir={ownDir} className="text-xs font-medium" style={{ color: CUSTOM_ROLE_TEXT }}>
                    {r.name}
                  </span>
                  <span className="text-xs text-[var(--color-text-muted)]">
                    {t("team.label.permission", { granted })}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Invite Modal */}
      {showInvite && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30">
          <div {...inviteDialog} className="w-full max-w-sm rounded-xl bg-[var(--color-bg)] p-6 shadow-xl outline-none">
            <h3 className="mb-4 text-lg font-semibold">{t("team.heading.inviteToWorkspace")}</h3>
            <div className="space-y-3">
              <div>
                <label htmlFor={`${fid}-email`} className="mb-1 block text-sm font-medium">{t("common.label.email")}</label>
                <input
                  id={`${fid}-email`}
                  type="email"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  placeholder={t("team.placeholder.colleagueExampleCom")}
                  autoFocus
                  className="w-full rounded-lg border px-3 py-2 text-sm outline-none focus:border-[var(--color-primary)]"
                  style={{ borderColor: "var(--color-border)" }}
                />
              </div>
              <div>
                <label htmlFor={`${fid}-role`} className="mb-1 block text-sm font-medium">{t("team.label.role")}</label>
                <select
                  id={`${fid}-role`}
                  value={inviteRoleId}
                  onChange={(e) => setInviteRole(e.target.value)}
                  className="w-full rounded-lg border px-3 py-2 text-sm outline-none focus:border-[var(--color-primary)]"
                  style={{ borderColor: "var(--color-border)" }}
                >
                  {/* From /api/roles, so this workspace's CUSTOM roles are
                      offered too. The three hardcoded options that used to be
                      here could never invite anyone into a role the workspace
                      had defined for itself. */}
                  {grantableRoles.map((r) => (
                    <option key={r.id} value={r.id}>{roleNameOf(r.id)}</option>
                  ))}
                </select>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button
                onClick={() => { setShowInvite(false); setInviteEmail(""); }}
                className="rounded-lg border px-4 py-2 text-sm"
                style={{ borderColor: "var(--color-border)" }}
              >
                {t("common.cancel")}
              </button>
              <button
                onClick={() => inviteMut.mutate()}
                disabled={!isValidEmail(inviteEmail) || inviteMut.isPending}
                className="rounded-lg px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)] disabled:opacity-50"
                style={{ background: "var(--color-primary)" }}
              >
                {inviteMut.isPending ? t("common.status.sending") : t("team.action.sendInvite")}
              </button>
            </div>
          </div>
          <div className="fixed inset-0 -z-10" aria-hidden="true" onClick={() => setShowInvite(false)} />
        </div>
      )}

      {/* Remove Member Modal */}
      {removeTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30">
          <div {...removeDialog} role="alertdialog" className="w-full max-w-sm rounded-xl bg-[var(--color-bg)] p-6 shadow-xl outline-none">
            <h3 className="mb-2 text-lg font-semibold">{t("team.heading.removeMember")}</h3>
            <p className="mb-4 text-sm text-[var(--color-text-secondary)]">
              {richText(t, "team.description.removeRemoveTargetNameFromThisWorkspace", {}, {
                removeTargetName: <span className="font-medium text-[var(--color-text)]">{removeTarget.name}</span>,
              })}
            </p>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setRemoveTarget(null)}
                className="rounded-lg border px-4 py-2 text-sm"
                style={{ borderColor: "var(--color-border)" }}
              >
                {t("common.cancel")}
              </button>
              <button
                onClick={() => removeMut.mutate(removeTarget.id)}
                className="rounded-lg bg-[var(--color-danger)] px-4 py-2 text-sm font-medium text-white"
              >
                {t("common.remove")}
              </button>
            </div>
          </div>
          <div className="fixed inset-0 -z-10" aria-hidden="true" onClick={() => setRemoveTarget(null)} />
        </div>
      )}
    </div>
  );
}

function MiniStat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-xl border p-4" style={{ borderColor: "var(--color-border)" }}>
      <p className="text-2xl font-semibold">{value}</p>
      <p className="text-xs text-[var(--color-text-secondary)]">{label}</p>
    </div>
  );
}
