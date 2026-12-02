import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { useUserIdle, useVisibleInterval } from "./use-visible-interval";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let visibility: DocumentVisibilityState = "visible";
Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
const setVisibility = (v: DocumentVisibilityState) => {
  visibility = v;
  document.dispatchEvent(new Event("visibilitychange"));
};

afterEach(() => {
  vi.useRealTimers();
  visibility = "visible";
});

describe("useVisibleInterval", () => {
  it("does not tick while hidden, and catches up once when shown", async () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    function Probe() {
      useVisibleInterval(fn, 1_000);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    act(() => root.render(<Probe />));
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(fn).toHaveBeenCalledTimes(3);
    act(() => setVisibility("hidden"));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(fn).toHaveBeenCalledTimes(3);
    act(() => setVisibility("visible"));
    expect(fn).toHaveBeenCalledTimes(4);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(fn).toHaveBeenCalledTimes(5);
    act(() => root.unmount());
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(fn).toHaveBeenCalledTimes(5);
  });

  it("runs onShow instead of a tick when given, and stops on null", async () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const onShow = vi.fn();
    let ms: number | null = 1_000;
    function Probe() {
      useVisibleInterval(fn, ms, onShow);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    act(() => root.render(<Probe />));
    act(() => setVisibility("hidden"));
    act(() => setVisibility("visible"));
    expect(onShow).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledTimes(0);
    ms = null;
    act(() => root.render(<Probe />));
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(fn).toHaveBeenCalledTimes(0);
    act(() => root.unmount());
  });
});

describe("useUserIdle", () => {
  it("turns idle after the quiet period and back on the next input", async () => {
    vi.useFakeTimers();
    let idle = false;
    function Probe() {
      idle = useUserIdle(10_000);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    act(() => root.render(<Probe />));
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    act(() => { window.dispatchEvent(new Event("keydown")); });
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    expect(idle).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(idle).toBe(true);
    act(() => { window.dispatchEvent(new Event("pointerdown")); });
    expect(idle).toBe(false);
    act(() => root.unmount());
  });
});
