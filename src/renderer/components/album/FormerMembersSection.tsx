// For workspace owners and admins: albums whose creator left the workspace.
// Nobody can share, rename or delete those, so each gets a Take over button
// that makes the admin its owner. Hidden when there are none.
import { useState } from "react";
import { Loader2, UserRoundX } from "lucide-react";
import { toast } from "sonner";
import { useFormerMemberAlbums, useTakeoverAlbum } from "@/lib/use-albums";
import { useT } from "@/lib/i18n";

export function FormerMembersSection() {
  const t = useT();
  const albums = useFormerMemberAlbums();
  const takeover = useTakeoverAlbum();
  const [pendingId, setPendingId] = useState<string | null>(null);
  const list = albums.data ?? [];
  if (list.length === 0) return null;

  const onTakeOver = (id: string) => {
    setPendingId(id);
    takeover.mutate({ id }, {
      onError: () => toast.error(t("common.error.somethingWentWrongOnOurSide")),
      onSettled: () => setPendingId(null),
    });
  };

  return (
    <section data-former-members aria-labelledby="album-former-heading" className="flex flex-col gap-3 rounded-xl border p-4" style={{ borderColor: "var(--color-border)" }}>
      <div className="flex items-start gap-3">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--color-bg-secondary)] text-[var(--color-text-secondary)]">
          <UserRoundX size={15} aria-hidden="true" />
        </span>
        <div>
          <h2 id="album-former-heading" className="m-0 text-sm font-semibold">{t("album.heading.albumsFromPeopleWhoLeft")}</h2>
          <p className="m-0 text-[13px] text-[var(--color-text-secondary)]">{t("album.description.theirOwnersLeftThisWorkspace")}</p>
        </div>
      </div>
      <ul className="m-0 flex list-none flex-col p-0">
        {list.map((a) => (
          <li key={a.id} className="flex items-center justify-between gap-3 border-t py-2.5 first:border-t-0" style={{ borderColor: "var(--color-border)" }}>
            <span className="min-w-0">
              <span className="block truncate text-sm font-medium" dir="auto">{a.title}</span>
              {a.owner_name && <span className="block truncate text-xs text-[var(--color-text-secondary)]" dir="auto">{a.owner_name}</span>}
            </span>
            <button
              type="button"
              data-takeover={a.id}
              disabled={takeover.isPending}
              onClick={() => onTakeOver(a.id)}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-medium hover:bg-[var(--color-bg-secondary)] disabled:opacity-50"
              style={{ borderColor: "var(--color-border)" }}
            >
              {pendingId === a.id && <Loader2 size={13} className="animate-spin" aria-hidden="true" />}
              {t("album.action.takeOver")}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
