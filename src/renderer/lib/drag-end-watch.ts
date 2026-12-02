/**
 * Notice the end of an in-app drag even when its source element is gone.
 *
 * `dragend` fires on the element the drag started from. In a windowed list
 * that row can unmount while the drag scrolls the view, and then `dragend`
 * fires on a detached node and never reaches React: the page kept thinking a
 * move was in flight, with a folder highlighted and the crumb menu open.
 *
 * So while a drag is active the document listens too:
 *  - `dragend` (it bubbles when the source is still attached);
 *  - `drop` in the bubble phase, i.e. after every target handler had its turn
 *    and only when none stopped it (a drop on empty space);
 *  - and a pointer or mouse move: no mouse events reach the page during an
 *    OS drag session, so one arriving means the drag is over, however it
 *    ended (Escape, a drop outside the window). A short grace period after
 *    the start ignores a move queued before the session began.
 *
 * `onEnd` runs at most once; the returned function removes the listeners.
 */
export function watchDragEnd(doc: Document, onEnd: () => void, graceMs = 250, now: () => number = Date.now): () => void {
  const started = now();
  let done = false;
  const end = () => {
    if (done) return;
    done = true;
    stop();
    onEnd();
  };
  const onMove = () => {
    if (now() - started >= graceMs) end();
  };
  const stop = () => {
    doc.removeEventListener("dragend", end);
    doc.removeEventListener("drop", end);
    doc.removeEventListener("pointermove", onMove);
    doc.removeEventListener("mousemove", onMove);
  };
  doc.addEventListener("dragend", end);
  doc.addEventListener("drop", end);
  doc.addEventListener("pointermove", onMove);
  doc.addEventListener("mousemove", onMove);
  return () => {
    done = true;
    stop();
  };
}
