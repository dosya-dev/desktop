import { api } from "@/lib/api-client";
import type { MessageKey } from "../../i18n/keys";

/**
 * In-app Report and Block (App Review Guideline 1.2). Both are free account
 * features, so they show on every build, the Mac App Store one included:
 * nothing here is sold, so store-surfaces.ts has nothing to hide.
 */

export type ReportTargetType = "file" | "folder" | "comment" | "share";

/** The API's reason values, in the order the dialog lists them. */
export const REPORT_REASONS = [
  "illegal", "csam", "malware", "phishing", "harassment", "hate",
  "sexual", "privacy", "copyright", "spam", "other",
] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export const REPORT_REASON_LABEL: Record<ReportReason, MessageKey> = {
  illegal: "safety.option.illegalContent",
  csam: "safety.option.childSexualAbuseMaterial",
  malware: "safety.option.malwareOrAVirus",
  phishing: "safety.option.phishingOrAScam",
  harassment: "safety.option.harassmentOrThreats",
  hate: "safety.option.hateOrViolence",
  sexual: "safety.option.sexualContent",
  privacy: "safety.option.privacyViolation",
  copyright: "safety.option.copyrightInfringement",
  spam: "safety.option.spam",
  other: "safety.option.somethingElse",
};

/** The server's cap on `details`. */
export const REPORT_DETAILS_MAX = 5000;

/** What is being reported, as the caller knows it. */
export interface ReportTarget {
  type: ReportTargetType;
  id: string;
  /** What the user saw: a file name, a comment's text. Shown in the dialog and sent along. */
  name: string;
  workspaceId?: string | null;
  /** The person behind it, when the caller knows (a comment's author, a share's sender). */
  reportedUserId?: string | null;
}

export async function submitReport(target: ReportTarget, reason: ReportReason, details: string): Promise<string | null> {
  const body: Record<string, unknown> = {
    target_type: target.type,
    target_id: target.id,
    target_name: target.name.slice(0, 500),
    reason,
  };
  if (target.workspaceId) body.workspace_id = target.workspaceId;
  if (target.reportedUserId) body.reported_user_id = target.reportedUserId;
  const trimmed = details.trim().slice(0, REPORT_DETAILS_MAX);
  if (trimmed) body.details = trimmed;
  const res = await api.post<{ ok: boolean; reference?: string }>("/api/reports", body);
  return res?.reference ?? null;
}

export interface BlockedPerson {
  id: string;
  name: string | null;
  email: string | null;
  avatar_url: string | null;
  created_at: number;
}

export const BLOCKS_KEY = ["me", "blocks"] as const;

export async function fetchBlocks(): Promise<BlockedPerson[]> {
  const res = await api.get<{ ok: boolean; blocks: BlockedPerson[] }>("/api/me/blocks");
  return res?.blocks ?? [];
}

/** Who to block: an account id, or the token of an invite they sent. */
export type BlockTarget = { userId: string } | { inviteToken: string };

export async function blockPerson(target: BlockTarget): Promise<void> {
  await api.post(
    "/api/me/blocks",
    "userId" in target ? { user_id: target.userId } : { invite_token: target.inviteToken },
  );
}

export async function unblockPerson(userId: string): Promise<void> {
  await api.delete(`/api/me/blocks/${encodeURIComponent(userId)}`);
}

/** The invite token in a team_invite_received notification's link ("/invite/<token>"). */
export function inviteTokenFromLink(path: string | null | undefined): string | null {
  const m = typeof path === "string" ? path.match(/^\/invite\/([^/?#]+)/) : null;
  return m ? decodeURIComponent(m[1]) : null;
}
