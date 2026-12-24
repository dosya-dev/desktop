// Ported from apps/web/src/components/hide-modal.tsx - keep in sync with the web copy.
import { useState, useEffect, useRef } from "react";
import { Eye, EyeOff, UserMinus, Shield, Loader2, Check, type LucideIcon } from "lucide-react";
import { toast } from "sonner";
import { api, ApiError } from "@/lib/api-client";
import { ErrorState, errorReason, isNotFoundError } from "@/components/ErrorState";
import { Modal } from "@/components/files/Modal";
import { useT } from "@/lib/i18n";
import { usePermissions } from "@/lib/use-permissions";
import type { MessageKey } from "../../../i18n/keys";
import { autoDir, useAutoDir } from "@/lib/bidi-ui";

interface HideModalProps {
  open: boolean;
  target: { id: string; name: string; type: "file" | "folder" } | null;
  workspaceId: string;
  onClose: () => void;
  onDone: () => void;
}

// "only_users" is never offered: only the album code sets it, on an album's
// own folder, and the server refuses it from here. None of the options is
// chosen then, and Apply waits until one is.
type HiddenMode = "none" | "everyone" | "users" | "roles" | "only_users";

/** Long enough for a slow link, short enough that nobody waits on a dead one. */
export const HIDE_LOAD_TIMEOUT_MS = 15_000;

/**
 * Changes on their way, by address. What is saved is read after them: read
 * before, it is the old state, and Apply would put that back.
 */
const running = new Map<string, Promise<unknown>>();

interface Member { user_id: string; name: string; email: string; role_id: string; is_you: boolean }
interface Role { id: string; name: string }

/**
 * One read for the open dialog, with a deadline: a request that never answers
 * (a stalled connection after the machine slept, say) must not leave the
 * dialog spinning forever. The returned cleanup ends it, so an answer that
 * comes after the dialog closed or moved to another item is dropped.
 */
function load<T extends { ok: boolean }>(path: string, onData: (data: T) => void, onError: (err: unknown) => void): () => void {
  let live = true;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), HIDE_LOAD_TIMEOUT_MS);
  const read = () => api.get<T>(path, ctrl.signal);
  const change = running.get(path);
  (change
    ? Promise.race([change, new Promise((_, stop) => ctrl.signal.addEventListener("abort", stop))]).then(read)
    : read())
    .then((data) => {
      if (!live) return;
      if (data?.ok) onData(data); else onError(new Error("No answer"));
    })
    .catch((err: unknown) => { if (live) onError(err); })
    .finally(() => clearTimeout(timer));
  return () => { live = false; clearTimeout(timer); ctrl.abort(); };
}

export function HideModal({ open, target, workspaceId, onClose, onDone }: HideModalProps) {
  const ownDir = useAutoDir();
  const t = useT();
  // What the server has saved, or null while it is not known: loading, or the
  // read failed (`stateError` says why). Nothing can be applied until it is,
  // because Apply overwrites it.
  const [saved, setSaved] = useState<{ mode: HiddenMode; targets: string[] } | null>(null);
  const [stateError, setStateError] = useState("");
  const [mode, setMode] = useState<HiddenMode>("none");
  const [selectedTargets, setSelectedTargets] = useState<Set<string>>(new Set());
  // The lists only put names in the pickers. Either can be refused on its own
  // (a role may hide files and not see the Team page); null is "not loaded".
  const [members, setMembers] = useState<Member[] | null>(null);
  const [membersError, setMembersError] = useState<unknown>(null);
  const [roles, setRoles] = useState<Role[] | null>(null);
  const [rolesError, setRolesError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  // The server's own sentence takes its own direction; a translation follows the page.
  const [errorRaw, setErrorRaw] = useState(false);
  // Bumped by Retry and Try again, to read once more.
  const [stateAttempt, setStateAttempt] = useState(0);
  const [listsAttempt, setListsAttempt] = useState(0);

  // Each opening starts with nothing known, in the same render, so the item
  // shown before can neither be seen nor applied while this one loads. Keyed
  // on the target's identity, not the object: a parent re-render that builds a
  // fresh { id, name, type } must not restart the load.
  const endpoint = target ? `/api/${target.type === "file" ? "files" : "folders"}/${target.id}/hide` : null;
  const openFor = open ? endpoint : null;
  const [shownFor, setShownFor] = useState<string | null>(null);
  if (shownFor !== openFor) {
    setShownFor(openFor);
    if (openFor) {
      setSaved(null);
      setStateError("");
      setError("");
      setMembers(null);
      setMembersError(null);
      setRoles(null);
      setRolesError(null);
    }
  }

  // The opening on screen, an object of its own each time. An answer to Apply
  // can come after the dialog was closed, and open for another item by then.
  const opening = useRef<object | null>(null);
  useEffect(() => {
    opening.current = openFor ? {} : null;
    setLoading(false);
    return () => { opening.current = null; };
  }, [openFor]);

  useEffect(() => {
    if (!openFor) return;
    return load<{ ok: boolean; hidden_mode?: string; rules?: { target_id: string }[] }>(openFor, (data) => {
      const state = { mode: (data.hidden_mode ?? "none") as HiddenMode, targets: (data.rules ?? []).map((r) => r.target_id) };
      setSaved(state);
      setMode(state.mode);
      setSelectedTargets(new Set(state.targets));
    }, (err) => setStateError(err instanceof ApiError ? err.message : t("common.error.canTReachTheServerCheckYourConnectionAnd")));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openFor, stateAttempt]);

  useEffect(() => {
    if (!openFor) return;
    return load<{ ok: boolean; members?: Member[] }>(`/api/team?workspace_id=${workspaceId}`, (data) => setMembers(data.members ?? []), setMembersError);
  }, [openFor, workspaceId, listsAttempt]);

  useEffect(() => {
    if (!openFor) return;
    return load<{ ok: boolean; roles?: Role[] }>(`/api/roles?workspace_id=${workspaceId}`, (data) => setRoles(data.roles ?? []), setRolesError);
  }, [openFor, workspaceId, listsAttempt]);

  const retryLists = () => { setMembersError(null); setRolesError(null); setListsAttempt((n) => n + 1); };
  const retryState = () => { setStateError(""); setStateAttempt((n) => n + 1); retryLists(); };

  // Picking the saved mode again brings its people or roles back, so a list
  // whose names never loaded is not lost by a look at another option.
  const pickMode = (next: HiddenMode) => {
    setMode(next);
    setSelectedTargets(new Set(next === saved?.mode ? saved.targets : []));
  };

  const toggleTarget = (id: string) => {
    setSelectedTargets((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const handleSubmit = async () => {
    if (!target || !endpoint || !saved) return;
    setError("");
    const body: Record<string, unknown> = { hidden_mode: mode };
    if (mode === "users" || mode === "roles") {
      if (selectedTargets.size === 0) {
        setError(mode === "users" ? t("file-security.error.selectAtLeastOneUser") : t("file-security.error.selectAtLeastOneRole")); setErrorRaw(false);
        return;
      }
      body.targets = Array.from(selectedTargets);
    }
    const mine = opening.current;
    const isHere = () => opening.current === mine;
    const fail = (why: string, raw = false) => {
      if (isHere()) { setError(why); setErrorRaw(raw); }
      else toast.error(t("file-security.error.failedToUpdateVisibility"), { description: autoDir(target.name) });
    };
    setLoading(true);
    const change = api.post<{ ok: boolean; error?: string }>(endpoint, body).finally(() => running.delete(endpoint));
    running.set(endpoint, change.catch(() => {}));
    try {
      const res = await change;
      if (res.ok) {
        toast.success(mode === "none" ? t("file-security.status.nowVisible") : t("common.status.hidden"), {
          description: mode === "none"
            ? t("file-security.description.targetnameIsNowVisibleToEveryone", { targetName: target.name })
            : t("file-security.description.targetnameIsNowHidden", { targetName: target.name }),
        });
        onDone();
        if (isHere()) onClose();
      } else {
        fail(res.error ?? t("common.error.failed"), res.error != null);
      }
    } catch (err) {
      const why = errorReason(err);
      fail(why ?? t("file-security.error.failedToUpdateVisibility"), err instanceof ApiError && why === err.message);
    }
    if (isHere()) setLoading(false);
  };

  // You can't hide your own files from yourself or your own role - still shown, but disabled.
  // The permission map knows your role too, for when the member list is refused.
  const { roleId } = usePermissions();
  const myRoleId = members?.find((m) => m.is_you)?.role_id ?? roleId;

  const MODES: { value: HiddenMode; label: MessageKey; desc: MessageKey; icon: React.ReactNode }[] = [
    { value: "none", label: "file-security.status.visible", desc: "file-security.label.everyoneCanSeeThis", icon: <Eye size={16} className="text-[var(--color-text-muted)]" /> },
    { value: "everyone", label: "file-security.label.hiddenFromEverybody", desc: "file-security.label.onlyYouCanSeeThis", icon: <EyeOff size={16} className="text-red-500" /> },
    { value: "users", label: "file-security.label.hiddenFromSpecificUsers", desc: "file-security.description.selectWhichUsersCanTSeeThis", icon: <UserMinus size={16} className="text-blue-500" /> },
    { value: "roles", label: "file-security.label.hiddenFromSpecificRoles", desc: "file-security.description.selectWhichRolesCanTSeeThis", icon: <Shield size={16} className="text-violet-500" /> },
  ];

  if (!open || !target) return null;

  return (
    <Modal onClose={onClose} maxWidth={384}>
      <h3 className="mb-4 text-lg font-semibold">{t("file-security.heading.hideFile", { kind: target.type })}</h3>

      {stateError ? (
        <div className="flex flex-col items-center gap-3 py-4 text-center" role="alert">
          <p className="text-sm text-[var(--color-danger)]">{stateError}</p>
          <button
            type="button"
            onClick={retryState}
            className="rounded-lg border px-3 py-1.5 text-sm hover:bg-[var(--color-bg-secondary)]"
            style={{ borderColor: "var(--color-border)" }}
          >
            {t("common.retry")}
          </button>
        </div>
      ) : !saved ? (
        <div className="flex justify-center py-6" role="status" aria-label={t("common.status.loading")}><Loader2 size={20} className="animate-spin text-[var(--color-text-muted)]" /></div>
      ) : (
        <div className="space-y-2">
          {MODES.map((m) => (
            <label
              key={m.value}
              className={`flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 transition-colors ${mode === m.value ? "border-[var(--color-primary)] bg-[var(--color-bg-secondary)]" : "hover:bg-[var(--color-bg-secondary)]"}`}
              style={mode === m.value ? undefined : { borderColor: "var(--color-border)" }}
            >
              <input
                type="radio"
                name="hide-mode"
                checked={mode === m.value}
                onChange={() => pickMode(m.value)}
                className="mt-0.5 accent-[var(--color-primary)]"
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-sm font-medium">{m.icon} {t(m.label)}</div>
                <p className="mt-0.5 text-xs text-[var(--color-text-muted)]">{t(m.desc)}</p>
              </div>
            </label>
          ))}

          {/* User picker */}
          {mode === "users" && (!members ? (
            <PickerNotLoaded error={membersError} both={!!membersError && !!rolesError} title={t("team.error.couldNotLoadMembers")} icon={UserMinus} onRetry={retryLists} />
          ) : (
            <div className="max-h-40 overflow-y-auto rounded-lg border" style={{ borderColor: "var(--color-border)" }}>
              {members.length === 0 ? (
                <p className="py-3 text-center text-xs text-[var(--color-text-muted)]">{t("file-security.empty.noMembersFound")}</p>
              ) : members.map((m) => (
                <button
                  key={m.user_id}
                  disabled={m.is_you}
                  className={`flex w-full items-center gap-2 border-b px-3 py-2 text-start text-xs last:border-b-0 ${m.is_you ? "cursor-not-allowed opacity-50" : "hover:bg-[var(--color-bg-secondary)]"} ${selectedTargets.has(m.user_id) ? "bg-blue-50" : ""}`}
                  style={{ borderColor: "var(--color-border)" }}
                  onClick={() => { if (!m.is_you) toggleTarget(m.user_id); }}
                >
                  {selectedTargets.has(m.user_id) && <Check size={12} className="shrink-0 text-blue-600" />}
                  <span className="flex-1 truncate">{m.name}{m.is_you && ` ${t("common.label.you")}`}</span>
                  <span className="truncate text-[var(--color-text-muted)]">{m.email}</span>
                </button>
              ))}
            </div>
          ))}

          {/* Role picker */}
          {mode === "roles" && (!roles ? (
            <PickerNotLoaded error={rolesError} both={!!membersError && !!rolesError} icon={Shield} onRetry={retryLists} />
          ) : (
            <div className="max-h-40 overflow-y-auto rounded-lg border" style={{ borderColor: "var(--color-border)" }}>
              {roles.length === 0 ? (
                <p className="py-3 text-center text-xs text-[var(--color-text-muted)]">{t("file-security.empty.noRolesFound")}</p>
              ) : roles.map((r) => {
                const isMine = r.id === myRoleId;
                return (
                  <button
                    key={r.id}
                    disabled={isMine}
                    className={`flex w-full items-center gap-2 border-b px-3 py-2 text-start text-xs last:border-b-0 ${isMine ? "cursor-not-allowed opacity-50" : "hover:bg-[var(--color-bg-secondary)]"} ${selectedTargets.has(r.id) ? "bg-violet-50" : ""}`}
                    style={{ borderColor: "var(--color-border)" }}
                    onClick={() => { if (!isMine) toggleTarget(r.id); }}
                  >
                    {selectedTargets.has(r.id) && <Check size={12} className="shrink-0 text-violet-600" />}
                    <span className="flex-1 truncate">{r.name}{isMine && ` ${t("file-security.label.yourRole")}`}</span>
                  </button>
                );
              })}
            </div>
          ))}

          {(mode === "users" || mode === "roles") && selectedTargets.size > 0 && (
            <p className="text-xs text-[var(--color-text-muted)]">{t("file-security.description.countSelected", { count: String(selectedTargets.size) })}</p>
          )}

          {error && (
            <p dir={errorRaw ? ownDir : undefined} className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-[var(--color-danger)]">{error}</p>
          )}
        </div>
      )}

      <div className="mt-5 flex justify-end gap-2">
        <button onClick={onClose} className="rounded-lg border px-4 py-2 text-sm" style={{ borderColor: "var(--color-border)" }}>
          {t("common.cancel")}
        </button>
        <button
          onClick={handleSubmit}
          disabled={loading || !saved || mode === "only_users"}
          className="flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)] disabled:opacity-50"
          style={{ background: "var(--color-primary)" }}
        >
          {loading && <Loader2 size={14} className="animate-spin" />}
          {t("file-security.apply")}
        </button>
      </div>
    </Modal>
  );
}

/** In place of a picker whose names are not here: still on their way, or why they are not. */
function PickerNotLoaded({ error, both, title, icon, onRetry }: {
  error: unknown;
  /** Neither list could be loaded: the sentence names both. */
  both: boolean;
  title?: string;
  icon: LucideIcon;
  onRetry: () => void;
}) {
  const t = useT();
  if (!error) {
    return <div className="flex justify-center rounded-lg border py-3" style={{ borderColor: "var(--color-border)" }}><Loader2 size={14} className="animate-spin text-[var(--color-text-muted)]" /></div>;
  }
  const why = errorReason(error);
  const bothTitle = why
    ? t("file-security.error.membersAndRolesCouldNotBeLoadedLoadError", { loadError: why })
    : t("file-security.error.membersAndRolesCouldNotBeLoaded");
  return (
    <ErrorState
      compact
      inline
      icon={icon}
      title={both ? bothTitle : title}
      description={both ? undefined : why}
      // Asking again cannot help a role that may not see the list.
      onRetry={isNotFoundError(error) ? undefined : onRetry}
      testId="hide-list-error"
    />
  );
}
