import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { UserX } from "lucide-react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/text-editor/ConfirmDialog";
import { useT } from "@/lib/i18n";
import { richText } from "@/lib/rich-text";
import { Bdi, autoDir, useAutoDir } from "@/lib/bidi-ui";
import { ApiError } from "@/lib/api-client";
import { BLOCKS_KEY, fetchBlocks, unblockPerson, type BlockedPerson } from "@/lib/safety-api";

/**
 * Settings > Blocked people: everyone the user blocked, with Unblock behind
 * the house "Are you sure?" confirmation.
 */
export function BlockedPeopleSection() {
  const t = useT();
  const ownDir = useAutoDir();
  const qc = useQueryClient();
  const blocks = useQuery({ queryKey: BLOCKS_KEY, queryFn: fetchBlocks });
  const [target, setTarget] = useState<BlockedPerson | null>(null);
  const [busy, setBusy] = useState(false);

  const unblock = async (person: BlockedPerson) => {
    if (busy) return;
    setBusy(true);
    try {
      await unblockPerson(person.id);
      await Promise.all([
        qc.invalidateQueries({ queryKey: BLOCKS_KEY }),
        qc.invalidateQueries({ queryKey: ["comments"] }),
        qc.invalidateQueries({ queryKey: ["shares"] }),
      ]);
      toast.success(t("safety.label.unblocked"));
      setTarget(null);
    } catch (e) {
      toast.error(e instanceof ApiError ? autoDir(e.message) : t("safety.error.weCouldNotUnblockThisPersonPleaseTryAgain"));
    } finally {
      setBusy(false);
    }
  };

  const list = blocks.data ?? [];
  return (
    <div className="space-y-4" data-testid="blocked-people-section">
      <div>
        <h2 className="text-lg font-semibold">{t("safety.heading.blockedPeople")}</h2>
        <p className="mt-1 text-sm text-[var(--color-text-secondary)]">
          {t("safety.description.youWontSeeCommentsSharesOrInvitesFromPeopleYouBlock")}
        </p>
      </div>

      {blocks.isLoading ? (
        <div className="space-y-2">{[1, 2].map((i) => <div key={i} className="h-14 animate-pulse rounded-lg bg-[var(--color-bg-tertiary)]" />)}</div>
      ) : blocks.isError ? (
        <div className="rounded-xl border px-4 py-6 text-center text-sm text-[var(--color-text-secondary)]" style={{ borderColor: "var(--color-border)" }}>
          <p>{t("safety.error.weCouldNotLoadThePeopleYouBlocked")}</p>
          <button type="button" onClick={() => void blocks.refetch()} className="mt-2 text-xs font-medium text-[var(--color-primary-text)] hover:underline">
            {t("common.action.tryAgain")}
          </button>
        </div>
      ) : list.length === 0 ? (
        <div data-testid="blocked-empty" className="flex flex-col items-center rounded-xl border px-4 py-10 text-center" style={{ borderColor: "var(--color-border)" }}>
          <UserX size={22} className="mb-2 text-[var(--color-text-muted)]" />
          <p className="text-sm text-[var(--color-text-secondary)]">{t("safety.empty.youHaventBlockedAnyone")}</p>
        </div>
      ) : (
        <ul className="space-y-2">
          {list.map((p) => (
            <li
              key={p.id}
              data-testid={`blocked-${p.id}`}
              className="flex items-center gap-3 rounded-xl border px-4 py-3"
              style={{ borderColor: "var(--color-border)" }}
            >
              <div
                aria-hidden="true"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-medium text-[var(--color-primary-fg)]"
                style={{ background: "var(--color-primary)" }}
              >
                {(p.name || p.email || "?").charAt(0).toUpperCase()}
              </div>
              <div className="min-w-0 flex-1">
                <p dir={ownDir} className="truncate text-sm font-medium">{p.name || p.email}</p>
                {p.name && p.email && <p dir="ltr" className="truncate text-start text-xs text-[var(--color-text-muted)]">{p.email}</p>}
              </div>
              <button
                type="button"
                data-testid={`unblock-${p.id}`}
                onClick={() => setTarget(p)}
                className="shrink-0 rounded-lg border px-3 py-1.5 text-xs font-medium hover:bg-[var(--color-bg-secondary)]"
                style={{ borderColor: "var(--color-border)" }}
              >
                {t("safety.action.unblock")}
              </button>
            </li>
          ))}
        </ul>
      )}

      {target && (
        <UnblockConfirm
          person={target}
          busy={busy}
          onConfirm={() => void unblock(target)}
          onCancel={() => setTarget(null)}
        />
      )}
    </div>
  );
}

function UnblockConfirm({ person, busy, onConfirm, onCancel }: {
  person: BlockedPerson; busy: boolean; onConfirm: () => void; onCancel: () => void;
}) {
  const t = useT();
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => { if (previous && previous.isConnected) previous.focus(); };
  }, []);
  return (
    <ConfirmDialog
      id="unblock-confirm"
      title={t("common.heading.areYouSure")}
      description={richText(t, "safety.description.youAreUnblockingNameYouWillSeeTheirCommentsShares", {}, {
        name: <strong className="font-semibold text-[var(--color-text)]"><Bdi>{person.name || person.email || ""}</Bdi></strong>,
      })}
      onCancel={onCancel}
      actions={[
        { label: t("common.cancel"), onClick: onCancel, tone: "secondary", autoFocus: true },
        { label: t("safety.action.unblock"), onClick: onConfirm, tone: "primary", disabled: busy },
      ]}
    />
  );
}
