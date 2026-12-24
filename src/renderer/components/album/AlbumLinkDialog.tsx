// Share this album by link: the album's links as cards (copy, QR code, the
// link's settings, Revoke behind "Are you sure?") and the form that makes a
// new one. Ported in spirit from apps/web/src/components/album/links/
// album-link-dialog.tsx. The page shows this only to an owner or editor with
// create_share_links while album links are on; what each card offers (copy
// and QR, settings, Revoke) comes only from the link's server `can` block.
//
// Remove photo metadata starts ticked, and Show places stays off and disabled
// while it is: the server refuses places beside stripped metadata, and the
// form never asks for that.
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import QRCode from "qrcode";
import { Copy, Link2, Loader2, Lock, QrCode, Settings2, Shield } from "lucide-react";
import { toast } from "sonner";
import { LIMITS } from "@dosya-dev/shared";
import { Modal } from "@/components/files/Modal";
import { FREE_MAX_EXPIRY_DAYS } from "@/components/files/ShareModal";
import { api } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { linkErrorText, type AlbumLink, type AlbumLinkOptions } from "@/lib/album-api";
import { useAlbumLinks, useCreateAlbumLink, useRevokeAlbumLink, useUpdateAlbumLink } from "@/lib/use-album-links";
import { ErrorState } from "@/components/ErrorState";
import { useT } from "@/lib/i18n";
import { useWorkspace } from "@/lib/workspace-context";
import { formatDate } from "@/lib/format";
import { BTN_DANGER, BTN_OUTLINE, BTN_PRIMARY } from "./buttons";

type View = { kind: "list" } | { kind: "create" } | { kind: "edit"; link: AlbumLink };

const INPUT = "h-8 w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] px-2.5 text-sm outline-none focus:border-[var(--color-primary)] aria-invalid:border-[var(--color-danger)] disabled:opacity-50";
const LABEL = "flex flex-col gap-1 text-xs font-medium text-[var(--color-text-secondary)]";

export function AlbumLinkDialog({ albumId, onClose }: { albumId: string; onClose: () => void }) {
  const t = useT();
  const links = useAlbumLinks(albumId, true);
  const open = (links.data ?? []).filter((l) => !l.revoked);
  const [view, setView] = useState<View>({ kind: "list" });
  const [revoking, setRevoking] = useState<AlbumLink | null>(null);
  const create = useCreateAlbumLink(albumId);
  const update = useUpdateAlbumLink(albumId);
  const revoke = useRevokeAlbumLink(albumId);
  const [error, setError] = useState<string | null>(null);

  const fail = (err: unknown) => setError(linkErrorText(t, err));
  // The links could not be read: that is not "no links" (a form here would make a second one).
  const listFailed = links.isError && !links.data;
  // No link yet: the form is the dialog.
  const showForm = view.kind !== "list" || (links.isSuccess && open.length === 0);
  const busy = create.isPending || update.isPending;

  const onSubmit = (opts: AlbumLinkOptions) => {
    setError(null);
    if (view.kind === "edit") {
      if (Object.keys(opts).length === 0) { setView({ kind: "list" }); return; }
      update.mutate({ linkId: view.link.id, patch: opts }, { onSuccess: () => setView({ kind: "list" }), onError: fail });
    } else {
      create.mutate(opts, { onSuccess: () => setView({ kind: "list" }), onError: fail });
    }
  };

  return (
    <>
      <Modal onClose={() => { if (!busy) onClose(); }} maxWidth={520} labelledBy="album-link-title">
        <div data-album-link-dialog className="flex max-h-[80vh] flex-col gap-4 overflow-y-auto">
          <h2 id="album-link-title" className="m-0 text-lg font-semibold">{t("album.links.title")}</h2>

          {links.isLoading && <Loader2 size={18} className="mx-auto animate-spin text-[var(--color-text-muted)]" aria-label={t("common.status.loading")} />}

          {listFailed && !showForm ? (
            <>
              <ErrorState compact testId="album-links-error" icon={Link2} cards="rows" title={t("album.error.weCouldNotLoadThisAlbumsLinks")} error={links.error} onRetry={() => { void links.refetch(); }} retrying={links.isFetching} />
              <div className="flex justify-end">
                <button type="button" onClick={onClose} className={BTN_OUTLINE}>{t("common.close")}</button>
              </div>
            </>
          ) : showForm ? (
            <LinkOptionsForm
              key={view.kind === "edit" ? view.link.id : "new"}
              link={view.kind === "edit" ? view.link : null}
              busy={busy}
              error={error}
              onCancel={open.length > 0 ? () => { setError(null); setView({ kind: "list" }); } : onClose}
              onSubmit={onSubmit}
            />
          ) : links.isSuccess && (
            <>
              <ul className="m-0 flex list-none flex-col gap-3 p-0">
                {open.map((l) => (
                  <LinkCard key={l.id} link={l} onEdit={() => { setError(null); setView({ kind: "edit", link: l }); }} onRevoke={() => setRevoking(l)} />
                ))}
              </ul>
              {error && <p role="alert" className="m-0 text-sm text-[var(--color-danger)]">{error}</p>}
              <div className="flex justify-between gap-2">
                <button type="button" data-action="new-link" onClick={() => { setError(null); setView({ kind: "create" }); }} className={BTN_OUTLINE}>
                  <Link2 size={14} aria-hidden="true" />{t("album.links.create")}
                </button>
                <button type="button" onClick={onClose} className={BTN_OUTLINE}>{t("common.close")}</button>
              </div>
            </>
          )}
        </div>
      </Modal>

      {revoking && (
        <Modal onClose={() => { if (!revoke.isPending) setRevoking(null); }} role="alertdialog" labelledBy="album-link-revoke-title" describedBy="album-link-revoke-description">
          <div data-revoke-confirm className="flex flex-col gap-4">
            <h2 id="album-link-revoke-title" className="m-0 text-lg font-semibold">{t("common.heading.areYouSure")}</h2>
            <p id="album-link-revoke-description" className="m-0 text-sm text-[var(--color-text-secondary)]">{t("album.links.revokeConfirm")}</p>
            <div className="flex justify-end gap-2">
              <button type="button" data-autofocus onClick={() => setRevoking(null)} disabled={revoke.isPending} className={BTN_OUTLINE}>{t("common.cancel")}</button>
              <button
                type="button"
                data-action="confirm-revoke"
                disabled={revoke.isPending}
                onClick={() => revoke.mutate(revoking.id, { onSuccess: () => setRevoking(null), onError: (e) => { setRevoking(null); fail(e); } })}
                className={BTN_DANGER}
              >
                {revoke.isPending && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
                {t("album.links.revoke")}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}

function LinkCard({ link, onEdit, onRevoke }: { link: AlbumLink; onEdit: () => void; onRevoke: () => void }) {
  const t = useT();
  const [qr, setQr] = useState(false);
  const copy = () => {
    if (!link.url) return;
    navigator.clipboard.writeText(link.url).then(() => toast.success(t("album.links.copied"))).catch(() => toast.error(t("album.links.error")));
  };
  return (
    <li data-link-card={link.id} className="flex flex-col gap-2.5 rounded-xl border border-[var(--color-border)] p-3.5">
      <div className="flex min-w-0 items-center gap-2">
        {link.title && <span className="min-w-0 truncate text-sm font-semibold" dir="auto">{link.title}</span>}
        {/* The mark the Shared links page puts on such a link. */}
        {link.password_protected && <Shield role="img" size={12} aria-label={t("album.links.password")} className="shrink-0 text-[var(--color-text-muted)]" />}
        {link.live && (
          <span data-link-live className="shrink-0 rounded-full bg-[var(--color-primary)]/10 px-2 py-0.5 text-[11px] font-semibold text-[var(--color-primary)]">{t("album.links.live")}</span>
        )}
        <span className="ms-auto shrink-0 text-xs text-[var(--color-text-muted)] tabular-nums">
          {t("album.links.counts", { views: link.counts.views, comments: link.counts.comments, hearts: link.counts.hearts })}
        </span>
      </div>
      {/* The real end. It can be sooner than what was picked: the workspace and the plan have limits of their own. */}
      <p data-link-end className="m-0 text-xs text-[var(--color-text-muted)]">
        {t("album.links.expires")}{" "}
        <span className="text-[var(--color-text)]">{link.expires_at === null ? t("common.label.never") : formatDate(link.expires_at)}</span>
      </p>
      {link.can.see_token && link.url && (
        <input
          readOnly
          value={link.url}
          dir="ltr"
          aria-label={t("album.links.copy")}
          onFocus={(e) => e.currentTarget.select()}
          className="h-8 w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2.5 font-mono text-xs outline-none"
        />
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        {link.can.see_token && link.url && (
          <>
            <button type="button" data-action="copy-link" onClick={copy} className={BTN_PRIMARY}>
              <Copy size={14} aria-hidden="true" />{t("album.links.copy")}
            </button>
            <button type="button" data-action="qr" aria-expanded={qr} onClick={() => setQr((v) => !v)} className={BTN_OUTLINE}>
              <QrCode size={14} aria-hidden="true" />{t("album.links.qr")}
            </button>
          </>
        )}
        {link.can.edit && (
          <button type="button" data-action="edit-link" onClick={onEdit} className={BTN_OUTLINE}>
            <Settings2 size={14} aria-hidden="true" />{t("common.label.settings")}
          </button>
        )}
        {link.can.revoke && (
          <button type="button" data-action="revoke-link" onClick={onRevoke} className={`${BTN_OUTLINE} ms-auto text-[var(--color-danger)]`}>
            {t("album.links.revoke")}
          </button>
        )}
      </div>
      {qr && link.can.see_token && link.url && <LinkQr url={link.url} />}
    </li>
  );
}

/** The link as a QR code, drawn on this device (dark on white, so phones read it in dark mode too). */
function LinkQr({ url }: { url: string }) {
  const t = useT();
  const [svg, setSvg] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    QRCode.toString(url, { type: "svg", margin: 2, errorCorrectionLevel: "M", color: { dark: "#181818", light: "#ffffff" } })
      .then((s) => { if (alive) setSvg(s); })
      .catch(() => { if (alive) setSvg(null); });
    return () => { alive = false; };
  }, [url]);
  return (
    <div data-link-qr className="size-[180px] self-center rounded-xl border border-[var(--color-border)] bg-white p-2">
      {svg && <img alt={t("album.links.qr")} className="size-full" src={`data:image/svg+xml;utf8,${encodeURIComponent(svg)}`} />}
    </div>
  );
}

// ── The options form ─────────────────────────────────────────────────────

const pad2 = (n: number) => String(n).padStart(2, "0");
const dayOf = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
/**
 * A picked day expires at its last second, local time. The field also takes a
 * year of five digits: it is read as one, so that the server refuses it. Null
 * would make a link that never ends.
 */
function dayToUnix(day: string): number | null {
  const m = /^(\d{4,})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return null;
  return Math.floor(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59).getTime() / 1000);
}
const unixToDay = (s: number | null) => (s ? dayOf(new Date(s * 1000)) : "");
/** The local day `n` days from today. */
const dayIn = (n: number) => { const d = new Date(); return dayOf(new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)); };

/** The last day a link may be given. It ends with that day, so this is one before the server's limit. */
const LAST_DAY = LIMITS.SHARE_MAX_EXPIRY_DAYS - 1;

/** The workspace's rules for the life of a link, in days; null where it has none. */
interface ExpiryRules { defaultDays: number | null; maxDays: number | null }

/**
 * The day a new link starts on, which is what the server will give it: the
 * shortest of the workspace's default, its longest expiry and the 7 days of the
 * Free plan, or empty (never) without any of them. Empty as well while the
 * rules are not known, and then the request names no end.
 */
function startDay(rules: ExpiryRules | undefined, isFree: boolean): string {
  if (!rules) return "";
  const limits = [rules.defaultDays, rules.maxDays, isFree ? FREE_MAX_EXPIRY_DAYS : null].filter((days): days is number => !!days);
  return limits.length === 0 ? "" : dayIn(Math.min(...limits, LAST_DAY));
}

/** The workspace's rules, undefined while they are not known. */
function useExpiryRules(wanted: boolean): ExpiryRules | undefined {
  const ws = useWorkspace().active?.id ?? "";
  const [rules, setRules] = useState<ExpiryRules>();
  useEffect(() => {
    if (!wanted || !ws) return;
    let alive = true;
    setRules(undefined);
    api
      .get<{ ok: boolean; settings: { default_share_expiry_days?: number | null; share_max_expiry_days?: number | null } | null }>(`/api/workspaces/${ws}/settings`)
      .then((r) => {
        if (alive) setRules({ defaultDays: r.settings?.default_share_expiry_days ?? null, maxDays: r.settings?.share_max_expiry_days ?? null });
      })
      .catch(() => { /* Stays unknown: the request then names no end, and the server applies the default. */ });
    return () => { alive = false; };
  }, [wanted, ws]);
  return rules;
}

interface FormState {
  viewOnly: boolean; password: string; maxDownloads: string; strip: boolean; places: boolean;
  comments: boolean; hearts: boolean; notify: boolean; title: string; message: string;
  /** The day in the field, "" for never. Null on a new link until a day is picked or taken out. */
  expires: string | null;
  /** Editing a protected link: take its password off (PATCH password: null). */
  removePassword: boolean;
}

function initialState(link: AlbumLink | null): FormState {
  return {
    viewOnly: link?.lock_mode === "view_only",
    password: "",
    expires: link ? unixToDay(link.expires_at) : null,
    maxDownloads: link?.max_downloads ? String(link.max_downloads) : "",
    strip: link ? link.strip_metadata : true,
    places: link ? link.show_places : false,
    comments: link ? link.comments_on : true,
    hearts: link ? link.reactions_on : true,
    notify: link ? link.notify_owner : true,
    title: link?.title ?? "",
    message: link?.message ?? "",
    removePassword: false,
  };
}

/** The limit in the field: null when it is empty (no limit), NaN when it is not a whole number of at least 1. */
function capOf(raw: string): number | null {
  if (!raw.trim()) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : NaN;
}

/** The whole body for a new link; for an existing one, only what changed. */
function toOptions(s: FormState, link: AlbumLink | null): AlbumLinkOptions {
  const cap = capOf(s.maxDownloads);
  const all: Required<Omit<AlbumLinkOptions, "password">> = {
    lock_mode: s.viewOnly ? "view_only" : "none",
    expires_at: s.expires ? dayToUnix(s.expires) : null,
    // View only switches the field off with whatever is typed in it, also what
    // the form would refuse: then the link keeps the limit it has.
    max_downloads: s.viewOnly ? link?.max_downloads ?? null : cap,
    strip_metadata: s.strip,
    show_places: s.strip ? false : s.places,
    comments_on: s.comments,
    reactions_on: s.hearts,
    notify_owner: s.notify,
    title: s.title.trim() || null,
    message: s.message.trim() || null,
  };
  const pw = s.password.trim();
  if (!link) {
    const out: AlbumLinkOptions = {
      lock_mode: all.lock_mode, strip_metadata: all.strip_metadata, show_places: all.show_places,
      comments_on: all.comments_on, reactions_on: all.reactions_on, notify_owner: all.notify_owner,
    };
    if (pw) out.password = pw;
    // Null has to be sent: a request without an expiry gets the workspace's default.
    if (s.expires !== null) out.expires_at = all.expires_at;
    if (all.max_downloads !== null) out.max_downloads = all.max_downloads;
    if (all.title !== null) out.title = all.title;
    if (all.message !== null) out.message = all.message;
    return out;
  }
  const before: typeof all = {
    lock_mode: link.lock_mode, expires_at: link.expires_at, max_downloads: link.max_downloads, strip_metadata: link.strip_metadata,
    show_places: link.show_places, comments_on: link.comments_on, reactions_on: link.reactions_on, notify_owner: link.notify_owner,
    title: link.title, message: link.message,
  };
  const out: AlbumLinkOptions = {};
  for (const k of Object.keys(all) as Array<keyof typeof all>) {
    // An untouched expiry day keeps the link's exact second.
    if (k === "expires_at" && s.expires === unixToDay(link.expires_at)) continue;
    if (all[k] !== before[k]) (out as Record<string, unknown>)[k] = all[k];
  }
  if (pw) out.password = pw;
  else if (s.removePassword && link.password_protected) out.password = null;
  return out;
}

function LinkOptionsForm({ link, busy, error, onCancel, onSubmit }: {
  link: AlbumLink | null;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onSubmit: (opts: AlbumLinkOptions) => void;
}) {
  const t = useT();
  const fid = useId();
  const [s, setS] = useState<FormState>(() => initialState(link));
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setS((prev) => ({ ...prev, [k]: v }));
  const today = dayOf(new Date());
  const user = useAuth().user as { id?: string; plan?: { id?: string } | null } | null;
  const isFree = user?.plan?.id === "free";
  // The server goes by the plan of whoever made the link, so ours says nothing about somebody else's.
  const capped = isFree && (!link || link.created_by === user?.id);
  const limit = dayIn(capped ? FREE_MAX_EXPIRY_DAYS : LAST_DAY);
  // A link that ends later keeps its day: that is no reason to refuse a change of something else.
  const ownEnd = link?.expires_at ?? 0;
  const lastDay = ownEnd > (dayToUnix(limit) ?? 0) ? unixToDay(ownEnd) : limit;
  const rules = useExpiryRules(!link);
  // Worked out while rendering, so rules that arrive late never change a choice.
  const expires = s.expires ?? startDay(rules, isFree);
  // Only spaces were typed as the password; goes away when the field changes.
  const [passwordRefused, setPasswordRefused] = useState(false);
  const passwordRef = useRef<HTMLInputElement>(null);

  const submit = () => {
    // Someone who typed spaces believes they set a password. Left out of the
    // request it would make a link anyone can open. A link that has a password
    // keeps it while the field is blank.
    const blank = s.password !== "" && !s.password.trim() && !link?.password_protected;
    setPasswordRefused(blank);
    if (blank) passwordRef.current?.focus();
    // An untouched start day counts only once the rules are known.
    else onSubmit(toOptions(rules === undefined ? s : { ...s, expires }, link));
  };

  return (
    <form
      data-link-form={link ? "edit" : "create"}
      className="flex flex-col gap-3.5"
      onSubmit={(e) => { e.preventDefault(); submit(); }}
    >
      <fieldset className="m-0 flex gap-4 border-0 p-0 text-sm">
        <label className="flex items-center gap-2">
          <input type="radio" name={`${fid}-access`} data-access="downloads" checked={!s.viewOnly} onChange={() => set("viewOnly", false)} className="accent-[var(--color-primary)]" />
          {t("album.links.downloads")}
        </label>
        <label className="flex items-center gap-2">
          <input type="radio" name={`${fid}-access`} data-access="view-only" checked={s.viewOnly} onChange={() => set("viewOnly", true)} className="accent-[var(--color-primary)]" />
          {t("album.links.viewOnly")}
        </label>
      </fieldset>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="flex flex-col gap-1">
          <label className={LABEL}>
            {t("album.links.password")}
            <input
              ref={passwordRef}
              type="password"
              data-field="password"
              autoComplete="new-password"
              value={s.password}
              placeholder={link?.password_protected && !s.removePassword ? "••••••" : ""}
              disabled={s.removePassword}
              aria-invalid={passwordRefused || undefined}
              aria-describedby={passwordRefused ? `${fid}-password-error` : undefined}
              onChange={(e) => { set("password", e.target.value); setPasswordRefused(false); }}
              className={INPUT}
            />
            {link?.password_protected && (
              <span className="flex items-center gap-1.5 font-normal">
                <input
                  type="checkbox"
                  data-field="remove-password"
                  checked={s.removePassword}
                  onChange={(e) => setS((prev) => ({ ...prev, removePassword: e.target.checked, password: e.target.checked ? "" : prev.password }))}
                  className="accent-[var(--color-primary)]"
                />
                {t("album.links.removePassword")}
              </span>
            )}
          </label>
          {passwordRefused && (
            <p id={`${fid}-password-error`} role="alert" className="m-0 text-xs text-[var(--color-danger)]">
              {t("common.error.passwordMustBeAtLeastMinCharacters", { min: String(LIMITS.SHARE_PASSWORD_MIN) })}
            </p>
          )}
        </div>
        <div className="flex flex-col gap-1">
          <label className={LABEL}>
            {t("album.links.expires")}
            <input
              type="date"
              data-field="expires"
              min={today}
              max={lastDay}
              value={expires}
              aria-describedby={capped ? `${fid}-expires-hint` : undefined}
              onChange={(e) => set("expires", e.target.value)}
              className={INPUT}
            />
          </label>
          {capped && (
            <p id={`${fid}-expires-hint`} className="m-0 flex items-start gap-1 text-[11px] text-[var(--color-text-muted)]">
              <Lock size={12} aria-hidden="true" className="mt-0.5 shrink-0" />
              {t("sharing.label.freePlanLinksLastUpTo7Days")}
            </p>
          )}
        </div>
        <label className={LABEL}>
          {t("album.links.maxDownloads")}
          <input
            type="number"
            data-field="max-downloads"
            min={1}
            inputMode="numeric"
            value={s.maxDownloads}
            disabled={s.viewOnly}
            onChange={(e) => set("maxDownloads", e.target.value)}
            className={INPUT}
          />
        </label>
      </div>

      <div className="flex flex-col gap-2.5">
        <Check
          field="strip"
          checked={s.strip}
          onChange={(v) => setS((prev) => ({ ...prev, strip: v, places: v ? false : prev.places }))}
          label={t("album.links.stripMetadata")}
          hint={t("album.links.stripHint")}
        />
        <Check
          field="places"
          checked={!s.strip && s.places}
          disabled={s.strip}
          onChange={(v) => set("places", v)}
          label={t("album.links.showPlaces")}
          hint={s.strip ? t("album.links.showPlacesHint") : undefined}
        />
        <Check field="comments" checked={s.comments} onChange={(v) => set("comments", v)} label={t("album.links.comments")} />
        <Check field="hearts" checked={s.hearts} onChange={(v) => set("hearts", v)} label={t("album.links.hearts")} />
        <Check field="notify" checked={s.notify} onChange={(v) => set("notify", v)} label={t("album.links.notifyMe")} />
      </div>

      <label className={LABEL}>
        {t("album.links.linkTitle")}
        <input type="text" data-field="title" dir="auto" value={s.title} maxLength={120} onChange={(e) => set("title", e.target.value)} className={INPUT} />
      </label>
      <label className={LABEL}>
        {t("album.links.message")}
        <textarea
          data-field="message"
          dir="auto"
          rows={3}
          value={s.message}
          maxLength={1000}
          onChange={(e) => set("message", e.target.value)}
          className="w-full resize-y rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] px-2.5 py-1.5 text-sm outline-none focus:border-[var(--color-primary)]"
        />
      </label>

      {error && <p role="alert" data-link-error className="m-0 text-sm text-[var(--color-danger)]">{error}</p>}

      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} disabled={busy} className={BTN_OUTLINE}>{t("common.cancel")}</button>
        <button type="submit" data-action="submit-link" disabled={busy} className={BTN_PRIMARY}>
          {busy && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
          {link ? t("common.save") : t("album.links.create")}
        </button>
      </div>
    </form>
  );
}

function Check({ field, checked, disabled, onChange, label, hint }: {
  field: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (v: boolean) => void;
  label: string;
  hint?: ReactNode;
}) {
  const hintId = useId();
  return (
    <div className="flex flex-col gap-0.5">
      <label className={`flex items-center gap-2.5 text-sm ${disabled ? "opacity-60" : ""}`}>
        <input
          type="checkbox"
          data-field={field}
          checked={checked}
          disabled={disabled}
          aria-describedby={hint ? hintId : undefined}
          onChange={(e) => onChange(e.target.checked)}
          className="size-4 accent-[var(--color-primary)]"
        />
        {label}
      </label>
      {hint && <p id={hintId} className="m-0 ps-[26px] text-xs text-[var(--color-text-muted)]">{hint}</p>}
    </div>
  );
}
