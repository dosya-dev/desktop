/**
 * Modal dialog behaviour, shared by the files `Modal` shell and the
 * hand-built overlays that keep their own markup.
 *
 * While the panel is mounted:
 *  - focus moves into it: an element marked `data-autofocus`, else whatever
 *    a child already focused (an `autoFocus` input), else the first control,
 *    else the panel itself;
 *  - Tab and Shift+Tab cycle inside it;
 *  - Escape calls `onClose` (when given) and goes no further, so a window
 *    listener underneath (the file viewer's own Escape) does not also fire;
 *  - with no label of its own, the panel is named by its first heading.
 * When it unmounts, focus goes back to the control that had it before the
 * dialog opened, if focus would otherwise be lost.
 *
 * The return target comes from a short focus history rather than from
 * `document.activeElement` at mount: by the time a panel's ref attaches, an
 * `autoFocus` child has already taken focus, and a dialog opened from a menu
 * item finds that item already gone.
 */
import { useCallback, useMemo, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";

const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type=hidden])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "iframe",
  "[contenteditable=true]",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

/** The controls Tab can reach inside `root`, in document order. */
export function tabbables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => {
    if (el.tabIndex < 0) return false;
    if (el.closest("[hidden],[inert]")) return false;
    const style = getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden";
  });
}

// ── Focus history ───────────────────────────────────────────

const history: HTMLElement[] = [];
let listening = false;

function listen(): void {
  if (listening || typeof document === "undefined") return;
  listening = true;
  document.addEventListener(
    "focusin",
    (e) => {
      const el = e.target;
      if (!(el instanceof HTMLElement)) return;
      const at = history.indexOf(el);
      if (at >= 0) history.splice(at, 1);
      history.push(el);
      if (history.length > 16) history.shift();
    },
    true,
  );
}

/** The most recently focused element that is still on the page and outside `panel`. */
function returnTarget(panel: HTMLElement): HTMLElement | null {
  const active = document.activeElement;
  for (let i = history.length - 1; i >= 0; i--) {
    const el = history[i];
    if (el.isConnected && !panel.contains(el) && el !== document.body) return el;
  }
  if (active instanceof HTMLElement && active !== document.body && !panel.contains(active)) return active;
  return null;
}

let titleSeq = 0;

/** Wires `panel` up as a modal dialog until the returned cleanup runs (focus in, label, focus back). */
export function attachDialog(panel: HTMLElement): () => void {
  listen();
  const back = returnTarget(panel);

  // A dialog with its own inner role (a page dialog that wraps its content in
  // role="dialog" or "alertdialog") keeps it: the shell steps back rather
  // than nest a second, unnamed dialog around it.
  if (panel.querySelector("[role=dialog],[role=alertdialog]")) {
    panel.removeAttribute("role");
    panel.removeAttribute("aria-modal");
  } else if (!panel.hasAttribute("aria-labelledby") && !panel.hasAttribute("aria-label")) {
    const heading = panel.querySelector<HTMLElement>("h1,h2,h3,h4,h5,h6");
    if (heading) {
      if (!heading.id) heading.id = `dialog-title-${++titleSeq}`;
      panel.setAttribute("aria-labelledby", heading.id);
    }
  }

  if (!panel.contains(document.activeElement)) {
    const marked = panel.querySelector<HTMLElement>("[data-autofocus]");
    const first = marked ?? tabbables(panel)[0] ?? panel;
    first.focus({ preventScroll: true });
  }

  return () => {
    const active = document.activeElement;
    const lost = !active || active === document.body || panel.contains(active);
    if (lost && back?.isConnected) back.focus({ preventScroll: true });
  };
}

/** The panel's key handling: Escape closes, Tab stays inside. */
export function dialogKeyDown(e: ReactKeyboardEvent<HTMLElement>, onClose: (() => void) | undefined): void {
  if (e.key === "Escape") {
    if (!onClose) return;
    e.preventDefault();
    e.stopPropagation();
    onClose();
    return;
  }
  if (e.key !== "Tab") return;
  const panel = e.currentTarget;
  const list = tabbables(panel);
  if (list.length === 0) {
    e.preventDefault();
    panel.focus();
    return;
  }
  const first = list[0];
  const last = list[list.length - 1];
  const active = document.activeElement;
  if (e.shiftKey && (active === first || active === panel || !panel.contains(active))) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && (active === last || !panel.contains(active))) {
    e.preventDefault();
    first.focus();
  }
  e.stopPropagation();
}

/**
 * Props for a hand-built dialog panel: spread them onto the element that
 * holds the dialog's content (not the dimmed backdrop). Without `onClose`,
 * Escape does nothing (a dialog that must be answered).
 *
 *   const dialog = useDialog(() => setOpen(false));
 *   {open && <div className="fixed inset-0 ..."><div {...dialog} className="...">...</div></div>}
 */
export function useDialog(onClose?: () => void) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const ref = useCallback((el: HTMLElement | null) => {
    if (!el) return;
    return attachDialog(el);
  }, []);
  const onKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLElement>) => dialogKeyDown(e, closeRef.current ? () => closeRef.current?.() : undefined),
    [],
  );
  return useMemo(
    () => ({ ref, role: "dialog" as const, "aria-modal": true as const, tabIndex: -1, onKeyDown }),
    [ref, onKeyDown],
  );
}
