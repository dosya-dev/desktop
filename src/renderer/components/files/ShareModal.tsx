// Ported from apps/web/src/components/share-modal.tsx - keep in sync with the web copy.
import { useState, useRef, useCallback, useEffect, useId } from "react";
import { Mail, Link2, X, Loader2, Copy, ChevronDown, Files, Folder, Lock, Check } from "lucide-react";
import { toast } from "sonner";
import { api, ApiError } from "@/lib/api-client";
import { Modal } from "@/components/files/Modal";
import {
  LIMITS, buildShareEmailBody, buildShareLinkBody, shareEndpoint,
  validateEmail, validateSharePassword, validateShareExpiryAt, validateShareBundle,
} from "@dosya-dev/shared";
import { canMailTo, splitEmails, splitPasted, type SplitEmails } from "@/lib/share-recipients";
import { useDir, useT } from "@/lib/i18n";
import type { MessageKey } from "../../../i18n/keys";
import type { T } from "../../../i18n/translator";
import { autoDir, useAutoDir } from "@/lib/bidi-ui";
import { useAuth } from "@/lib/auth-context";
import { useDistribution } from "@/lib/use-distribution";
import { showsBillingTab } from "@/lib/store-surfaces";
import { webAppUrl } from "@/lib/web-app-url";

/**
 * What is being shared. A share link is one file, one bundle of files, or one
 * folder - the API has no shape for "this folder plus these files", which is
 * why the caller must resolve the selection into exactly one of these before
 * opening the modal.
 */
export type ShareTarget =
  | { kind: "file"; fileIds: [string] }
  | { kind: "bundle"; fileIds: string[] }
  | { kind: "folder"; folderId: string };

interface ShareModalProps {
  open: boolean;
  target: ShareTarget | null;
  /** Display name: the file name, "N files", or the folder name. */
  name: string;
  /**
   * The workspace the target lives in. When given, the window opens on that
   * workspace's default_share_expiry_days (GET /api/workspaces/:id/settings),
   * as the web dialog does. Optional so a caller without one keeps the
   * 7-day fallback.
   */
  workspaceId?: string | null;
  onClose: () => void;
}

type Tab = "email" | "link";

/** What can be refused before anything is sent, by the id its field has here. */
type Field = "recipients" | "expiry" | "password";

/** The share page heading's ceiling, mirrored from the API (share_title_too_long). */
const SHARE_TITLE_MAX = 120;

const EXPIRY_OPTIONS: { value: string; label: MessageKey }[] = [
  { value: "0", label: "common.label.never" },
  { value: "1", label: "sharing.label.oneDay" },
  { value: "7", label: "sharing.label.sevenDays" },
  { value: "30", label: "sharing.label.thirtyDays" },
  { value: "90", label: "sharing.label.ninetyDays" },
];

/**
 * The API clamps a Free creator's links to 7 days (create.ts
 * FREE_SHARE_LINK_MAX_EXPIRY_DAYS) without refusing, so a longer pick used to
 * come back as 7 days with nothing said. The picker locks those options instead.
 */
export const FREE_MAX_EXPIRY_DAYS = 7;

/** True when `value` (an EXPIRY_OPTIONS value, in days; "0" is Never) outlives the Free cap. */
export function isExpiryLockedOnFree(value: string): boolean {
  const days = Number(value);
  return days <= 0 || days > FREE_MAX_EXPIRY_DAYS;
}

/** The fallback when the workspace sets no default, and the Free cap's preset. */
const FALLBACK_EXPIRY_DAYS = 7;

/**
 * The picker's opening value for a workspace default of `days`
 * (default_share_expiry_days; null / 0 = none). A default that matches a
 * preset selects it; one between presets takes the longest preset that does
 * not outlast it (this picker has no custom date); none falls back to 7 days.
 * A Free user is capped at 7 so the window never opens on a locked option.
 * Mirrors the web dialog's initialExpiryFor.
 */
export function initialExpiryDays(days: number | null | undefined, isFree: boolean): string {
  let d = days != null && Number.isFinite(days) && days > 0 ? days : FALLBACK_EXPIRY_DAYS;
  if (isFree && d > FREE_MAX_EXPIRY_DAYS) d = FREE_MAX_EXPIRY_DAYS;
  const presets = EXPIRY_OPTIONS.map((o) => Number(o.value)).filter((v) => v > 0);
  const fit = presets.filter((v) => v <= d).pop();
  return String(fit ?? presets[0]);
}

/**
 * The expiry dropdown. A native <select> cannot put an icon in an option, and
 * a Free user's locked rows carry a lock at their inline end, so this is a
 * small listbox with LanguageMenu's look and dismissal (outside click,
 * Escape). Locked rows stay listed - seeing what a plan would allow is the
 * point - but are aria-disabled and skipped by the arrow keys.
 */
function ExpiryPicker({ id, value, onChange, isLocked, lockedHint, labelledBy, describedBy }: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  isLocked: (value: string) => boolean;
  lockedHint: string;
  labelledBy: string;
  describedBy?: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const current = EXPIRY_OPTIONS.find((o) => o.value === value) ?? EXPIRY_OPTIONS[0];

  const close = (refocus = true) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  };

  // Outside click, matching LanguageMenu. Registered only while open.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  // Open on the current choice, with focus on the list so the keys reach it.
  useEffect(() => {
    if (!open) return;
    setActive(Math.max(0, EXPIRY_OPTIONS.findIndex((o) => o.value === value)));
    listRef.current?.focus();
  }, [open, value]);

  const pick = (v: string) => {
    if (isLocked(v)) return;
    onChange(v);
    close();
  };

  /** The next pickable row from `from` in `step` direction, or `from` when there is none. */
  const nextEnabled = (from: number, step: 1 | -1) => {
    for (let i = from + step; i >= 0 && i < EXPIRY_OPTIONS.length; i += step) {
      if (!isLocked(EXPIRY_OPTIONS[i].value)) return i;
    }
    return from;
  };

  const onListKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setActive((i) => nextEnabled(i, 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((i) => nextEnabled(i, -1)); }
    else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(EXPIRY_OPTIONS[active].value); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === "Tab") close(false);
  };

  const onTriggerKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); setOpen(true); }
  };

  return (
    <div ref={wrapRef} className="relative">
      <button
        ref={triggerRef}
        id={id}
        type="button"
        onClick={() => setOpen((v) => !v)}
        onKeyDown={onTriggerKey}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-labelledby={`${labelledBy} share-expiry-value`}
        aria-describedby={describedBy}
        data-testid="share-expiry-trigger"
        className="flex h-9 w-full items-center gap-2 rounded-lg border bg-[var(--color-bg)] px-2.5 text-start text-xs outline-none focus:border-[var(--color-primary)]"
        style={{ borderColor: "var(--color-border)" }}
      >
        <span id="share-expiry-value" className="min-w-0 truncate">{t(current.label)}</span>
        <ChevronDown size={14} className={`ms-auto shrink-0 text-[var(--color-text-secondary)] transition-transform ${open ? "rotate-180" : ""}`} />
      </button>

      {open && (
        <div
          ref={listRef}
          role="listbox"
          tabIndex={-1}
          aria-labelledby={labelledBy}
          aria-activedescendant={`share-expiry-opt-${EXPIRY_OPTIONS[active].value}`}
          onKeyDown={onListKey}
          className="anim-pop-in absolute inset-x-0 top-full z-50 mt-1 rounded-lg border bg-[var(--color-bg)] p-1 shadow-lg outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-primary)]"
          style={{ borderColor: "var(--color-border)", transformOrigin: "top center" }}
        >
          {EXPIRY_OPTIONS.map((opt, i) => {
            const locked = isLocked(opt.value);
            const selected = opt.value === value;
            return (
              // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/interactive-supports-focus -- listbox option driven by aria-activedescendant; focus and keys stay on the combobox
              <div
                key={opt.value}
                id={`share-expiry-opt-${opt.value}`}
                role="option"
                aria-selected={selected}
                aria-disabled={locked || undefined}
                title={locked ? lockedHint : undefined}
                onMouseEnter={() => { if (!locked) setActive(i); }}
                onClick={() => pick(opt.value)}
                className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-xs transition-colors ${
                  locked
                    ? "cursor-not-allowed text-[var(--color-text-muted)] opacity-60"
                    : `cursor-pointer ${i === active ? "bg-[var(--color-bg-tertiary)]" : ""}`
                } ${selected ? "font-medium" : ""}`}
              >
                <span className="min-w-0 truncate">{t(opt.label)}</span>
                {selected && <Check size={14} className="ms-auto shrink-0 text-[var(--color-primary-text)]" />}
                {locked && <Lock size={12} aria-label={lockedHint} className="ms-auto shrink-0" data-testid="expiry-lock" />}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/*
 * The shared share rules' verdicts in the chosen language. Each asks the
 * shared validator first and returns null when it accepts; the refusing
 * branch is found from the validator's documented conditions, never by
 * reading its English sentence. The desktop modal passes no lock or
 * workspace context, so the password rule can only refuse on length.
 */
function bundleError(t: T, count: number): string | null {
  if (validateShareBundle(count) === null) return null;
  return count === 0
    ? t("sharing.error.selectAtLeastOneFile")
    : t("sharing.error.maximumMaxFilesFilesPerShareLink", { maxFiles: String(LIMITS.SHARE_MAX_BUNDLE_FILES) });
}

function passwordError(t: T, pw: string): string | null {
  const refused = validateSharePassword(pw);
  if (refused === null) return null;
  return pw.length > 0 && pw.length < LIMITS.SHARE_PASSWORD_MIN
    ? t("common.error.passwordMustBeAtLeastMinCharacters", { min: String(LIMITS.SHARE_PASSWORD_MIN) })
    : refused;
}

function expiryError(t: T, expiresAt: number | null, nowSeconds: number): string | null {
  if (validateShareExpiryAt(expiresAt, nowSeconds) === null || expiresAt === null) return null;
  if (!Number.isFinite(expiresAt)) return t("sharing.error.invalidExpiry");
  if (expiresAt <= nowSeconds) return t("sharing.error.expiryMustBeInTheFuture");
  return t("sharing.error.expiryCannotBeMoreThanMaxDaysDaysFromNow", { maxDays: String(LIMITS.SHARE_MAX_EXPIRY_DAYS) });
}

export function ShareModal({ open, target, name, workspaceId, onClose }: ShareModalProps) {
  const fid = useId();
  const ownDir = useAutoDir();
  const t = useT();
  const dir = useDir();
  const isFolder = target?.kind === "folder";
  const isBundle = target?.kind === "bundle";
  // The effective (lapse-aware) plan from /api/me, the same answer the API's
  // isUserEffectivelyFree gives. The shared User type does not declare it, so
  // it is read loosely; an older API without it reads as not Free and the
  // server's clamp is all that applies, as before.
  const { user } = useAuth();
  const isFreePlan = (user as { plan?: { id?: string } | null } | null)?.plan?.id === "free";
  // No external purchase link in a Mac App Store build (guideline 3.1.1).
  const distribution = useDistribution();
  const [excludedCount, setExcludedCount] = useState(0);
  const [tab, setTab] = useState<Tab>("email");
  const [emails, setEmails] = useState<string[]>([]);
  const [emailInput, setEmailInput] = useState("");
  // 7 days: the one default that is also inside the Free cap, so a Free
  // user never opens the dialog on a locked option.
  const [expiry, setExpiryState] = useState("7");
  // The workspace's default, read once per open, so reset() restores it
  // rather than the product-wide 7 days.
  const defaultDaysRef = useRef<number | null>(null);
  // Set the moment the user picks an expiry, so a slow settings response
  // cannot overwrite a choice they already made.
  const userPickedExpiryRef = useRef(false);
  const setExpiry = (value: string) => { userPickedExpiryRef.current = true; setExpiryState(value); };
  const [password, setPassword] = useState("");
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  // `field` is missing for what no single field can put right. `raw` is the
  // server's own sentence: it takes its own direction, a translation the page's.
  const [error, setError] = useState<{ text: string; field?: Field; raw?: boolean } | null>(null);
  const [resultUrl, setResultUrl] = useState("");
  const [restrictToRecipients, setRestrictToRecipients] = useState(false);
  /**
   * "Remove photo metadata" (API migration 0183): photos served through the
   * link lose their location, camera and capture-time details. Off by
   * default and absent from the request when off.
   */
  const [stripMetadata, setStripMetadata] = useState(false);
  const emailRef = useRef<HTMLInputElement>(null);
  // What is being pasted or dropped on the recipients field. Once it is in
  // there, nobody can tell it from what stood beside it.
  const pasted = useRef("");

  // The dialog can be closed while a request runs, and opened for another item.
  // What answers then must not reach that one: it would show the link of the
  // first item there, or close it half filled in. So each opening is an object
  // of its own; null while the dialog is closed, undefined once it is gone.
  const openFor = !open || !target ? null : target.kind === "folder" ? target.folderId : target.fileIds.join();
  const opening = useRef<object | null | undefined>(null);
  useEffect(() => {
    opening.current = openFor === null ? null : {};
    return () => { opening.current = undefined; };
  }, [openFor]);

  // What a link for this folder will NOT include, shown before the sharer
  // commits rather than discovered later from a confused recipient.
  useEffect(() => {
    if (!open || target?.kind !== "folder") { setExcludedCount(0); return; }
    let cancelled = false;
    api
      .get<{ ok: true; excluded_count: number }>(`/api/folders/${target.folderId}/share`)
      .then((r) => { if (!cancelled) setExcludedCount(r.excluded_count ?? 0); })
      .catch(() => { /* advisory only - a failed count must not block sharing */ });
    return () => { cancelled = true; };
  }, [open, target]);

  // Open on the workspace's default expiry (settings audit 2026-11-30: the
  // window always opened on 7 days). Advisory: a failed read leaves the
  // fallback in place rather than blocking the window.
  useEffect(() => {
    if (!open || !workspaceId) return;
    let cancelled = false;
    userPickedExpiryRef.current = false;
    api
      .get<{ ok: boolean; settings: { default_share_expiry_days?: number | null } | null }>(`/api/workspaces/${workspaceId}/settings`)
      .then((r) => {
        const days = r?.settings?.default_share_expiry_days ?? null;
        defaultDaysRef.current = days;
        if (cancelled || userPickedExpiryRef.current) return;
        setExpiryState(initialExpiryDays(days, isFreePlan));
      })
      .catch(() => { /* the fallback stays */ });
    return () => { cancelled = true; };
    // isFreePlan is read at open time only, like the web dialog's ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, workspaceId]);

  const reset = useCallback(() => {
    setTab("email");
    setEmails([]);
    setEmailInput("");
    setExpiryState(initialExpiryDays(defaultDaysRef.current, isFreePlan));
    setPassword("");
    setStripMetadata(false);
    setTitle("");
    setMessage("");
    setShowAdvanced(false);
    setSubmitting(false);
    setError(null);
    setResultUrl("");
  }, [isFreePlan]);

  /** Says why nothing was sent, at the field it is about. */
  const refuse = (field: Field, text: string) => {
    if (field === "password") setShowAdvanced(true);
    setError({ field, text });
  };

  // Focus waits for the render that opens the options: a field that is not on
  // screen does not take it.
  useEffect(() => {
    if (error?.field) document.getElementById(`${fid}-${error.field}`)?.focus();
  }, [error, fid]);

  /** What ties a refusal to its field. */
  const fieldProps = (field: Field) => {
    const refused = error?.field === field;
    return {
      id: `${fid}-${field}`,
      "aria-invalid": refused || undefined,
      "aria-describedby": refused ? `${fid}-error` : undefined,
      onInput: refused ? () => setError(null) : undefined,
    };
  };

  const close = () => {
    reset();
    onClose();
  };

  /** Moves the addresses to the list and leaves the rest in the field. */
  const takeEmails = ({ found, rest }: SplitEmails): string => {
    setEmails((prev) => [...new Set([...prev, ...found])]);
    setEmailInput(rest);
    return rest;
  };

  const removeEmail = (idx: number) => {
    setEmails((prev) => prev.filter((_, i) => i !== idx));
    if (error?.field === "recipients") setError(null);
  };

  /** Names what is no address. Of a pasted letter the beginning is enough. */
  const notAnAddress = (bad: string) =>
    t("sharing.error.badIsNotAValidEmailAddress", { bad: bad.replace(/^(.{79}).{2,}$/su, "$1\u2026") });

  const handleEmailKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" || e.key === "," || e.key === " ") {
      e.preventDefault();
      const bad = takeEmails(splitEmails(emailInput));
      if (bad) refuse("recipients", notAnAddress(bad));
      else setError(null);
    } else if (e.key === "Backspace" && !emailInput && emails.length) {
      removeEmail(emails.length - 1);
    }
  };

  const handleEmailBlur = () => {
    if (emailInput.trim()) takeEmails(splitEmails(emailInput));
  };

  // By now the browser has put a pasted or dropped text in its place: over a
  // selection, or on to the end of a half typed address. A newer one says here
  // too which text it was.
  const handleEmailChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { inputType, data } = e.nativeEvent as InputEvent;
    const text = data || pasted.current;
    pasted.current = "";
    if (inputType === "insertFromPaste" || inputType === "insertFromDrop") takeEmails(splitPasted(e.target.value, emailInput, text, validateEmail));
    else setEmailInput(e.target.value);
  };

  const handleSubmit = async () => {
    if (!target) return;
    setError(null);

    // What is still in the field counts as typed.
    const typed = splitEmails(emailInput);
    const recipients = [...new Set([...emails, ...typed.found])];
    if (tab === "email" && (typed.rest || recipients.length === 0)) {
      refuse("recipients", typed.rest ? notAnAddress(typed.rest) : t("sharing.error.addAtLeastOneEmailAddress"));
      return;
    }

    // Kept in step with web even though no desktop caller builds a bundle yet
    // (see the note in the email branch below) - the point of a shared policy is
    // that the surface which grows the feature later already has the rule.
    if (target.kind === "bundle") {
      const refused = bundleError(t, target.fileIds.length);
      if (refused) { setError({ text: refused }); return; }
    }

    if (tab === "email") {
      // The server refuses the whole request on the first bad address without
      // saying which. Name it.
      const bad = recipients.find((e) => !canMailTo(e, validateEmail));
      if (bad) {
        refuse("recipients", notAnAddress(bad));
        return;
      }
    }

    // Was a hand-written copy of the length clause. Now the shared rule, which
    // also covers full_lock and a workspace that forces a password - and is the
    // same function lib/share/create.ts runs on the server.
    const pw = password.trim();
    // The rule reads "" as no password asked for. Spaces were typed by someone
    // who believes they set one, and the link would open for anyone.
    if (password && !pw) {
      refuse("password", t("common.error.passwordMustBeAtLeastMinCharacters", { min: String(LIMITS.SHARE_PASSWORD_MIN) }));
      return;
    }
    const pwError = passwordError(t, pw);
    if (pwError) { refuse("password", pwError); return; }

    // A pick made before /api/me said Free (or on a lapse mid-dialog) can
    // still hold a locked option; stop it here rather than let it be cut to 7 days.
    if (isFreePlan && isExpiryLockedOnFree(expiry)) {
      refuse("expiry", t("sharing.label.freePlanLinksLastUpTo7Days"));
      return;
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    // The builder normalises on absolute expires_at; the picker is still in days.
    const expiresAt = (): number | null => {
      const days = Number(expiry);
      return days > 0 ? nowSeconds + days * 86400 : null;
    };

    // Nothing on this client knew about the 3650-day ceiling. The preset picker
    // cannot currently exceed it, but the check costs nothing and stops a future
    // preset from shipping a value the API refuses.
    const expiryRefused = expiryError(t, expiresAt(), nowSeconds);
    if (expiryRefused) { refuse("expiry", expiryRefused); return; }

    // "Never" has to be SAID, not left out. The API applies the workspace's
    // default_share_expiry_days only when a payload names no expiry at all
    // (createShareLink's hasExplicitExpiry, which counts a null expires_at
    // as not named), so omitting it turned "Never" into the workspace
    // default. expires_in_days: 0 is the API's own spelling of never
    // (lib/share/expiry.ts), the same field the web dialog sends; the
    // workspace's longest-expiry ceiling still clamps it on the server.
    const withNever = (body: Record<string, unknown>): Record<string, unknown> =>
      expiry === "0" ? { ...body, expires_in_days: 0 } : body;

    // The share page's heading. The shared builders do not know it, so it is
    // added here; left out when blank, as on the web.
    const noteTitle = title.trim();
    const withTitle = (body: Record<string, unknown>): Record<string, unknown> =>
      noteTitle ? { ...body, title: noteTitle } : body;

    setSubmitting(true);
    const mine = opening.current;
    const isHere = () => opening.current === mine;
    const isElsewhere = () => !isHere() && opening.current !== null;
    const fail = (text: string, raw = false) => {
      if (!isHere()) { toast.error(autoDir(name), { description: raw ? autoDir(text) : text }); return; }
      setError({ text, raw });
      setSubmitting(false);
    };

    try {
      if (tab === "email") {
        // "bundle" exists only for type parity with web's ShareTarget - no
        // desktop caller builds one yet, and the body below is still shaped
        // for a single recipient per call with no file_ids, so this branch
        // would 400 if a bundle target were ever actually submitted here.
        // One request carrying every recipient, not one request per address.
        // A restricted link has to be a single link bound to the whole list; N
        // separate calls would mint N links and make "only these people" a
        // claim the data does not support.
        const endpoint = shareEndpoint(target, "email");
        const body = buildShareEmailBody({
          target,
          emails: recipients,
          message,
          restrictToRecipients,
          password: pw || null,
          expiresAt: expiresAt(),
          stripMetadata,
        });

        const res = await api.post<{ ok: boolean; error?: string; failed?: string[] }>(endpoint, withTitle(withNever(body)));

        if (res.ok) {
          const failedCount = res.failed?.length ?? 0;
          const sent = recipients.length - failedCount;
          toast.success(restrictToRecipients ? t("sharing.label.privateShareSent") : t("sharing.label.shareSent"), {
            description: failedCount
              ? t("sharing.error.sentToSentOfEmailCountCouldNotReachFailed", {
                  sent: String(sent), emailCount: String(recipients.length), failed: res.failed!.join(", "),
                })
              : t("sharing.description.sharedWithRecipient", { sent }),
          });
          if (isHere()) reset();
          if (!isElsewhere()) onClose();
        } else {
          fail(res.error ?? t("sharing.error.couldNotSend"), res.error != null);
        }
      } else {
        // Same bundle caveat as the email endpoint above: no desktop caller
        // builds a "bundle" target yet, and linkBody below has no file_ids,
        // so this branch would 400 if one were ever submitted here.
        const endpoint = shareEndpoint(target, "link");
        const linkBody = buildShareLinkBody({
          target,
          password: pw || null,
          expiresAt: expiresAt(),
          stripMetadata,
        });

        const data = await api.post<{ ok: boolean; link?: { url: string }; error?: string }>(endpoint, withTitle(withNever(linkBody)));

        if (data.ok && data.link) {
          if (isElsewhere()) { toast.info(t("sharing.label.linkCreated"), { description: autoDir(name) }); return; }
          if (isHere()) { setResultUrl(data.link.url); setSubmitting(false); }
          try {
            await navigator.clipboard.writeText(data.link.url);
            toast.success(t("common.label.linkCopied"), { description: t("sharing.description.shareLinkCopiedToClipboard") });
          } catch {
            toast.info(t("sharing.label.linkCreated"), { description: t("sharing.description.shareLinkCreated") });
          }
        } else {
          fail(data.error ?? t("sharing.error.somethingWentWrong"), data.error != null);
        }
      }
    } catch (err) {
      // Surface the API's real message (e.g. "This file is fully locked and
      // cannot be shared", 403) instead of a generic network error.
      if (err instanceof ApiError) fail(err.message, true); else fail(t("sharing.error.somethingWentWrong"));
    }
  };

  const handleCopyUrl = async () => {
    try {
      await navigator.clipboard.writeText(resultUrl);
      toast.success(t("common.label.linkCopied"), { description: t("common.description.copiedToClipboard") });
    } catch {}
  };

  if (!open) return null;

  const inputCls = "w-full rounded-lg border px-3 py-2 text-xs outline-none focus:border-[var(--color-primary)]";
  const borderStyle = { borderColor: "var(--color-border)" };
  const borderOf = (field: Field) => (error?.field === field ? { borderColor: "var(--color-danger)" } : borderStyle);

  return (
    <Modal onClose={close}>
      <h3 className="mb-3 text-lg font-semibold">{t("sharing.heading.share")}</h3>

      {/* Tabs */}
      <div className="-mx-6 mb-3 flex border-b" style={borderStyle}>
        {([["email", "sharing.label.byEmail", Mail], ["link", "sharing.label.byLink", Link2]] as const).map(([value, label, Icon]) => (
          <button
            key={value}
            onClick={() => { setTab(value); setError(null); }}
            className={`flex flex-1 items-center justify-center gap-1.5 py-2.5 text-xs font-medium transition-colors ${
              tab === value
                ? "border-b-2 border-[var(--color-primary)] text-[var(--color-primary-text)]"
                : "text-[var(--color-text-secondary)]"
            }`}
          >
            <Icon size={14} /> {t(label)}
          </button>
        ))}
      </div>

      {/* File info */}
      <div className="mb-3 flex items-center gap-2 text-xs text-[var(--color-text-muted)]">
        {isFolder ? (
          <Folder size={15} className="shrink-0" />
        ) : isBundle ? (
          <Files size={15} className="shrink-0" />
        ) : (
          <svg aria-hidden="true" viewBox="0 0 14 14" fill="none" width="15" height="15" className="shrink-0">
            <path d="M3.5 1h5l3.5 3.5V12a1 1 0 01-1 1H3.5a1 1 0 01-1-1V2a1 1 0 011-1z" stroke="currentColor" strokeWidth="1.1" />
            <path d="M8.5 1v3.5h3.5" stroke="currentColor" strokeWidth="1.1" />
          </svg>
        )}
        <span dir={target?.kind === "bundle" ? undefined : ownDir} className="truncate font-medium text-[var(--color-text)]">{name}</span>
      </div>

      <div className="space-y-3">
        {/* Email tab */}
        {tab === "email" && (
          <div>
            <label htmlFor={`${fid}-recipients`} className="mb-1.5 block text-xs font-medium text-[var(--color-text-muted)]">{t("sharing.label.recipients")}</label>
            {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- click-to-focus padding around the recipients input, which is the real control */}
            <div
              className="flex min-h-9 cursor-text flex-wrap gap-1 rounded-lg border px-2 py-1.5 focus-within:border-[var(--color-primary)]"
              style={borderOf("recipients")}
              onClick={() => emailRef.current?.focus()}
            >
              {emails.map((e, i) => (
                <span key={i} className="inline-flex items-center gap-1 rounded bg-[var(--color-bg-tertiary)] px-1.5 py-0.5 text-[11px] font-medium">
                  {/* The chip follows the page (remove at its inline end); only the address is left to right. */}
                  {dir === "rtl" ? <span dir="ltr">{e}</span> : e}
                  <button onClick={() => removeEmail(i)} aria-label={t("file-requests.tooltip.removeRecipient")} className="hover:text-[var(--color-danger)]">
                    <X size={10} />
                  </button>
                </span>
              ))}
              <input
                {...fieldProps("recipients")}
                ref={emailRef}
                type="email"
                value={emailInput}
                onPaste={(e) => { pasted.current = e.clipboardData.getData("text"); }}
                onDrop={(e) => { pasted.current = e.dataTransfer.getData("text"); }}
                onChange={handleEmailChange}
                onKeyDown={handleEmailKeyDown}
                onBlur={handleEmailBlur}
                placeholder={emails.length === 0 ? t("sharing.placeholder.nameExampleComPressEnter") : ""}
                className="min-w-24 flex-1 bg-transparent text-xs outline-none"
                autoComplete="off"
              />
            </div>

            {/* The one control here that changes who can open the link, so it
                states the consequence rather than just naming a setting. */}
            <label className="mt-2.5 flex cursor-pointer items-start gap-2">
              <input
                type="checkbox"
                checked={restrictToRecipients}
                onChange={(e) => setRestrictToRecipients(e.target.checked)}
                className="mt-0.5 size-3.5 accent-[var(--color-primary)]"
                data-testid="restrict-to-recipients"
              />
              <span className="text-xs leading-snug">
                {t("sharing.label.onlyTheseRecipientsCanOpenIt")}
                <span className="block text-[11px] text-[var(--color-text-muted)]">
                  {restrictToRecipients
                    ? t("sharing.label.theyWillEachHaveToSignInToThe")
                    : t("sharing.description.offMeansAnyoneWithTheLinkCanOpenIt")}
                </span>
              </span>
            </label>
          </div>
        )}

        {/* Link tab */}
        {tab === "link" && !resultUrl && (
          <p className="text-xs text-[var(--color-text-muted)]">
            {isFolder
              ? t("sharing.description.anyoneWithTheLinkCanAccessThisFolder")
              : isBundle
                ? t("sharing.description.anyoneWithTheLinkCanAccessTheseFiles")
                : t("sharing.description.anyoneWithTheLinkCanAccessThisFile")}
          </p>
        )}

        {/* Expiry */}
        {!resultUrl && (
          <div>
            <label id="share-expiry-label" className="mb-1.5 block text-xs font-medium text-[var(--color-text-muted)]">{t("sharing.label.expiresIn")}</label>
            <ExpiryPicker
              id={`${fid}-expiry`}
              value={expiry}
              onChange={(v) => { setExpiry(v); if (error?.field === "expiry") setError(null); }}
              isLocked={(v) => isFreePlan && isExpiryLockedOnFree(v)}
              lockedHint={t("sharing.label.freePlanLinksLastUpTo7Days")}
              labelledBy="share-expiry-label"
              describedBy={error?.field === "expiry" ? `${fid}-error` : undefined}
            />
            {isFreePlan && (
              <p className="mt-1.5 flex flex-wrap items-center gap-1 text-[11px] text-[var(--color-text-muted)]" data-testid="free-expiry-hint">
                <Lock size={12} aria-hidden="true" />
                {t("sharing.label.freePlanLinksLastUpTo7Days")}
                {distribution !== null && showsBillingTab(distribution) && (
                  <button
                    type="button"
                    onClick={() => window.open(webAppUrl("/billing?upgrade=1"), "_blank")}
                    className="font-medium text-[var(--color-text)] underline underline-offset-2"
                  >
                    {t("common.action.seePlans")}
                  </button>
                )}
              </p>
            )}
          </div>
        )}

        {/* Advanced options */}
        {!resultUrl && (
          <div>
            <button
              type="button"
              aria-expanded={showAdvanced}
              className="flex items-center gap-1 text-xs font-medium text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
              onClick={() => setShowAdvanced(!showAdvanced)}
            >
              <ChevronDown size={12} className={`transition-transform ${showAdvanced ? "rotate-180" : ""}`} />
              {t("sharing.action.advancedOptions")}
            </button>
            {showAdvanced && (
              <div className="mt-2 space-y-3">
                <div>
                  <label htmlFor={`${fid}-password`} className="mb-1 block text-xs font-medium text-[var(--color-text-muted)]">
                    {t("sharing.label.passwordOptional")}
                  </label>
                  <input
                    {...fieldProps("password")}
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={t("sharing.placeholder.min8Characters")}
                    className={inputCls}
                    style={borderOf("password")}
                    autoComplete="off"
                  />
                </div>
                <label className="flex cursor-pointer items-start gap-2">
                  <input
                    type="checkbox"
                    checked={stripMetadata}
                    onChange={(e) => setStripMetadata(e.target.checked)}
                    className="mt-0.5 size-3.5 accent-[var(--color-primary)]"
                    data-testid="strip-metadata"
                  />
                  <span className="text-xs leading-snug">
                    {t("sharing.label.removePhotoMetadata")}
                    <span className="block text-[11px] text-[var(--color-text-muted)]">
                      {t("sharing.description.photosAreHandedOverWithoutLocationCameraAndCapture")}
                    </span>
                  </span>
                </label>
                <div>
                  <label htmlFor={`${fid}-title`} className="mb-1 block text-xs font-medium text-[var(--color-text-muted)]">
                    {t("sharing.label.titleOptional")}
                  </label>
                  <input
                    id={`${fid}-title`}
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder={t("sharing.placeholder.shareLinkTitle")}
                    maxLength={SHARE_TITLE_MAX}
                    className={inputCls}
                    style={borderStyle}
                  />
                </div>
                {tab === "email" && (
                  <div>
                    <label htmlFor={`${fid}-message`} className="mb-1 block text-xs font-medium text-[var(--color-text-muted)]">
                      {t("common.label.messageOptional")}
                    </label>
                    <textarea
                      id={`${fid}-message`}
                      value={message}
                      onChange={(e) => setMessage(e.target.value)}
                      placeholder={t("sharing.placeholder.addAMessageForTheRecipient")}
                      className={`${inputCls} h-14 min-h-14 resize-y`}
                      style={borderStyle}
                    />
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Result */}
        {resultUrl && (
          <div>
            <label className="mb-1.5 block text-xs font-medium text-[var(--color-text-muted)]">{t("sharing.label.shareLinkCreated")}</label>
            <div className="flex items-center gap-2 rounded-lg border bg-[var(--color-bg-secondary)] px-3 py-2" style={borderStyle}>
              <span dir="ltr" className="ltr-value flex-1 truncate font-mono text-[11px] text-[var(--color-text-muted)]">{resultUrl}</span>
              <button onClick={handleCopyUrl} aria-label={t("common.action.copyLink")} className="shrink-0 text-xs font-semibold text-[var(--color-primary-text)] hover:opacity-80">
                <Copy size={14} />
              </button>
            </div>
          </div>
        )}

        {/* Error */}
        {error && (
          <div id={`${fid}-error`} role="alert" dir={error.raw ? ownDir : undefined} className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-[var(--color-danger)]">
            {error.text}
          </div>
        )}
      </div>

      {isFolder && excludedCount > 0 && (
        <p className="mt-3 text-xs text-[var(--color-text-muted)]">
          {t("sharing.description.hiddenOrLockedItemInThisFolderOrIts", { excludedCount })}
        </p>
      )}

      <div className="mt-5 flex justify-end gap-2">
        <button onClick={close} className="rounded-lg border px-4 py-2 text-sm" style={borderStyle}>
          {t("common.cancel")}
        </button>
        {resultUrl ? (
          <button onClick={close} className="rounded-lg px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)]" style={{ background: "var(--color-primary)" }}>
            {t("sharing.done")}
          </button>
        ) : (
          <button
            onClick={handleSubmit}
            disabled={submitting}
            className="flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)] disabled:opacity-50"
            style={{ background: "var(--color-primary)" }}
          >
            {submitting ? <Loader2 size={14} className="animate-spin" /> : tab === "email" ? <Mail size={14} /> : <Link2 size={14} />}
            {submitting
              ? (tab === "email" ? t("common.status.sending") : t("common.status.creating"))
              : (tab === "email" ? t("sharing.action.send") : t("sharing.action.generateLink"))}
          </button>
        )}
      </div>
    </Modal>
  );
}
