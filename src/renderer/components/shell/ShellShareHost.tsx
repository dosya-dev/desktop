import { useEffect, useState } from "react";
import { ShareModal } from "@/components/files/ShareModal";
import type { ShellShareItem } from "../../../main/win-shell/shell-upload-types";

/**
 * "Share with dosya…" from File Explorer (Windows): main resolves the path to
 * a dosya file or folder and holds it until this picks it up, on mount (a
 * cold start) and on every shell-share:incoming. The dialog is the app's own,
 * with every option and permission check it has everywhere else.
 */
export function ShellShareHost() {
  const [item, setItem] = useState<ShellShareItem | null>(null);
  useEffect(() => {
    const api = window.electronAPI;
    if (typeof api?.takeShellShare !== "function") return;
    const pull = () => {
      Promise.resolve(api.takeShellShare())
        .then((next) => {
          if (next) setItem(next);
        })
        .catch(() => {});
    };
    pull();
    const off = typeof api.onShellShareIncoming === "function" ? api.onShellShareIncoming(pull) : undefined;
    return () => {
      if (typeof off === "function") off();
    };
  }, []);
  if (!item) return null;
  return (
    <ShareModal
      // A second Share from Explorer while one is open starts a fresh dialog.
      key={`${item.kind}:${item.id}`}
      open
      target={item.kind === "file" ? { kind: "file", fileIds: [item.id] } : { kind: "folder", folderId: item.id }}
      name={item.name}
      workspaceId={item.workspaceId}
      onClose={() => setItem(null)}
    />
  );
}
