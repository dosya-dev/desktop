import { useState, useRef, useEffect, useId } from "react";
import { ErrorState, errorReason } from "@/components/ErrorState";
import { useDialog } from "@/lib/use-dialog";
import { useLocation } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Settings,
  Palette,
  HardDrive,
  Shield,
  Users,
  AlertTriangle,
  Save,
  Pencil,
  Trash2,
  ImagePlus,
  LogOut,
  Globe,
  Eraser,
  RotateCcw,
  Bug,
  Sparkles,
} from "lucide-react";
import { api, ApiError, apiRequest } from "@/lib/api-client";
import { useWorkspace } from "@/lib/workspace-context";
import { usePermissions } from "@/lib/use-permissions";
import { formatBytes } from "@/lib/format";
import { toast } from "sonner";
import { autoDir, ipcErrorText } from "@/lib/bidi-ui";
import { webAppUrl } from "../lib/web-app-url";
import { SwatchPicker } from "../components/SwatchPicker";
import { openReport } from "../lib/report-problem-store";
import { useWorkspaceIconVersion, workspaceIconUrl } from "@/lib/workspace-icon-version";
import { useT } from "@/lib/i18n";
import { notifyKeptCleared } from "@/lib/music-keep";
import { AiSearchSection } from "@/components/settings/AiSearchSection";
import type { MessageKey } from "../../i18n/keys";

/** Shape of GET /api/workspaces/:id. */
interface SettingsResponse {
  ok: boolean;
  workspace: {
    id: string;
    name: string;
    slug: string;
    icon_initials: string;
    icon_color: string;
    icon_image_url: string | null;
  };
  settings: {
    /** null: no limit. */
    max_file_size_gb: number | null;
    max_total_storage_gb: number | null;
    max_storage_per_member_gb: number | null;
    max_concurrent_uploads: number;
    allowed_extensions: string | null;
    blocked_extensions: string | null;
    /** Missing for a role that may not open the settings: the server keeps it back. */
    require_2fa?: number;
    disable_share_links: number;
    force_share_password: number;
    share_max_expiry_days: number | null;
  } | null;
}

/**
 * What the forms hold. A limit is the text of its field, and "" is "no limit":
 * no number stands for it, because 0 is a value old workspaces really have.
 */
interface FormValues {
  name: string;
  icon_color: string;
  max_file_size_gb: string;
  max_total_storage_gb: string;
  max_storage_per_member_gb: string;
  max_concurrent_uploads: string;
  require_2fa: boolean;
  disable_share_links: boolean;
  force_share_password: boolean;
}
type Edits = Partial<FormValues>;

const GENERAL_FIELDS = ["name", "icon_color"] as const;
const LIMIT_FIELDS = ["max_file_size_gb", "max_total_storage_gb", "max_storage_per_member_gb", "max_concurrent_uploads"] as const;
const SECURITY_FIELDS = ["require_2fa", "disable_share_links", "force_share_password"] as const;

/** The server's answer as the forms show it. */
function savedValues({ workspace, settings: s }: SettingsResponse): FormValues {
  const limit = (v: number | null | undefined) => (v == null ? "" : String(v));
  return {
    name: workspace.name,
    icon_color: workspace.icon_color,
    max_file_size_gb: limit(s?.max_file_size_gb),
    max_total_storage_gb: limit(s?.max_total_storage_gb),
    max_storage_per_member_gb: limit(s?.max_storage_per_member_gb),
    max_concurrent_uploads: limit(s?.max_concurrent_uploads),
    require_2fa: !!s?.require_2fa,
    disable_share_links: !!s?.disable_share_links,
    force_share_password: !!s?.force_share_password,
  };
}

/** The edits without those that `gone` has with the same value. */
function without(edits: Edits, gone: Edits): Edits {
  return Object.fromEntries(Object.entries(edits).filter(([f, v]) => gone[f as keyof FormValues] !== v));
}

/** Changed fields as the server takes them: a switch is 0 or 1, an empty limit is null. */
function toBody(edits: Edits): Record<string, string | number | null> {
  const isLimit = (f: string) => (LIMIT_FIELDS as readonly string[]).includes(f);
  return Object.fromEntries(Object.entries(edits).map(([f, v]) => [
    f,
    typeof v === "boolean" ? Number(v) : isLimit(f) ? (v.trim() === "" ? null : Number(v)) : v,
  ]));
}

type Tab = "general" | "limits" | "security" | "ai-search" | "roles" | "danger";

/**
 * What PUT /api/workspaces/:id/settings demands for the Hard limits form, per
 * field (its fieldPermMap). Only changed limits are sent, so one of these is
 * enough to save that one; a caller holding none is told so here instead of by
 * the 403.
 */
const LIMIT_PERMISSIONS = [
  "change_max_file_size",
  "change_total_storage_cap",
  "change_storage_per_member",
  "change_max_concurrent_uploads",
] as const;

function isTab(v: string | null): v is Tab {
  return v !== null && TABS.some((t) => t.id === v);
}

const TABS: { id: Tab; label: MessageKey; icon: React.ReactNode }[] = [
  { id: "general", label: "settings.label.general", icon: <Settings size={16} /> },
  { id: "limits", label: "settings.label.hardLimits", icon: <HardDrive size={16} /> },
  { id: "security", label: "settings.label.security", icon: <Shield size={16} /> },
  { id: "ai-search", label: "settings.label.aiSearch", icon: <Sparkles size={16} /> },
  { id: "roles", label: "settings.label.roles", icon: <Users size={16} /> },
  { id: "danger", label: "profile.heading.dangerZone", icon: <AlertTriangle size={16} /> },
];


/**
 * The switcher in the sidebar changes the workspace and leaves this page open.
 * Everything on it belongs to one workspace, so the key starts it afresh for
 * the next one: nothing typed, picked or still being saved can reach another
 * workspace. Only the open tab carries over.
 */
export function SettingsPage() {
  const { active } = useWorkspace();
  // `?tab=<id>` lands the user on a section.
  const location = useLocation();
  const requestedTab = new URLSearchParams(location.search).get("tab");
  // Personas settings are each member's own and live on /personas/settings,
  // not here.
  const [tab, setTab] = useState<Tab>(() => (isTab(requestedTab) ? requestedTab : "general"));
  useEffect(() => { if (isTab(requestedTab)) setTab(requestedTab); }, [requestedTab]);

  return <WorkspaceSettings key={active?.id ?? "none"} workspaceId={active?.id} tab={tab} onTab={setTab} />;
}

function WorkspaceSettings({ workspaceId, tab, onTab }: { workspaceId: string | undefined; tab: Tab; onTab: (tab: Tab) => void }) {
  const fid = useId();
  const t = useT();
  const queryClient = useQueryClient();
  const { can } = usePermissions();
  const canSaveLimits = LIMIT_PERMISSIONS.some((p) => can(p));
  // The security toggles are all manage_settings fields on the server.
  const canSaveSecurity = can("manage_settings");

  const tabs = TABS;

  // GET /api/workspaces/:id - NOT /:id/settings, which is PUT-only on the API.
  // The old URL 404'd on every load, so `data` was always undefined: the whole
  // page rendered with blank fields, and the icon uploader's `hasImage` was
  // permanently false, which is why a successful icon upload still showed the
  // initials instead of the new image.
  const settingsKey = ["settings", workspaceId];
  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: settingsKey,
    queryFn: () => api.get<SettingsResponse>(`/api/workspaces/${workspaceId}`),
    enabled: !!workspaceId,
    // Rules somebody is about to change: the cached copy may paint first, but
    // every visit asks what the server has now.
    staleTime: 0,
    // Offline this fails and shows the error state, instead of waiting for the
    // connection with neither a form nor a reason on screen. It recovers by
    // itself once the connection is back.
    networkMode: "always",
    refetchOnReconnect: true,
  });
  // The workspace's own settings did not load: the forms that edit them are
  // withheld (blank fields would invite saving blanks over real values). The
  // device-side and link-out tabs do not read them and stay usable.
  const formBlocked = isError && !data;

  const workspace = data?.workspace;

  // Only what the person changed is kept, on top of the server's values. Those
  // can change underneath at any time and show at once, and a save never sends
  // a field that was merely on screen.
  const saved = data?.workspace ? savedValues(data) : null;
  const [edits, setEdits] = useState<Edits>({});
  const values = saved && { ...saved, ...edits };

  // The three saves follow the same rules.
  const saveOptions = (part: "workspace" | "settings", done: MessageKey, failed: MessageKey) => ({
    // Offline, a save fails at once and says so. Held back (the default) it
    // would run by itself once the connection returns, and change a workspace
    // rule at a moment nobody chose.
    networkMode: "always" as const,
    mutationFn: async (sent: Edits) => {
      // Nothing changed: nothing to write, and the server refuses an empty
      // body. The refetch below still brings what it has now.
      if (Object.keys(sent).length === 0) return;
      await api.put(`/api/workspaces/${workspaceId}${part === "settings" ? "/settings" : ""}`, toBody(sent));
    },
    onSuccess: (_res: void, sent: Edits) => {
      // What was accepted is the server's value from here on, so the fields do
      // not fall back to the old one until the refetch answers. What was
      // changed again while the save ran stays, as unsaved.
      queryClient.setQueryData<SettingsResponse>(settingsKey, (d) => d && { ...d, [part]: { ...d[part], ...toBody(sent) } });
      setEdits((now) => without(now, sent));
      queryClient.invalidateQueries({ queryKey: ["settings"] });
      if (part === "workspace") queryClient.invalidateQueries({ queryKey: ["workspaces"] });
      toast.success(t(done));
    },
    onError: (err: Error) => {
      toast.error(err instanceof ApiError ? autoDir(err.message) : t(failed));
      // No clear refusal: the server may have stored it before the answer got
      // lost, and a rule must not look on from the values read before.
      if (!(err instanceof ApiError && err.status >= 400 && err.status < 500)) {
        void queryClient.invalidateQueries({ queryKey: ["settings"] });
      }
    },
  });
  const saveGeneralMut = useMutation(saveOptions("workspace", "settings.label.workspaceUpdated", "settings.error.failedToSave"));
  const saveLimitsMut = useMutation(saveOptions("settings", "settings.label.limitsUpdated", "settings.error.failedToSaveLimits"));
  const saveSecurityMut = useMutation(saveOptions("settings", "settings.label.securitySettingsUpdated", "settings.error.failedToSaveSecuritySettings"));

  // An edit that equals the server's value is no change any more, and must not
  // hide or overwrite a newer one. Not while a save runs: it may be about to
  // store the very value this edit takes back.
  const saving = saveGeneralMut.isPending || saveLimitsMut.isPending || saveSecurityMut.isPending;
  const unsaved = without(edits, saved ?? {});
  if (!saving && Object.keys(unsaved).length < Object.keys(edits).length) setEdits(unsaved);

  const edit = <F extends keyof FormValues>(field: F) => (value: FormValues[F]) =>
    setEdits((now) => ({ ...now, [field]: value }));
  /** The unsaved fields of one form. */
  const changed = (fields: readonly (keyof FormValues)[]): Edits =>
    Object.fromEntries(Object.entries(unsaved).filter(([f]) => (fields as readonly string[]).includes(f)));

  const limitsRef = useRef<HTMLDivElement>(null);
  const saveLimits = () => {
    // "5e" in a number field reads as empty, and empty is saved as "no limit":
    // the browser points at the field and says what is wrong instead.
    const unreadable = [...(limitsRef.current?.querySelectorAll("input") ?? [])].find((i) => i.validity.badInput);
    if (unreadable) unreadable.reportValidity();
    else saveLimitsMut.mutate(changed(LIMIT_FIELDS));
  };

  if (isLoading) {
    return (
      <div className="space-y-4" data-testid="settings-page">
        <h1 className="text-2xl font-semibold">{t("common.label.settings")}</h1>
        <div className="h-64 animate-pulse rounded-xl bg-[var(--color-bg-tertiary)]" />
      </div>
    );
  }

  // A dead `PERMISSIONS` array lived here: seven hand-picked keys out of the
  // registry's thirty-five, declared inside the render body and referenced by
  // nothing. This page does not draw a role matrix at all - the Roles section
  // below links out to the web app - so the list was only ever a trap waiting
  // for someone to wire it up and ship a permission table that silently
  // omitted twenty-eight keys, which is precisely the defect the web page's
  // own matrix had (it listed two permissions that do not exist and missed
  // twenty-three that do).

  return (
    <div className="flex h-full gap-6" data-testid="settings-page">
      {/* Sidebar Tabs */}
      <div className="w-48 space-y-1" data-testid="settings-tabs">
        {tabs.map((tb) => (
          <button
            key={tb.id}
            onClick={() => onTab(tb.id)}
            className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors ${
              tab === tb.id
                ? "bg-[var(--color-primary)]/10 font-medium text-[var(--color-primary-text)]"
                : "text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-secondary)]"
            }`}
          >
            {tb.icon}
            {t(tb.label)}
          </button>
        ))}
      </div>

      {/* Content */}
      <div className="flex-1">
        {formBlocked && (tab === "general" || tab === "limits" || tab === "security") && (
          <ErrorState testId="settings-error" error={error} onRetry={() => { void refetch(); }} retrying={isFetching} />
        )}
        {tab === "general" && workspace && values && (
          <Section title={t("settings.tooltip.workspaceInfo")}>
            <div className="space-y-5">
              {/* Workspace icon/photo */}
              <WorkspaceIconUpload
                workspaceId={workspace.id}
                currentColor={values.icon_color}
                currentInitials={workspace.icon_initials}
                hasImage={!!workspace.icon_image_url}
              />

              <div>
                <label htmlFor={`${fid}-name`} className="mb-1 block text-sm font-medium">{t("common.label.name")}</label>
                <input
                  id={`${fid}-name`}
                  type="text"
                  value={values.name}
                  onChange={(e) => edit("name")(e.target.value)}
                  className="w-full max-w-sm rounded-lg border px-3 py-2 text-sm outline-none focus:border-[var(--color-primary)]"
                  style={{ borderColor: "var(--color-border)" }}
                />
              </div>
              <div>
                <label className="mb-2 block text-sm font-medium">{t("settings.label.iconColor")}</label>
                <p className="mb-2 text-xs text-[var(--color-text-muted)]">{t("settings.label.usedWhenNoCustomPhotoIsSet")}</p>
                <SwatchPicker value={values.icon_color} onChange={edit("icon_color")} label={t("common.label.workspaceColour")} />
              </div>
              <button
                onClick={() => saveGeneralMut.mutate(changed(GENERAL_FIELDS))}
                disabled={saveGeneralMut.isPending}
                className="flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)]"
                style={{ background: "var(--color-primary)" }}
              >
                <Save size={14} />
                {t("settings.action.saveChanges")}
              </button>
            </div>
          </Section>
        )}
        {tab === "general" && (
          <div className="mt-6">
            <Section title={t("settings.tooltip.troubleshooting")}>
              <TroubleshootingSection />
            </Section>
          </div>
        )}

        {tab === "limits" && values && (
          <Section title={t("settings.label.hardLimits")}>
            <div ref={limitsRef} className="space-y-4 max-w-sm">
              <NumberInput
                label={t("settings.label.maxUploadFileSizeGB")}
                value={values.max_file_size_gb}
                onChange={edit("max_file_size_gb")}
                placeholder={t("file-requests.placeholder.unlimited")}
              />
              <NumberInput
                label={t("settings.label.totalWorkspaceStorageCapGB")}
                value={values.max_total_storage_gb}
                onChange={edit("max_total_storage_gb")}
                placeholder={t("file-requests.placeholder.unlimited")}
              />
              <NumberInput
                label={t("settings.label.storagePerMemberGB")}
                value={values.max_storage_per_member_gb}
                onChange={edit("max_storage_per_member_gb")}
                placeholder={t("file-requests.placeholder.unlimited")}
              />
              {/* No "unlimited" here: the server always wants a number for it. */}
              <NumberInput
                label={t("settings.label.maxSimultaneousUploadsPerMember")}
                value={values.max_concurrent_uploads}
                onChange={edit("max_concurrent_uploads")}
              />
              <button
                onClick={saveLimits}
                disabled={saveLimitsMut.isPending || !canSaveLimits}
                className="flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)] disabled:opacity-50"
                style={{ background: "var(--color-primary)" }}
              >
                <Save size={14} />
                {t("settings.action.saveLimits")}
              </button>
              {!canSaveLimits && (
                <p className="text-xs text-[var(--color-text-muted)]">
                  {t("settings.description.yourRoleDoesNotAllowChangingTheseLimits")}
                </p>
              )}
            </div>
          </Section>
        )}

        {tab === "security" && values && (
          <Section title={t("settings.label.security")}>
            <div className="space-y-4 max-w-sm">
              {/* Kept back from this role: no switch, rather than one that says "off". */}
              {data?.settings?.require_2fa !== undefined && (
                <Toggle
                  label={t("settings.label.require2FAForAllMembers")}
                  description={t("settings.description.membersMustEnableTwoFactorAuthentication")}
                  checked={values.require_2fa}
                  onChange={edit("require_2fa")}
                />
              )}
              <Toggle
                label={t("settings.label.disableShareLinks")}
                description={t("settings.label.preventMembersFromCreatingPublicShareLinks")}
                checked={values.disable_share_links}
                onChange={edit("disable_share_links")}
              />
              <Toggle
                label={t("settings.label.forcePasswordOnShareLinks")}
                description={t("settings.description.allShareLinksMustBePasswordProtected")}
                checked={values.force_share_password}
                onChange={edit("force_share_password")}
              />
              <button
                onClick={() => saveSecurityMut.mutate(changed(SECURITY_FIELDS))}
                disabled={saveSecurityMut.isPending || !canSaveSecurity}
                className="flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)] disabled:opacity-50"
                style={{ background: "var(--color-primary)" }}
              >
                <Save size={14} />
                {t("settings.action.saveSecurity")}
              </button>
              {!canSaveSecurity && (
                <p className="text-xs text-[var(--color-text-muted)]">
                  {t("settings.description.yourRoleDoesNotAllowChangingSecuritySettings")}
                </p>
              )}
            </div>
          </Section>
        )}

        {tab === "ai-search" && workspaceId && (
          <Section title={t("settings.label.aiSearch")}>
            <AiSearchSection wsId={workspaceId} />
          </Section>
        )}

        {tab === "roles" && (
          <Section title={t("settings.tooltip.rolesPermissions")}>
            <div className="rounded-xl border p-6 text-center" style={{ borderColor: "var(--color-border)" }}>
              <Users size={32} className="mx-auto mb-3 text-[var(--color-text-muted)]" />
              <h3 className="text-sm font-semibold">{t("settings.heading.manageRolesPermissions")}</h3>
              <p className="mt-1 text-sm text-[var(--color-text-secondary)]">
                {t("settings.description.createCustomRolesEditPermissionsAndManageAccessControls")}
              </p>
              <button
                onClick={() => window.open(webAppUrl("/settings"), "_blank")}
                className="mt-4 inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)]"
                style={{ background: "var(--color-primary)" }}
              >
                {t("common.action.openOnWeb")}
              </button>
            </div>
          </Section>
        )}

        {tab === "danger" && (
          <Section title={t("profile.heading.dangerZone")}>
            <DangerZone workspaceId={workspaceId ?? ""} workspaceName={workspace?.name ?? ""} />
          </Section>
        )}
      </div>
    </div>
  );
}

/**
 * Leave / delete workspace.
 *
 * Both used to be missing here: "Delete workspace" was a styled button with no
 * onClick at all (it looked live but did nothing when clicked), and there was no
 * way to leave a workspace from the desktop app. Both are irreversible, so both
 * confirm first - matching the web app's danger zone.
 */
/**
 * Leaving and deleting a workspace are both surfaced here, but neither is
 * performed here - each opens the web app instead.
 *
 * Deletion cannot work from the desktop app at all: the server now requires a
 * 6-digit code mailed to the owner plus the workspace name retyped, and that
 * ceremony lives in the web dialog. Leaving is technically a single POST, but
 * shipping one irreversible membership action in-app while its neighbour hands
 * off to the browser is the kind of inconsistency that gets clicked by
 * accident. Both hand off, and the panel says so plainly rather than letting
 * someone discover it from a failed request.
 */
/**
 * The escape hatches for "the app is stuck": a safe cache clear, and a full
 * local reset. Born from a real support case - a session revoked server-side
 * left sync erroring after re-login, and there was nothing in the app the
 * user could reach for. The reset is app-scoped (this device only): nothing
 * in the cloud is touched.
 */
function TroubleshootingSection() {
  const t = useT();
  const [confirmReset, setConfirmReset] = useState(false);
  const [busy, setBusy] = useState<"cache" | "reset" | null>(null);
  const resetDialog = useDialog(() => { if (busy !== "reset") setConfirmReset(false); });
  const queryClient = useQueryClient();

  const clearCache = async () => {
    setBusy("cache");
    try {
      try {
        await window.electronAPI.clearAppCache();
      } finally {
        // Kept songs were part of what main just deleted (even a clear that
        // failed part-way may have removed some): the player, the Keep switches
        // and the sidebar size must stop treating them as on this Mac.
        notifyKeptCleared();
      }
      // Renderer-side caches too: query results and decoded previews are the
      // caches the user can actually see going stale.
      queryClient.invalidateQueries();
      toast.success(t("settings.label.cacheCleared"));
    } catch (err) {
      toast.error(ipcErrorText(err instanceof Error ? err.message : undefined, t("settings.error.failedToClearCache")));
    } finally {
      setBusy(null);
    }
  };

  const factoryReset = async () => {
    setBusy("reset");
    try {
      // Quits and relaunches signed out; nothing to do afterwards - unless
      // the main process's own confirmation dialog was declined.
      const result = await window.electronAPI.factoryReset();
      if (result && result.canceled) {
        setBusy(null);
        setConfirmReset(false);
      }
    } catch (err) {
      setBusy(null);
      setConfirmReset(false);
      toast.error(ipcErrorText(err instanceof Error ? err.message : undefined, t("settings.error.resetFailed")));
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="mb-1 font-semibold">{t("common.heading.reportABug")}</h3>
          <p className="text-sm text-[var(--color-text-secondary)]">
            {t("settings.description.opensASupportTicketWithThisAppSVersion")}
          </p>
        </div>
        <button
          onClick={() => openReport()}
          className="inline-flex shrink-0 items-center gap-2 rounded-lg border px-4 py-2 text-sm font-medium"
          style={{ borderColor: "var(--color-border)" }}
        >
          <Bug size={14} /> {t("settings.action.reportABug")}
        </button>
      </div>

      <div className="border-t" style={{ borderColor: "var(--color-border)" }} />

      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="mb-1 font-semibold">{t("settings.heading.clearCache")}</h3>
          <p className="text-sm text-[var(--color-text-secondary)]">
            {t("settings.description.clearsDownloadedPreviewsAndCachedDataYourFilesSync")}
          </p>
        </div>
        <button
          onClick={clearCache}
          disabled={busy !== null}
          className="inline-flex shrink-0 items-center gap-2 rounded-lg border px-4 py-2 text-sm font-medium disabled:opacity-50"
          style={{ borderColor: "var(--color-border)" }}
        >
          <Eraser size={14} /> {busy === "cache" ? t("settings.action.clearing") : t("settings.action.clearCache")}
        </button>
      </div>

      <div className="border-t" style={{ borderColor: "var(--color-border)" }} />

      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="mb-1 font-semibold text-[var(--color-danger)]">{t("settings.heading.resetAppDataSentenceCase")}</h3>
          <p className="text-sm text-[var(--color-text-secondary)]">
            {t("settings.description.signsYouOutRemovesAllLocalAppDataIncluding")}
          </p>
        </div>
        <button
          onClick={() => setConfirmReset(true)}
          disabled={busy !== null}
          className="inline-flex shrink-0 items-center gap-2 rounded-lg border px-4 py-2 text-sm font-medium disabled:opacity-50"
          style={{ borderColor: "var(--color-danger)", color: "var(--color-danger)" }}
        >
          <RotateCcw size={14} /> {t("settings.action.resetAppData")}
        </button>
      </div>

      {confirmReset && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div
            {...resetDialog}
            role="alertdialog"
            className="w-full max-w-md rounded-xl border bg-[var(--color-bg)] p-6 shadow-xl outline-none"
            style={{ borderColor: "var(--color-border)" }}
          >
            <h3 className="mb-2 text-lg font-semibold">{t("settings.heading.resetAppDataQuestionSentenceCase")}</h3>
            <p className="mb-3 text-sm text-[var(--color-text-secondary)]">
              {t("settings.description.thisSignsYouOutAndRemovesEverythingTheApp")}
            </p>
            <ul className="mb-4 list-disc space-y-1 ps-5 text-sm text-[var(--color-text-secondary)]">
              <li>{t("settings.label.syncFolderSettingsAndSyncHistory")}</li>
              <li>{t("settings.label.cachedFilesPreviewsAndThumbnails")}</li>
              <li>{t("settings.label.yourSessionOnThisDevice")}</li>
            </ul>
            <p className="mb-5 text-sm text-[var(--color-text-secondary)]">
              {t("settings.description.filesOnYourComputerAndInTheCloudAre")}
            </p>
            <div className="flex justify-end gap-3">
              <button
                onClick={() => setConfirmReset(false)}
                disabled={busy === "reset"}
                className="rounded-lg border px-4 py-2 text-sm font-medium disabled:opacity-50"
                style={{ borderColor: "var(--color-border)" }}
              >
                {t("common.cancel")}
              </button>
              <button
                onClick={factoryReset}
                disabled={busy === "reset"}
                className="rounded-lg bg-[var(--color-danger)] px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
              >
                {busy === "reset" ? t("common.status.resetting") : t("settings.action.resetAndRestart")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function DangerZone({ workspaceId, workspaceName }: { workspaceId: string; workspaceName: string }) {
  const t = useT();
  const hasName = workspaceName ? "yes" : "no";
  const openInWeb = () => window.open(webAppUrl("/settings#section-danger"), "_blank");

  return (
    <div
      className="rounded-xl border-2 border-dashed p-6"
      style={{ borderColor: "var(--color-danger)" }}
    >
      <div
        className="mb-5 flex items-start gap-2.5 rounded-lg border px-3 py-2.5"
        style={{ borderColor: "var(--color-border)" }}
      >
        <Globe size={15} className="mt-0.5 shrink-0 text-[var(--color-text-secondary)]" />
        <p className="text-sm text-[var(--color-text-secondary)]">
          {t("settings.description.leavingAndDeletingAWorkspaceAreOnlyAvailableIn")}
        </p>
      </div>

      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="mb-1 font-semibold">{t("settings.heading.leaveWorkspace")}</h3>
          <p className="text-sm text-[var(--color-text-secondary)]">
            {t("settings.description.youWillLoseAccessToWorkspaceNameAndItsFiles", { hasName, workspaceName })}
          </p>
        </div>
        <button
          onClick={openInWeb}
          disabled={!workspaceId}
          className="inline-flex shrink-0 items-center gap-2 rounded-lg border px-4 py-2 text-sm font-medium disabled:opacity-50"
          style={{ borderColor: "var(--color-danger)", color: "var(--color-danger)" }}
        >
          <LogOut size={14} className="rtl:-scale-x-100" /> {t("settings.action.leaveOnWeb")}
        </button>
      </div>

      <div className="my-5 border-t" style={{ borderColor: "var(--color-border)" }} />

      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="mb-1 font-semibold text-[var(--color-danger)]">{t("settings.heading.deleteWorkspace")}</h3>
          <p className="text-sm text-[var(--color-text-secondary)]">
            {t("settings.error.permanentlyDeletesWorkspaceNameAndEveryFileInItThis", { hasName, workspaceName })}
          </p>
        </div>
        <button
          onClick={openInWeb}
          disabled={!workspaceId}
          className="inline-flex shrink-0 items-center gap-2 rounded-lg bg-[var(--color-danger)] px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
        >
          <Trash2 size={14} /> {t("settings.action.deleteOnWeb")}
        </button>
      </div>
    </div>
  );
}

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <h2 className="mb-4 text-lg font-semibold">{title}</h2>
      {children}
    </div>
  );
}

/** Hands on the text as typed: turned into a number here, an emptied field became a 0. */
function NumberInput({
  label,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (text: string) => void;
  placeholder?: string;
}) {
  const fid = useId();
  return (
    <div>
      <label htmlFor={`${fid}-input`} className="mb-1 block text-sm font-medium">{label}</label>
      <input
        id={`${fid}-input`}
        type="number"
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        min={1}
        className="w-full rounded-lg border px-3 py-2 text-sm outline-none focus:border-[var(--color-primary)]"
        style={{ borderColor: "var(--color-border)" }}
      />
    </div>
  );
}

export function Toggle({
  label,
  description,
  checked,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex items-start justify-between gap-4">
      <div>
        <p id={`${id}-label`} className="text-sm font-medium">{label}</p>
        <p id={`${id}-desc`} className="text-xs text-[var(--color-text-muted)]">{description}</p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-desc`}
        onClick={() => onChange(!checked)}
        className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${
          checked ? "bg-[var(--color-primary)]" : "bg-[var(--color-input-border)]"
        }`}
      >
        <div
          className={`absolute top-0.5 h-5 w-5 rounded-full bg-[var(--color-bg)] shadow transition-transform ${
            // rtl-ok: mirrored, the rtl: twin slides the knob the other way
            checked ? "translate-x-5 rtl:-translate-x-5" : "translate-x-0.5 rtl:-translate-x-0.5"
          }`}
        />
      </button>
    </div>
  );
}

function WorkspaceIconUpload({
  workspaceId,
  currentColor,
  currentInitials,
  hasImage,
}: {
  workspaceId: string;
  currentColor: string;
  currentInitials: string;
  hasImage: boolean;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [apiBase, setApiBase] = useState("");
  // Cache-buster for the icon URL, which is a fixed path. Shared with the
  // sidebar and the workspace switcher, so an upload repaints every
  // workspace badge, not just this preview.
  const imgKey = useWorkspaceIconVersion((s) => s.version);
  const bumpIcon = useWorkspaceIconVersion((s) => s.bump);

  useEffect(() => {
    window.electronAPI.getApiBase().then(setApiBase);
  }, []);

  const uploadMut = useMutation({
    networkMode: "always",
    mutationFn: (file: File) => {
      const fd = new FormData();
      fd.append("icon", file);
      return apiRequest(`/api/workspaces/${workspaceId}/icon`, { method: "POST", body: fd });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["settings"] });
      queryClient.invalidateQueries({ queryKey: ["workspaces"] });
      bumpIcon();
      toast.success(t("settings.label.workspaceIconUpdated"));
    },
    onError: (e) => toast.error(e instanceof ApiError ? autoDir(e.message) : t("settings.error.failedToUpload")),
  });

  const deleteMut = useMutation({
    networkMode: "always",
    mutationFn: () => api.delete(`/api/workspaces/${workspaceId}/icon`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["settings"] });
      queryClient.invalidateQueries({ queryKey: ["workspaces"] });
      bumpIcon();
      toast.success(t("settings.label.iconRemoved"));
    },
    onError: (e) => toast.error(t("common.error.deleteFailed"), { description: autoDir(errorReason(e)) }),
  });

  return (
    <div>
      <label className="mb-2 block text-sm font-medium">{t("settings.label.workspaceIcon")}</label>
      <div className="flex items-center gap-4">
        <div className="group relative">
          {hasImage && apiBase ? (
            <img
              key={imgKey}
              src={workspaceIconUrl(apiBase, workspaceId, imgKey)}
              alt={t("settings.label.workspaceIcon")}
              className="h-16 w-16 rounded-xl object-cover"
            />
          ) : (
            <div
              className="flex h-16 w-16 items-center justify-center rounded-xl text-lg font-bold text-white"
              style={{ background: currentColor }}
            >
              {currentInitials}
            </div>
          )}
          <button
            onClick={() => fileRef.current?.click()}
            aria-label={hasImage ? t("settings.action.changePhoto") : t("settings.action.uploadPhoto")}
            className="absolute inset-0 flex items-center justify-center rounded-xl bg-black/40 text-white opacity-0 transition-opacity group-hover:opacity-100"
          >
            <Pencil size={16} />
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) uploadMut.mutate(file);
              e.target.value = "";
            }}
          />
        </div>
        <div>
          <button
            onClick={() => fileRef.current?.click()}
            className="flex items-center gap-1.5 text-xs font-medium text-[var(--color-primary-text)] hover:underline"
          >
            <ImagePlus size={12} />
            {hasImage ? t("settings.action.changePhoto") : t("settings.action.uploadPhoto")}
          </button>
          {hasImage && (
            <button
              onClick={() => deleteMut.mutate()}
              disabled={deleteMut.isPending}
              className="mt-1 flex items-center gap-1.5 text-xs text-[var(--color-danger)] hover:underline"
            >
              <Trash2 size={12} />
              {t("settings.action.removePhoto")}
            </button>
          )}
          <p className="mt-1 text-xs text-[var(--color-text-muted)]">
            {t("common.label.pngJPEGWebPOrGIFMax2MB")}
          </p>
        </div>
      </div>
    </div>
  );
}
