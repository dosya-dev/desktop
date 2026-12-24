// Hand copy of apps/web/src/lib/support-chat/draft.ts; keep in step.
// What is in the chat box before it is sent, and what returns to it when sending fails.

/** One message that came back, or what was typed since. */
export interface DraftPart {
  body: string;
  files: File[];
  /**
   * The message's id, unless it was refused. It may have arrived all the same: sent again as it is,
   * it keeps the id and is stored once.
   */
  id?: string;
  /** When it was sent, unix seconds. What was typed since has no time and stands last. */
  at?: number;
}

export interface Draft {
  body: string;
  files: File[];
  /** The messages in it that came back, for as long as nobody changes anything. */
  parts?: DraftPart[];
}

/**
 * Why a message came back. `too_large` and `not_image`: the server refused an image. `offline`:
 * nothing answered. Everything else is `other`.
 */
export type SendFailure = 'too_large' | 'not_image' | 'offline' | 'other';

/** `why` is null when the screen says it already (no live chat on this plan, the daily limit). */
export interface FailedDraft extends Draft { why: SendFailure | null }

export function draftOf(parts: DraftPart[]): Draft {
  const all = parts
    .filter((p) => p.body.trim() || p.files.length > 0)
    .sort((a, b) => (a.at ?? Number.MAX_VALUE) - (b.at ?? Number.MAX_VALUE));
  return { body: all.map((p) => p.body).filter((b) => b.trim()).join('\n'), files: all.flatMap((p) => p.files), parts: all };
}

const partsOf = (draft: Draft): DraftPart[] => draft.parts ?? [{ body: draft.body, files: draft.files }];

/** Both drafts in the order they were written, so neither the message that came back nor the newer text is lost. */
export function joinDrafts(a: Draft, b: Draft): Draft {
  return draftOf([...partsOf(a), ...partsOf(b)]);
}

/** The draft without the messages that turned out to have arrived; the same one when none did. */
export function withoutStored(draft: Draft, stored: ReadonlySet<string>): Draft {
  const left = partsOf(draft).filter((p) => !p.id || !stored.has(p.id));
  return left.length === partsOf(draft).length ? draft : draftOf(left);
}
