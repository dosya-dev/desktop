import { ErrorState } from "./ErrorState";

/**
 * The one contract for a page-level load failure: say what failed, offer a
 * retry. Pages render this instead of inventing their own error prose, so
 * recovery is a pattern users learn once. A thin wrapper over ErrorState,
 * kept for the pages that pass a single message.
 */
export function ErrorPanel({
  message,
  onRetry,
}: {
  message: string;
  onRetry?: () => void;
}) {
  return <ErrorState title={message} onRetry={onRetry} />;
}
