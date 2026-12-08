import { useState } from "react";

/**
 * Whether the Vault intro was seen, remembered per workspace on this device:
 * every new workspace shows it once, whether or not the person already has a
 * Vault. The bare key (no workspace) is the mobile app's dosya.vault.introSeen.
 */
export const VAULT_INTRO_SEEN_KEY = "dosya.vault.introSeen";

export function introSeenKey(workspaceId: string | null | undefined): string {
  return workspaceId ? `${VAULT_INTRO_SEEN_KEY}:${workspaceId}` : VAULT_INTRO_SEEN_KEY;
}

export function readIntroSeen(workspaceId: string | null | undefined): boolean {
  try {
    return localStorage.getItem(introSeenKey(workspaceId)) === "1";
  } catch {
    return false;
  }
}

export function markIntroSeen(workspaceId: string | null | undefined): void {
  try {
    localStorage.setItem(introSeenKey(workspaceId), "1");
  } catch {
    /* storage refused: the intro shows again next time, which is harmless */
  }
}

/** [seen, markSeen] for one workspace; re-reads when the workspace changes. */
export function useIntroSeen(workspaceId: string | null | undefined): [boolean, () => void] {
  const [marked, setMarked] = useState<string[]>([]);
  const key = introSeenKey(workspaceId);
  const seen = marked.includes(key) || readIntroSeen(workspaceId);
  return [seen, () => { markIntroSeen(workspaceId); setMarked((m) => [...m, key]); }];
}
