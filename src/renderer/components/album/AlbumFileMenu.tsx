// The Files right-click menu at the cursor, as the Album feeds and the album
// page draw it: the backdrop that closes it, the menu placed inside the
// window (mirrored in RTL), the Files items and the caller's Album extras.
import type { ReactNode } from "react";
import { FileMenuItems, type FileMenuHandlers } from "@/components/files/FileContextMenu";
import { Menu } from "@/components/ui/Menu";
import { usePermissions } from "@/lib/use-permissions";
import type { LibraryItem } from "@/lib/library-request";
import { useDir, useT } from "@/lib/i18n";

export interface AlbumMenuAt {
  x: number;
  y: number;
  keyboard: boolean;
  file: LibraryItem;
}

export function AlbumFileMenu({ at, onClose, canLock, canHide, isFavourite, handlers, extra }: {
  at: AlbumMenuAt;
  onClose: () => void;
  canLock: boolean;
  canHide: boolean;
  isFavourite: boolean;
  handlers: FileMenuHandlers;
  extra?: ReactNode;
}) {
  const t = useT();
  const dir = useDir();
  const { can, userId } = usePermissions();
  return (
    <>
      <div className="fixed inset-0 z-40" aria-hidden="true" onClick={onClose} />
      <Menu
        key={at.file.id}
        onClose={onClose}
        initialFocus={at.keyboard ? "first" : "menu"}
        aria-label={t("files.accessibility.actionsForName", { name: at.file.name })}
        // rtl-ok: mirrored, the menu grows from the corner at the cursor
        className="fixed z-50 w-52 origin-top-left overflow-y-auto rounded-lg border bg-[var(--color-bg)] py-1 shadow-lg rtl:origin-top-right"
        style={{
          ...(dir === "rtl" ? { right: Math.min(window.innerWidth - at.x, window.innerWidth - 224) } : { left: Math.min(at.x, window.innerWidth - 224) }), // rtl-ok: mirrored
          top: Math.min(at.y, Math.max(8, window.innerHeight - 560)),
          maxHeight: window.innerHeight - 16,
          borderColor: "var(--color-border)",
        }}
      >
        <FileMenuItems
          file={at.file}
          close={onClose}
          can={can}
          canLock={canLock}
          canHide={canHide}
          canDelete={can("delete_any_file") || (can("delete_own_files") && at.file.uploaded_by === userId)}
          isFavourite={isFavourite}
          handlers={handlers}
          extra={extra}
        />
      </Menu>
    </>
  );
}
