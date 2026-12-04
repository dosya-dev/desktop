/**
 * Windowing for the folder listing's table and card views.
 *
 * A folder can hold 10,000 subfolders (the listing returns every folder of a
 * directory in one response), and mounting one card or table row each is
 * what froze large folders. This mounts only the rows near the viewport and
 * stands the rest in with padding, inside the page's own scroller, so the
 * table keeps its <thead>, its colgroup widths and its sticky behaviour.
 *
 * Below `threshold` rows nothing is windowed: every row renders as before.
 * A normal folder pays nothing, and so do the component tests, which run in
 * jsdom where there is no layout to window against.
 *
 * Rows are measured after they mount (measureElement), so a row may be any
 * height; `estimate` only places rows that have not been seen yet.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useVirtualizer, defaultRangeExtractor, type Range } from "@tanstack/react-virtual";
import { useResourceBudget } from "@/lib/resource-budget";

/** Rows at or above which the listing is windowed. */
export const WINDOW_THRESHOLD = 150;

export interface WindowedRow {
  index: number;
  key: string | number;
}

export interface WindowedRows {
  /** The rows to render, in order. */
  rows: WindowedRow[];
  /** Space to leave above the first rendered row, in px. */
  padTop: number;
  /** Space to leave below the last rendered row, in px. */
  padBottom: number;
  /** Ref callback for each rendered row (needs `data-index={row.index}`). */
  measure: (el: Element | null) => void;
  /** Ref for the element that holds the rows; its offset in the scroller is measured. */
  boxRef: (el: HTMLElement | null) => void;
  windowed: boolean;
  /** Bring row `index` into view (mounting it when windowed); a no-op when every row is already mounted. */
  scrollToIndex: (index: number) => void;
}

interface Options {
  count: number;
  scroller: HTMLElement | null;
  estimate: (index: number) => number;
  getKey: (index: number) => string | number;
  /** Window regardless of `count` (e.g. card strips, where one row holds many items). */
  enabled?: boolean;
}

const noop = () => {};

/**
 * The range to mount, plus `focusIndex` when it falls outside it: a row
 * holding keyboard focus must stay mounted, or scrolling it out of view
 * unmounts the focused element and focus drops to <body>.
 */
export function withFocusedIndex(indexes: number[], focusIndex: number, count: number): number[] {
  if (focusIndex < 0 || focusIndex >= count || indexes.includes(focusIndex)) return indexes;
  if (indexes.length === 0) return [focusIndex];
  return focusIndex < indexes[0] ? [focusIndex, ...indexes] : [...indexes, focusIndex];
}

/**
 * Padding above and below the mounted rows. A kept focused row that is not
 * next to the range sits beside it in the DOM (off screen, since the range
 * already covers the overscan), so its own height comes off the pad on its
 * side and every other row stays exactly where the virtualizer put it.
 */
export function windowPads(
  items: { index: number; start: number; end: number; size: number }[],
  total: number,
  scrollMargin: number,
): { padTop: number; padBottom: number } {
  if (items.length === 0) return { padTop: 0, padBottom: 0 };
  let lo = 0;
  let hi = items.length - 1;
  let extraTop = 0;
  let extraBottom = 0;
  if (hi > lo && items[1].index !== items[0].index + 1) { extraTop = items[0].size; lo = 1; }
  if (hi > lo && items[hi].index !== items[hi - 1].index + 1) { extraBottom = items[hi].size; hi -= 1; }
  return {
    padTop: Math.max(0, items[lo].start - scrollMargin - extraTop),
    padBottom: Math.max(0, total - (items[hi].end - scrollMargin) - extraBottom),
  };
}

/**
 * The key of the row inside `box` that holds focus (a row is the nearest
 * `[data-index]` ancestor), or null. Window blur keeps it: the row should
 * still be there when the user comes back.
 */
export function useFocusedRowKey(
  box: HTMLElement | null,
  keyOf: (el: Element) => string | number | null,
): string | number | null {
  const [key, setKey] = useState<string | number | null>(null);
  const keyOfRef = useRef(keyOf);
  keyOfRef.current = keyOf;
  useEffect(() => {
    if (!box) return;
    const onIn = (e: FocusEvent) => {
      const row = (e.target as Element | null)?.closest?.("[data-index]");
      if (!row || !box.contains(row)) return;
      const k = keyOfRef.current(row);
      setKey((prev) => (prev === k ? prev : k));
    };
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onOut = () => {
      if (timer !== null) clearTimeout(timer);
      // Where focus went is only settled after the event.
      timer = setTimeout(() => {
        timer = null;
        if (!box.contains(document.activeElement)) setKey(null);
      }, 0);
    };
    box.addEventListener("focusin", onIn);
    box.addEventListener("focusout", onOut);
    return () => {
      if (timer !== null) clearTimeout(timer);
      box.removeEventListener("focusin", onIn);
      box.removeEventListener("focusout", onOut);
    };
  }, [box]);
  return key;
}

/** The nearest ancestor of `el` that scrolls vertically: the page's own scroller. */
export function scrollParentOf(el: HTMLElement): HTMLElement {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const { overflowY } = getComputedStyle(p);
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") return p;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.body;
}

export function useWindowedRows({ count, scroller, estimate, getKey, enabled }: Options): WindowedRows {
  const { virtualOverscanRows } = useResourceBudget();
  const windowed = (enabled ?? count >= WINDOW_THRESHOLD) && !!scroller;

  // Where the rows start inside the scroller (a table header, a section
  // label above them). Measured, not assumed, so the window lines up.
  const [box, setBox] = useState<HTMLElement | null>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  useLayoutEffect(() => {
    if (!windowed || !box || !scroller) return;
    const measure = () => {
      const top = box.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      setScrollMargin((prev) => (Math.abs(prev - top) > 0.5 ? top : prev));
    };
    measure();
    // What sits above the rows can change height on its own (a bulk bar
    // appearing, a header wrapping at a narrow width) without `count`
    // changing, and the window would then sit that far off. Watch the
    // elements that decide where the rows start: every ancestor up to the
    // scroller (one grows when something is inserted above) and the
    // siblings before the box and before each ancestor. A resize only costs
    // one measurement, and an unchanged offset does not re-render.
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    for (let el: Element | null = box; el && el !== scroller; el = el.parentElement) {
      if (el !== box) ro.observe(el);
      for (let sib = el.previousElementSibling; sib; sib = sib.previousElementSibling) ro.observe(sib);
    }
    return () => ro.disconnect();
  }, [windowed, box, scroller, count]);

  // The focused row stays mounted (see withFocusedIndex). Tracked by key, so
  // rows inserted above it do not move focus retention onto another row.
  const getKeyRef = useRef(getKey);
  getKeyRef.current = getKey;
  const focusKey = useFocusedRowKey(windowed ? box : null, (el) => {
    const i = Number(el.getAttribute("data-index"));
    return Number.isInteger(i) ? getKeyRef.current(i) : null;
  });
  const lastFocusIndex = useRef(-1);
  let focusIndex = -1;
  if (windowed && focusKey !== null) {
    const guess = lastFocusIndex.current;
    if (guess >= 0 && guess < count && getKey(guess) === focusKey) focusIndex = guess;
    else for (let i = 0; i < count; i++) if (getKey(i) === focusKey) { focusIndex = i; break; }
  }
  lastFocusIndex.current = focusIndex;
  const rangeExtractor = useCallback(
    (range: Range) => withFocusedIndex(defaultRangeExtractor(range), focusIndex, range.count),
    [focusIndex],
  );

  const virtualizer = useVirtualizer({
    count: windowed ? count : 0,
    getScrollElement: () => scroller,
    estimateSize: estimate,
    getItemKey: getKey,
    overscan: virtualOverscanRows * 2,
    scrollMargin,
    rangeExtractor,
    useFlushSync: false,
  });

  if (!windowed) {
    const rows: WindowedRow[] = [];
    for (let i = 0; i < count; i++) rows.push({ index: i, key: getKey(i) });
    return { rows, padTop: 0, padBottom: 0, measure: noop, boxRef: setBox, windowed: false, scrollToIndex: noop };
  }

  const items = virtualizer.getVirtualItems();
  const { padTop, padBottom } = windowPads(items, virtualizer.getTotalSize(), scrollMargin);
  return {
    rows: items.map((vi) => ({ index: vi.index, key: vi.key as string | number })),
    padTop,
    padBottom,
    measure: virtualizer.measureElement,
    boxRef: setBox,
    windowed: true,
    scrollToIndex: (index: number) => virtualizer.scrollToIndex(index, { align: "auto" }),
  };
}
