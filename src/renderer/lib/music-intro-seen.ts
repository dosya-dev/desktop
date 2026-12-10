import { useState } from "react";

/**
 * Whether Music’s intro was seen, remembered per workspace on this device, as
 * the Vault intro’s flag (lib/vault/intro-seen.ts): every workspace shows it
 * until its main button, Listen now, is pressed once.
 */
export const MUSIC_INTRO_SEEN_KEY = "dosya.music.introSeen";

export function musicIntroSeenKey(workspaceId: string | null | undefined): string {
  return workspaceId ? `${MUSIC_INTRO_SEEN_KEY}:${workspaceId}` : MUSIC_INTRO_SEEN_KEY;
}

export function readMusicIntroSeen(workspaceId: string | null | undefined): boolean {
  try {
    return localStorage.getItem(musicIntroSeenKey(workspaceId)) === "1";
  } catch {
    // Storage blocked: treat as seen, so the intro never traps anyone.
    return true;
  }
}

export function markMusicIntroSeen(workspaceId: string | null | undefined): void {
  try {
    localStorage.setItem(musicIntroSeenKey(workspaceId), "1");
  } catch {
    /* storage refused: the intro shows again next time, which is harmless */
  }
}

/** [seen, markSeen] for one workspace; re-reads when the workspace changes. */
export function useMusicIntroSeen(workspaceId: string | null | undefined): [boolean, () => void] {
  const [marked, setMarked] = useState<string[]>([]);
  const key = musicIntroSeenKey(workspaceId);
  const seen = marked.includes(key) || readMusicIntroSeen(workspaceId);
  return [seen, () => { markMusicIntroSeen(workspaceId); setMarked((m) => [...m, key]); }];
}
