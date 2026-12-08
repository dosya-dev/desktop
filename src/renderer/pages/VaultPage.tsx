import { useVault } from "@/lib/vault/store";
import { UnlockGate } from "@/components/vault/UnlockGate";
import { RecoveryKeyModal } from "@/components/vault/RecoveryKeyModal";
import { VaultBrowser } from "@/components/vault/VaultBrowser";
import { VaultMembers } from "@/components/vault/VaultMembers";
import { VaultIntro } from "@/components/vault/VaultIntro";
import { useWorkspace } from "@/lib/workspace-context";
import { useIntroSeen } from "@/lib/vault/intro-seen";
import { useNavigate } from "react-router-dom";

export function VaultPage() {
  const status = useVault((s) => s.status);
  const workspaceId = useWorkspace().active?.id ?? null;
  const [introSeen, markIntroSeen] = useIntroSeen(workspaceId);
  const navigate = useNavigate();
  return (
    // h-full like FileBrowserPage: unlocked, the browser owns a full-height
    // split (Space menu + scrolling content). Locked, the gate centers itself.
    <div className="relative flex h-full flex-col" data-testid="vault-page">
      {/* Vault stays unlocked across a workspace switch, so a new workspace
          meets the intro here too (the locked case is the gate's). */}
      {status === "unlocked" && !introSeen ? (
        <VaultIntro mode="open" onContinue={markIntroSeen} onNotNow={() => navigate("/files")} />
      ) : status === "unlocked" ? (
        <VaultBrowser renderMembers={(p) => <VaultMembers {...p} />} />
      ) : (
        <UnlockGate workspaceId={workspaceId} />
      )}
      {/* Outside the branch so it survives setup()'s status flip (see RecoveryKeyModal). */}
      <RecoveryKeyModal />
    </div>
  );
}
