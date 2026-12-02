import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { useWindowedRows, WINDOW_THRESHOLD, withFocusedIndex, windowPads } from "./use-windowed-rows";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

// jsdom has no layout: give the scroller a viewport and every row a height.
const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) { return this.dataset.scroller ? 400 : 40; },
  });
});
afterAll(() => { if (desc) Object.defineProperty(HTMLElement.prototype, "offsetHeight", desc); });

function List({ count }: { count: number }) {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const win = useWindowedRows({ count, scroller, estimate: () => 40, getKey: (i) => i });
  return (
    <div ref={setScroller} data-scroller="1" style={{ overflow: "auto", height: 400 }}>
      <div ref={win.boxRef} data-testid="box" data-pad-bottom={win.padBottom}>
        {win.rows.map((r) => <div key={r.key} data-row={r.index} data-index={r.index} ref={win.measure} tabIndex={0} />)}
      </div>
    </div>
  );
}

function mount(count: number) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(<List count={count} />));
  return { host, unmount: () => { act(() => root.unmount()); host.remove(); } };
}

describe("useWindowedRows", () => {
  it("renders every row below the threshold", () => {
    const m = mount(WINDOW_THRESHOLD - 1);
    expect(m.host.querySelectorAll("[data-row]").length).toBe(WINDOW_THRESHOLD - 1);
    m.unmount();
  });

  it("mounts only the rows near the viewport past it, and pads for the rest", () => {
    const m = mount(10_000);
    const rendered = m.host.querySelectorAll("[data-row]").length;
    expect(rendered).toBeGreaterThan(0);
    expect(rendered).toBeLessThan(60);
    expect(Number(m.host.querySelector<HTMLElement>("[data-testid=box]")!.dataset.padBottom)).toBeGreaterThan(300_000);
    m.unmount();
  });

  it("re-measures where the rows start when something above them changes height", () => {
    const observers: Array<{ cb: () => void; els: Element[] }> = [];
    const RO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      els: Element[] = [];
      constructor(public cb: () => void) { observers.push(this); }
      observe(el: Element) { this.els.push(el); }
      unobserve() {}
      disconnect() { this.els = []; }
    } as unknown as typeof ResizeObserver;
    let boxReads = 0;
    const rect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      if ((this as HTMLElement).dataset?.testid === "box") boxReads++;
      return rect.call(this);
    };
    function Page() {
      const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
      const win = useWindowedRows({ count: 10_000, scroller, estimate: () => 40, getKey: (i) => i });
      return (
        <div ref={setScroller} data-scroller="1">
          <div data-testid="bar" />
          <div ref={win.boxRef} data-testid="box">
            {win.rows.map((r) => <div key={r.key} data-index={r.index} ref={win.measure} />)}
          </div>
        </div>
      );
    }
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      act(() => root.render(<Page />));
      // The element above the rows is watched...
      const watched = observers.flatMap((o) => o.els.map((e) => (e as HTMLElement).dataset.testid));
      expect(watched).toContain("bar");
      // ...and its resize measures the rows' offset again, with no count change.
      const before = boxReads;
      const ours = observers.filter((o) => o.els.some((e) => (e as HTMLElement).dataset.testid === "bar"));
      act(() => ours.forEach((o) => o.cb()));
      expect(boxReads).toBeGreaterThan(before);
    } finally {
      act(() => root.unmount());
      host.remove();
      Element.prototype.getBoundingClientRect = rect;
      globalThis.ResizeObserver = RO;
    }
  });

  it("keeps the focused row mounted after it scrolls out of the window", async () => {
    const m = mount(10_000);
    const scroller = m.host.querySelector<HTMLElement>("[data-scroller]")!;
    const row0 = m.host.querySelector<HTMLElement>('[data-row="0"]')!;
    act(() => row0.focus());
    expect(document.activeElement).toBe(row0);
    Object.defineProperty(scroller, "scrollTop", { configurable: true, value: 200_000 });
    await act(async () => {
      scroller.dispatchEvent(new Event("scroll"));
      await new Promise((r) => setTimeout(r, 20));
    });
    // The window moved far down, but row 0 is still there, and still focused.
    expect(m.host.querySelector('[data-row="2000"]') ?? m.host.querySelector('[data-row="5000"]')).not.toBeNull();
    expect(m.host.querySelector('[data-row="0"]')).toBe(row0);
    expect(document.activeElement).toBe(row0);
    // Focus leaves the list: the row is let go.
    act(() => row0.blur());
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(m.host.querySelector('[data-row="0"]')).toBeNull();
    m.unmount();
  });
});

describe("keeping the focused row", () => {
  it("adds a focused index outside the range at the right end", () => {
    expect(withFocusedIndex([10, 11, 12], 2, 100)).toEqual([2, 10, 11, 12]);
    expect(withFocusedIndex([10, 11, 12], 50, 100)).toEqual([10, 11, 12, 50]);
    expect(withFocusedIndex([10, 11, 12], 11, 100)).toEqual([10, 11, 12]);
    expect(withFocusedIndex([10, 11, 12], -1, 100)).toEqual([10, 11, 12]);
    expect(withFocusedIndex([10, 11, 12], 120, 100)).toEqual([10, 11, 12]);
  });

  it("takes a detached focused row's height off its side's pad, so the range does not move", () => {
    const item = (index: number) => ({ index, start: index * 40, end: index * 40 + 40, size: 40 });
    const total = 100 * 40;
    expect(windowPads([10, 11, 12].map(item), total, 0)).toEqual({ padTop: 400, padBottom: total - 520 });
    // Focused row 2 rendered first: 400 above the range = pad 360 + its own 40.
    expect(windowPads([2, 10, 11, 12].map(item), total, 0)).toEqual({ padTop: 360, padBottom: total - 520 });
    expect(windowPads([10, 11, 12, 50].map(item), total, 0)).toEqual({ padTop: 400, padBottom: total - 520 - 40 });
  });
});
