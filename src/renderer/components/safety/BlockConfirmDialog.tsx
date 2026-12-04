import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/text-editor/ConfirmDialog";
import { useT } from "@/lib/i18n";
import { richText } from "@/lib/rich-text";
import { Bdi, autoDir } from "@/lib/bidi-ui";
import { ApiError } from "@/lib/api-client";
import { BLOCKS_KEY, blockPerson, type BlockTarget } from "@/lib/safety-api";

/**
 * Asks before blocking someone, in the house confirmation shape: "Are you
 * sure?" and one statement of what happens. On Block it posts, refetches
 * everything the server now filters (comments, shares, notifications and the
 * blocked list) and says "Blocked".
 */
export function BlockConfirmDialog({
  name,
  target,
  onClose,
  onBlocked,
}: {
  /** The person as the user knows them; null when the surface has no name. */
  name: string | null | undefined;
  target: BlockTarget;
  onClose: () => void;
  onBlocked?: () => void;
}) {
  const t = useT();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);

  // ConfirmDialog moves focus in; this hands it back to the opener.
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => { if (previous && previous.isConnected) previous.focus(); };
  }, []);

  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await blockPerson(target);
      await Promise.all([
        qc.invalidateQueries({ queryKey: BLOCKS_KEY }),
        qc.invalidateQueries({ queryKey: ["comments"] }),
        qc.invalidateQueries({ queryKey: ["shares"] }),
        qc.invalidateQueries({ queryKey: ["notifications"] }),
      ]);
      toast.success(t("safety.label.blocked"));
      onBlocked?.();
      onClose();
    } catch (e) {
      setBusy(false);
      toast.error(e instanceof ApiError ? autoDir(e.message) : t("safety.error.weCouldNotBlockThisPersonPleaseTryAgain"));
    }
  };

  const description = name
    ? richText(t, "safety.description.youAreBlockingNameYouWontSeeTheirCommentsSharesOr", {}, {
        name: <strong className="font-semibold text-[var(--color-text)]"><Bdi>{name}</Bdi></strong>,
      })
    : t("safety.description.youAreBlockingThisPersonYouWontSeeTheirComments");

  return (
    <ConfirmDialog
      id="block-confirm"
      title={t("common.heading.areYouSure")}
      description={description}
      onCancel={onClose}
      actions={[
        { label: t("common.cancel"), onClick: onClose, tone: "secondary", autoFocus: true },
        { label: t("safety.action.block"), onClick: () => void confirm(), tone: "danger", disabled: busy },
      ]}
    />
  );
}
