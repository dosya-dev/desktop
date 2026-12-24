/**
 * Ported from apps/web/src/hooks/use-member-draft.ts - keep in sync with the web copy.
 * The edit a share dialog is making: everyone in the workspace, the people and
 * their roles. Shared by the photo album dialog and the music dialog. Both are
 * mounted when they open, so every opening starts from the stored list.
 *
 * Until the first change it shows the newest stored list, so a list that
 * arrives while the dialog is open is taken over. From the first change on it
 * stays as the person made it, together with `base`, the list it was made on.
 * A save sends both (PUT .../members), and the server applies only what was
 * changed here: a dialog open since before somebody was removed cannot bring
 * them back. A dialog sends everybody who was not taken off in it, also people
 * whose names it does not know: they may have joined a moment ago. Who has left
 * the workspace is the server's to know, it drops their rows itself.
 */
import { useMemo, useState } from 'react';
import { ApiError } from '@/lib/api-client';
import type { MessageKey } from '../../i18n/keys';

export type MemberRole = 'viewer' | 'contributor' | 'editor';

/** One row of a member list, as the server takes it. */
export interface MemberEntry {
  principal_type: 'user' | 'workspace';
  principal_id: string;
  role: MemberRole;
}

interface Draft {
  base: MemberEntry[];
  everyone: boolean;
  everyoneRole: MemberRole;
  picked: Map<string, MemberRole>;
}

function draftOf(stored: readonly MemberEntry[]): Draft {
  const everyone = stored.find((m) => m.principal_type === 'workspace');
  return {
    base: stored.map(({ principal_type, principal_id, role }) => ({ principal_type, principal_id, role })),
    everyone: !!everyone,
    everyoneRole: everyone?.role ?? 'viewer',
    picked: new Map(stored.filter((m) => m.principal_type === 'user').map((m) => [m.principal_id, m.role])),
  };
}

/** Everyone (under '') and the people with their roles: one rule holds for both. */
const rolesOf = (d: Draft) => new Map<string, MemberRole>(d.everyone ? [...d.picked, ['', d.everyoneRole]] : d.picked);

/** The same changes on a newer list, by the server's rules: off stays off, added stays added, a new role goes only to somebody still on it. */
function onto(stored: readonly MemberEntry[], d: Draft): Draft {
  const before = rolesOf(draftOf(d.base));
  const here = rolesOf(d);
  const next = draftOf(stored);
  const now = rolesOf(next);
  for (const id of before.keys()) if (!here.has(id)) now.delete(id);
  for (const [id, role] of here) if (!before.has(id) || (before.get(id) !== role && now.has(id))) now.set(id, role);
  const everyoneRole = now.get('');
  now.delete('');
  return { base: next.base, everyone: everyoneRole !== undefined, everyoneRole: everyoneRole ?? d.everyoneRole, picked: now };
}

/**
 * Why the server did not take a list (400): the sentence to show, and the people it did not find in the workspace.
 * `full` is the caller's sentence for a list with no place left. Null for any other failure: the same save can simply go out again.
 */
export function memberRefusal(err: unknown, full: MessageKey): { reason: MessageKey; gone: string[] } | null {
  if (!(err instanceof ApiError) || err.status !== 400) return null;
  const { code, user_ids: ids } = err.data;
  const gone = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
  if (gone.length > 0) return { reason: 'sharing.error.someoneOnThisListIsNoLongerInThisWorkspace', gone };
  return { reason: code === 'too_many_members' ? full : 'common.error.somethingWentWrong', gone };
}

/**
 * `stored` is the newest list known, undefined while none has loaded: then there is nothing to change or to save.
 * While `saving` nothing changes either: the dialog closes when the save is done, and a tick made meanwhile would be lost with it.
 */
export function useMemberDraft(stored: readonly MemberEntry[] | undefined, saving: boolean) {
  const [edit, setEdit] = useState<Draft | null>(null);
  const newest = useMemo(() => (stored ? draftOf(stored) : null), [stored]);
  const draft = edit ?? newest;
  const change = (patch: (d: Draft) => Partial<Draft>) => {
    if (saving) return;
    setEdit((prev) => {
      const from = prev ?? newest;
      return from && { ...from, ...patch(from) };
    });
  };

  return {
    ready: draft !== null,
    base: draft?.base ?? [],
    everyone: draft?.everyone ?? false,
    everyoneRole: draft?.everyoneRole ?? 'viewer',
    /** The people on the list, by user id. */
    picked: draft?.picked ?? new Map<string, MemberRole>(),
    setEveryone: (everyone: boolean) => change(() => ({ everyone })),
    setEveryoneRole: (everyoneRole: MemberRole) => change(() => ({ everyoneRole })),
    /** Give one person a role, or null to take them off the list. */
    setPerson: (id: string, role: MemberRole | null) => change((d) => {
      const picked = new Map(d.picked);
      if (role === null) picked.delete(id); else picked.set(id, role);
      return { picked };
    }),
    /**
     * The server refused the list made on `base`: take off who is `gone`, and go on from the list as it is now (`read`).
     * What was changed here, also while that was on its way, stays changed on top of it.
     */
    goOn: (base: MemberEntry[], gone: string[], read: Promise<readonly MemberEntry[] | undefined>) => {
      if (gone.length > 0) setEdit((prev) => {
        const from = prev ?? newest;
        return from && { ...from, picked: new Map([...from.picked].filter(([id]) => !gone.includes(id))) };
      });
      // Another base means it already goes on from a newer list.
      read.then((now) => { if (now) setEdit((prev) => (prev?.base === base ? onto(now, prev) : prev)); }, () => {});
    },
  };
}
