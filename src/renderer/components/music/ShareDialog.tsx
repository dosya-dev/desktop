/**
 * Share a playlist or album (owner only; the page decides who sees the
 * button). "Everyone in this workspace" with one role and/or single people
 * each with their own role: Can listen, Can add songs, Can edit, or Remove.
 * Ported from apps/web/src/components/music/share-dialog.tsx.
 *
 * Nothing is saved until Done, and Done sends the whole list in one PUT, next
 * to the list it was made on: the server applies only what was changed here,
 * whatever another window saved meanwhile (lib/use-member-draft.ts). Names
 * come from the workspace roster; a role that may not read it keeps the stored
 * people as they are. The owner is never listed. At most 100 entries, the
 * server's cap. When the server refuses the list, the dialog says why and goes
 * on from the list as it is by then.
 */
import { foldForMatch } from "@/lib/fold";
import { useMemo, useState } from "react";
import { Loader2, Search, UserSearch, Users } from "lucide-react";
import { toast } from "sonner";
import { Modal } from "@/components/files/Modal";
import { ErrorState, isNotFoundError } from "@/components/ErrorState";
import { useT } from "@/lib/i18n";
import type { MusicList, MusicMemberEntry, MusicRole } from "@/lib/music-api";
import { memberRefusal, useMemberDraft } from "@/lib/use-member-draft";
import { MAX_MUSIC_MEMBERS, useMusicMembers, useMusicRoster, useRereadMusicMembers, useSetMusicMembers } from "@/lib/use-music";
import { useWorkspace } from "@/lib/workspace-context";
import type { MessageKey } from "../../../i18n/keys";
import { BTN_PRIMARY, FIELD, MusicEmpty } from "./ui";

export const SHARE_ROLES: { id: MusicRole; labelKey: MessageKey }[] = [
  { id: "viewer", labelKey: "music.label.canListen" },
  { id: "contributor", labelKey: "music.label.canAddSongs" },
  { id: "editor", labelKey: "music.label.canEdit" },
];

export function initialsOf(name: string | null | undefined): string {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase();
}

function RoleSelect({ value, onChange, label, disabled, removable, testId }: {
  value: MusicRole; onChange: (r: MusicRole | "remove") => void; label: string; disabled: boolean; removable?: boolean; testId?: string;
}) {
  const t = useT();
  return (
    <select
      aria-label={label}
      data-testid={testId}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value as MusicRole | "remove")}
      className="h-8 rounded-md border bg-[var(--color-bg)] px-2 text-sm disabled:opacity-50"
      style={{ borderColor: "var(--color-border)" }}
    >
      {SHARE_ROLES.map((r) => <option key={r.id} value={r.id}>{t(r.labelKey)}</option>)}
      {removable && <option value="remove">{t("common.remove")}</option>}
    </select>
  );
}

export interface ShareDialogProps {
  list: MusicList;
  onClose: () => void;
}

export function ShareDialog({ list, onClose }: ShareDialogProps) {
  const t = useT();
  const ws = useWorkspace().active?.id ?? "";
  const roster = useMusicRoster(true, true);
  const stored = useMusicMembers(list.id, true);
  const save = useSetMusicMembers();
  const reread = useRereadMusicMembers(list.id);
  const saving = save.isPending;
  const draft = useMemberDraft(stored.data, saving);
  const { ready, base, everyone, everyoneRole, picked } = draft;

  const [query, setQuery] = useState("");

  const names = useMemo(() => new Map(roster.members.map((m) => [m.user_id, m])), [roster.members]);
  const listed = [...picked].filter(([id]) => id !== list.created_by);
  // Once the roster has loaded, someone it does not know has left the workspace: nobody to show, and no place taken (their row goes with the next save).
  const people = listed.filter(([id]) => !roster.loaded || names.has(id));
  const full = people.length + (everyone ? 1 : 0) >= MAX_MUSIC_MEMBERS;
  // The workspace entry counts toward the cap: with 100 people it cannot be turned on without dropping someone.
  const everyoneBlocked = !everyone && people.length >= MAX_MUSIC_MEMBERS;

  const needle = foldForMatch(query.trim());
  const matches = needle
    ? roster.members.filter((m) => m.user_id !== list.created_by && !picked.has(m.user_id)
        && (foldForMatch(m.name).includes(needle) || foldForMatch(m.email).includes(needle))).slice(0, 6)
    : [];

  const invite = (id: string) => { draft.setPerson(id, "viewer"); setQuery(""); };

  const onDone = () => {
    const members: MusicMemberEntry[] = [];
    if (everyone) members.push({ principal_type: "workspace", principal_id: ws, role: everyoneRole });
    for (const [id, role] of listed) members.push({ principal_type: "user", principal_id: id, role });
    save.mutate({ id: list.id, members, base }, {
      onSuccess: () => onClose(),
      onError: (err) => {
        const refusal = memberRefusal(err, "music.description.sharingFull");
        toast.error(t(refusal?.reason ?? "common.error.somethingWentWrong"));
        if (!refusal) return;
        roster.retry();
        draft.goOn(base, refusal.gone, reread());
      },
    });
  };

  const everyoneLabel = t("album.label.everyoneInThisWorkspace");

  return (
    <Modal onClose={() => { if (!saving) onClose(); }} labelledBy="music-share-title">
      <div className="flex flex-col gap-4" data-testid="share-dialog">
        <h2 id="music-share-title" className="text-lg font-semibold" dir="auto">{t("music.heading.shareTitle", { title: list.title })}</h2>

        {!roster.unavailable && (
          <div className="relative flex flex-col gap-1">
            <Search className="pointer-events-none absolute start-2.5 top-2.5 size-4 text-[var(--color-text-muted)]" aria-hidden="true" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("music.placeholder.addPeople")}
              aria-label={t("music.placeholder.addPeople")}
              disabled={saving || full}
              className={`${FIELD} ps-8`}
              style={{ borderColor: "var(--color-border)" }}
              data-testid="share-invite-input"
            />
            {/* No one can be picked before the list they join is there; the spinner or the error below says so. */}
            {needle && ready && (
              matches.length === 0 ? (
                <MusicEmpty size="inline" icon={UserSearch} title={t("music.empty.noPeopleFound")} description={t("music.description.searchByNameOrEmail")} />
              ) : (
                <ul className="flex flex-col rounded-lg border p-1" style={{ borderColor: "var(--color-border)" }}>
                  {matches.map((m) => (
                    <li key={m.user_id}>
                      <button
                        type="button"
                        data-invite={m.user_id}
                        aria-label={t("music.accessibility.addPersonName", { name: m.name })}
                        disabled={saving}
                        onClick={() => invite(m.user_id)}
                        className="flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-start hover:bg-[var(--color-bg-secondary)] focus-visible:outline-2 focus-visible:outline-[var(--color-primary)] disabled:opacity-50"
                      >
                        <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--color-bg-tertiary)] text-xs font-semibold">{initialsOf(m.name)}</span>
                        <span className="min-w-0">
                          <span className="block truncate text-sm font-medium" dir="auto">{m.name}</span>
                          <span className="block truncate text-xs text-[var(--color-text-secondary)]" dir="auto">{m.email}</span>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )
            )}
          </div>
        )}

        {full && <p id="music-share-full" className="text-sm text-[var(--color-text-secondary)]" data-testid="share-full">{t("music.description.sharingFull")}</p>}

        {ready ? (
          <>
            {people.length === 0 && !roster.unavailable && (
              <MusicEmpty size="inline" icon={Users} title={t("music.empty.notSharedWithAnyoneYet")} description={t("music.description.addPeopleAboveToShare")} testId="share-empty" />
            )}
            {people.length > 0 && (
              <div className="flex flex-col gap-1">
                <p className="text-xs font-medium text-[var(--color-text-secondary)]">{t("music.label.peopleWithAccess")}</p>
                <ul className="-mx-1 flex max-h-60 flex-col overflow-y-auto">
                  {people.map(([id, role]) => {
                    const who = names.get(id);
                    const name = who?.name ?? id;
                    return (
                      <li key={id} data-person={id} className="flex items-center gap-3 rounded-lg px-1 py-1.5">
                        <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--color-bg-tertiary)] text-xs font-semibold">{initialsOf(who?.name)}</span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium" dir="auto">{name}</span>
                          {who && <span className="block truncate text-xs text-[var(--color-text-secondary)]" dir="auto">{who.email}</span>}
                        </span>
                        <RoleSelect value={role} onChange={(r) => draft.setPerson(id, r === "remove" ? null : r)} disabled={saving} label={t("album.label.roleForName", { name })} removable testId={`share-role-${id}`} />
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
            {/* A role that may not read the roster (403) is by design; any other failure can be asked again. */}
            {roster.unavailable && (isNotFoundError(roster.error) || !roster.retry
              ? <p className="text-sm text-[var(--color-text-secondary)]">{t("album.description.memberListUnavailable")}</p>
              : <ErrorState compact inline icon={Users} cards="rows" title={t("music.error.couldNotLoadPeople")} testId="share-roster-error" error={roster.error} onRetry={roster.retry} retrying={roster.retrying} />)}
          </>
        ) : stored.isError ? (
          // The stored members could not be read: say so, instead of spinning forever.
          <div className="flex flex-col gap-2" data-testid="share-error">
            <ErrorState compact icon={Users} cards="rows" title={t("music.error.couldNotLoadWhoHasAccess")} error={stored.error} onRetry={() => void stored.refetch()} retrying={stored.isFetching} />
            <div className="flex justify-end">
              <button type="button" onClick={onClose} className="rounded-lg border px-3 py-1.5 text-sm" style={{ borderColor: "var(--color-border)" }} data-testid="share-close">
                {t("common.close")}
              </button>
            </div>
          </div>
        ) : (
          <div className="flex justify-center py-6" role="status" aria-label={t("common.status.loading")}>
            <Loader2 className="size-5 animate-spin text-[var(--color-text-muted)]" aria-hidden="true" />
          </div>
        )}

        <div className="flex items-center justify-between gap-3 rounded-xl border p-3" style={{ borderColor: "var(--color-border)" }}>
          <span className="flex items-center gap-3">
            <span className="flex size-9 items-center justify-center rounded-full bg-[var(--color-bg-tertiary)] text-[var(--color-text-secondary)]">
              <Users className="size-4" aria-hidden="true" />
            </span>
            <span id="music-share-everyone-label" className="text-sm font-medium">{everyoneLabel}</span>
          </span>
          <span className="flex items-center gap-2">
            {everyone && (
              <RoleSelect
                value={everyoneRole}
                onChange={(r) => { if (r !== "remove") draft.setEveryoneRole(r); }}
                disabled={saving}
                label={t("album.label.roleForName", { name: everyoneLabel })}
                testId="share-everyone-role"
              />
            )}
            <button
              type="button"
              role="switch"
              aria-checked={everyone}
              aria-labelledby="music-share-everyone-label"
              data-testid="share-everyone-switch"
              aria-describedby={everyoneBlocked ? "music-share-full" : undefined}
              disabled={saving || !ready || everyoneBlocked}
              onClick={() => draft.setEveryone(!everyone)}
              className={`relative h-6 w-[42px] shrink-0 rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-primary)] disabled:opacity-50 ${everyone ? "bg-[var(--color-primary)]" : "bg-[var(--color-input-border)]"}`}
            >
              <span className={`absolute top-[3px] size-[18px] rounded-full bg-[var(--color-bg)] shadow transition-[inset-inline-start] ${everyone ? "start-[21px]" : "start-[3px]"}`} />
            </button>
          </span>
        </div>

        <p className="text-xs text-[var(--color-text-secondary)]">{t("music.description.songsStayInFiles")}</p>

        <div className="flex justify-end">
          {/* The focus is on this button when a save starts, and stays there: `disabled` would drop it, and Escape and Tab with it. */}
          <button type="button" className={`${BTN_PRIMARY} aria-disabled:opacity-50`} onClick={() => { if (!saving) onDone(); }} disabled={!ready} aria-disabled={saving || undefined} aria-busy={saving || undefined} data-testid="share-done">
            {saving && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
            {t("sharing.done")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
