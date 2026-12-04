/**
 * One accessible popup menu for the app's hand-placed menus (the Files
 * context menu, the breadcrumb overflow, the column picker, the sync pair
 * menu, the workspace switcher). It owns behaviour only; the caller keeps
 * its own classes, position and click-catcher, so every menu looks as it did.
 *
 * - role="menu"; items are the descendants with role="menuitem",
 *   "menuitemcheckbox" or "menuitemradio" (give them tabIndex={-1}).
 * - On open, focus goes to the first item (opened from the keyboard), to
 *   the menu itself (opened with the pointer, so the keys still work without
 *   painting a focus ring), or stays put (`initialFocus="none"`, for a menu a
 *   drag springs open).
 * - Up/Down wrap, Home/End jump, a letter jumps to the next item starting
 *   with it. Escape closes; Tab closes and moves on from the trigger.
 * - Focus returns to the trigger (the element focused when the menu opened,
 *   or `returnFocusRef`) when the menu closes with focus inside it.
 *
 * The roving logic started in NewMenu.tsx; NewMenu keeps its own copy because
 * it also owns its trigger and its exit animation.
 */
import { useLayoutEffect, useRef, type HTMLAttributes, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type RefObject } from "react";

export type MenuInitialFocus = "first" | "menu" | "none";

const ITEM = "[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio]";

function menuItems(menu: HTMLElement): HTMLElement[] {
  return Array.from(menu.querySelectorAll<HTMLElement>(ITEM)).filter(
    (el) => el.getAttribute("aria-disabled") !== "true" && !(el as HTMLButtonElement).disabled,
  );
}

/**
 * Was this click or context-menu event made from the keyboard? A keyboard
 * "click" (Enter/Space on a button) has detail 0, and a keyboard-raised
 * context menu has no real pointer position.
 */
export function openedByKeyboard(e: ReactMouseEvent): boolean {
  if (e.type === "click") return e.detail === 0;
  const pointerType = (e.nativeEvent as PointerEvent).pointerType;
  return (e.clientX === 0 && e.clientY === 0) || pointerType === "";
}

/** The inline-start corner under `el`, as a menu anchor (its right edge in a right-to-left layout). */
export function pointUnder(el: Element, dir: "ltr" | "rtl"): { x: number; y: number } {
  const r = el.getBoundingClientRect();
  return { x: dir === "rtl" ? r.right : r.left, y: r.bottom };
}

/**
 * The point a menu should open at for an event: the cursor for a pointer,
 * the corner under the control for the keyboard, instead of the window's
 * top-left corner where a keyboard event's 0,0 used to put it.
 */
export function menuPoint(
  e: ReactMouseEvent<HTMLElement>,
  dir: "ltr" | "rtl",
): { x: number; y: number; keyboard: boolean } {
  const keyboard = openedByKeyboard(e);
  if (!keyboard) return { x: e.clientX, y: e.clientY, keyboard };
  return { ...pointUnder(e.currentTarget, dir), keyboard };
}

export interface MenuProps extends Omit<HTMLAttributes<HTMLDivElement>, "role"> {
  onClose: () => void;
  initialFocus?: MenuInitialFocus;
  /** Where focus goes back to; defaults to the element focused when the menu opened. */
  returnFocusRef?: RefObject<HTMLElement | null>;
}

export function Menu({ onClose, initialFocus = "menu", returnFocusRef, onKeyDown, className, children, ...rest }: MenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const active = document.activeElement;
    opener.current = returnFocusRef?.current ?? (active instanceof HTMLElement && active !== document.body ? active : null);
    if (initialFocus === "first") (menuItems(menu)[0] ?? menu).focus({ preventScroll: true });
    else if (initialFocus === "menu") menu.focus({ preventScroll: true });
    return () => {
      // Runs before the menu leaves the page, so focus can still be inside it.
      const now = document.activeElement;
      const lost = !now || now === document.body || menu.contains(now);
      const back = opener.current;
      if (lost && back?.isConnected) back.focus({ preventScroll: true });
    };
    // Mount-only: where focus lands is decided once, when the menu opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const focusBack = () => {
    const back = opener.current;
    if (back?.isConnected) back.focus({ preventScroll: true });
  };

  const handleKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(e);
    if (e.defaultPrevented) return;
    const menu = ref.current;
    if (!menu) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      focusBack();
      closeRef.current();
      return;
    }
    if (e.key === "Tab") {
      // Not prevented: focus goes back to the trigger first, and the Tab
      // itself then moves on from there.
      focusBack();
      closeRef.current();
      return;
    }
    const list = menuItems(menu);
    if (list.length === 0) return;
    const at = list.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    if (e.key === "ArrowDown") next = at < 0 ? 0 : (at + 1) % list.length;
    else if (e.key === "ArrowUp") next = at < 0 ? list.length - 1 : (at - 1 + list.length) % list.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = list.length - 1;
    else if (e.key.length === 1 && /\S/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const ch = e.key.toLocaleLowerCase();
      for (let step = 1; step <= list.length; step++) {
        const i = (Math.max(at, -1) + step) % list.length;
        if ((list[i].textContent ?? "").trim().toLocaleLowerCase().startsWith(ch)) { next = i; break; }
      }
    }
    if (next < 0) return;
    e.preventDefault();
    e.stopPropagation();
    list[next].focus();
  };

  return (
    // The panel itself takes focus only so the keys work after a pointer open; it never shows a ring.
    <div ref={ref} role="menu" tabIndex={-1} onKeyDown={handleKey} className={`${className ?? ""} outline-none`} {...rest}>
      {children}
    </div>
  );
}
