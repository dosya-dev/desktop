import { useDialog } from "@/lib/use-dialog";

/**
 * Shared modal shell for the files surfaces - same look as the page-level dialogs.
 *
 * The panel is a modal dialog (see lib/use-dialog.ts): focus moves in when it
 * opens (to an element marked `data-autofocus`, an `autoFocus` field, or the
 * first control), Tab stays inside, Escape calls `onClose`, and focus goes
 * back to where it was when it closes. It is named by `labelledBy`, by
 * `label`, or else by its first heading. Content that already declares its
 * own role="dialog"/"alertdialog" keeps that role and the shell steps back.
 */
export function Modal({
  children,
  onClose,
  maxWidth = 448,
  role = "dialog",
  labelledBy,
  describedBy,
  label,
}: {
  children: React.ReactNode;
  onClose: () => void;
  maxWidth?: number;
  role?: "dialog" | "alertdialog";
  labelledBy?: string;
  describedBy?: string;
  label?: string;
}) {
  const dialog = useDialog(onClose);
  return (
    <div className="anim-modal-overlay fixed inset-0 z-50 flex items-center justify-center bg-black/30">
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events -- stops clicks reaching the backdrop; not an interaction (Escape and Tab live in useDialog) */}
      <div
        {...dialog}
        role={role}
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        aria-label={labelledBy ? undefined : label}
        // overflow-wrap is inherited: a file name quoted in any dialog's
        // copy is one unbreakable word, and without this it ran past the
        // panel's border. Truncated rows (white-space: nowrap) are unaffected.
        className="anim-modal-panel mx-4 w-full min-w-0 rounded-xl bg-[var(--color-bg)] p-6 shadow-xl outline-none [overflow-wrap:anywhere]"
        style={{ maxWidth }}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
      <div className="fixed inset-0 -z-10" aria-hidden="true" onClick={onClose} />
    </div>
  );
}
