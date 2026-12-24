// Ported from apps/web/src/lib/batch-trash.ts - keep the two in step.
import type { ReactNode } from "react";
import { api, ApiError } from "@/lib/api-client";
import { autoDir } from "@/lib/bidi-ui";
import { t } from "@/lib/i18n";
import { idChunks, MAX_IDS_PER_REQUEST } from "@/lib/id-chunks";
import { liveTwinIds, type LivePairFields } from "@/lib/live-photos";

/** What became of a bulk "Move to trash". */
export interface TrashOutcome {
  /** How many of the files asked for are in the trash now. Fewer than asked is an ordinary answer, not an error. */
  moved: number;
  /** What the first failed request threw; null when every request was answered. */
  error: unknown;
}

interface TrashAnswer {
  deleted?: number;
  deleted_ids?: string[];
  /** Files that were in the trash before. Missing when there were none, and from an older API. */
  already_trashed?: number;
}

/** How many of the picked files are in the trash after this answer. */
function movedOf(picked: readonly string[], videos: readonly string[], res: TrashAnswer): number {
  // An answer without the ids is from an older API. What it left out may be a
  // picked file, so it is taken for one; without a count it moved everything.
  if (!res.deleted_ids) return Math.max(0, (res.deleted ?? picked.length + videos.length) - videos.length);
  const went = new Set(res.deleted_ids);
  const stayed = videos.filter((id) => !went.has(id)).length;
  // It says how many were there before, not which. The videos that did not go
  // are taken off first: a picked file that stayed must never be called moved.
  const before = Math.max(0, (res.already_trashed ?? 0) - stayed);
  return Math.min(picked.length, picked.filter((id) => went.has(id)).length + before);
}

/**
 * Moves files to the trash, 500 a request, and reports how many are there now.
 *
 * The server answers ok and leaves out, without a reason, every file that has
 * left the workspace, is hidden from this person, or belongs to somebody else
 * when their role may delete only their own. So "the request worked" is not
 * "everything was moved": its answer says what was. A file that was in the
 * trash before counts as moved. A request that fails does not stop the ones
 * after it.
 *
 * `files` are the rows that are loaded. By them a photo takes its Live Photo
 * video along, in the same request, so a refusal never splits the pair. The
 * video is not counted: nobody picked it.
 */
export async function moveFilesToTrash(workspaceId: string, fileIds: readonly string[], files: readonly LivePairFields[] = []): Promise<TrashOutcome> {
  const outcome: TrashOutcome = { moved: 0, error: null };
  const along = new Set(liveTwinIds(files, new Set(fileIds)));
  for (const picked of idChunks(fileIds, along.size > 0 ? MAX_IDS_PER_REQUEST / 2 : MAX_IDS_PER_REQUEST)) {
    const videos = liveTwinIds(files, new Set(picked)).filter((id) => along.has(id));
    try {
      const res = await api.post<TrashAnswer>("/api/files/batch-delete", { workspace_id: workspaceId, file_ids: [...picked, ...videos] });
      outcome.moved += movedOf(picked, videos, res);
    } catch (err) {
      outcome.error ??= err;
    }
  }
  return outcome;
}

/**
 * Title and options of the error toast when fewer files went than were asked
 * for: how many did, or `nothingMoved` when none did. The server's own reason
 * is used where a request was refused with one.
 */
export function leftBehind({ moved, error }: TrashOutcome, nothingMoved: string): [title: string, options: { description: ReactNode }] {
  const reason = error instanceof ApiError ? autoDir(error.message) : null;
  if (moved === 0) return [t("common.error.deleteFailed"), { description: reason ?? nothingMoved }];
  const went = t("duplicates.description.fileMovedToTrash", { count: moved });
  return [t("files.error.someItemsCouldNotBeDeleted"), { description: reason ? <>{went} {reason}</> : went }];
}
