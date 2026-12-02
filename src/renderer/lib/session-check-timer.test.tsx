import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startSessionCheckTimer } from "./session-check-timer";

const MIN5 = 5 * 60 * 1000;
const setVisibility = (v: "visible" | "hidden") => {
  Object.defineProperty(document, "visibilityState", { value: v, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
};

let stop: (() => void) | null = null;
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  stop?.();
  stop = null;
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  vi.useRealTimers();
});

describe("the session check timer", () => {
  it("ticks throttled while visible", () => {
    const check = vi.fn();
    stop = startSessionCheckTimer(MIN5, check);
    vi.advanceTimersByTime(MIN5);
    expect(check).toHaveBeenCalledWith(false);
  });

  it("has no timer at all while hidden, and owes one unthrottled check on return", () => {
    const check = vi.fn();
    stop = startSessionCheckTimer(MIN5, check);
    setVisibility("hidden");
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(3 * MIN5);
    expect(check).not.toHaveBeenCalled();
    setVisibility("visible");
    expect(check).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledWith(true);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("a short hidden spell gets a throttled check on return", () => {
    const check = vi.fn();
    stop = startSessionCheckTimer(MIN5, check);
    setVisibility("hidden");
    vi.advanceTimersByTime(1000);
    setVisibility("visible");
    expect(check).toHaveBeenCalledWith(false);
  });

  it("starts without a timer when mounted hidden", () => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    stop = startSessionCheckTimer(MIN5, vi.fn());
    expect(vi.getTimerCount()).toBe(0);
  });
});
