/**
 * Whether the user is dragging a scroller's scrollbar: a pointer pressed on
 * the scroller itself (not on its content), until it is released.
 *
 * A pointerup can go missing (the window loses focus mid-drag, the OS
 * cancels the pointer, the button is released outside the window), and a
 * flag stuck on would read every later programmatic scroll as the user's. So
 * the drag also ends on pointercancel, on window blur, and on any pointermove
 * with no button held.
 */
export interface ScrollbarDrag {
  isDragging(): boolean;
  dispose(): void;
}

export function trackScrollbarDrag(box: HTMLElement | null): ScrollbarDrag {
  let dragging = false;
  if (!box) return { isDragging: () => false, dispose: () => {} };
  const onDown = (e: Event) => { if (e.target === box) dragging = true; };
  const end = () => { dragging = false; };
  const onMove = (e: Event) => { if (dragging && (e as MouseEvent).buttons === 0) dragging = false; };
  box.addEventListener("pointerdown", onDown);
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
  window.addEventListener("blur", end);
  window.addEventListener("pointermove", onMove, { passive: true });
  return {
    isDragging: () => dragging,
    dispose: () => {
      box.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      window.removeEventListener("blur", end);
      window.removeEventListener("pointermove", onMove);
    },
  };
}
