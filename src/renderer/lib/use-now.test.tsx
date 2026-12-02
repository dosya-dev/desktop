import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { useNow } from "./use-now";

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

describe("useNow", () => {
  it("stops ticking while the window is hidden and catches up when it shows", async () => {
    vi.useFakeTimers();
    let renders = 0;
    function Label() {
      useNow();
      renders++;
      return null;
    }
    const host = document.createElement("div");
    const root = createRoot(host);
    act(() => root.render(<Label />));
    const base = renders;
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(renders - base).toBe(3);

    act(() => setVisibility("hidden"));
    const hiddenAt = renders;
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(renders).toBe(hiddenAt);

    act(() => setVisibility("visible"));
    expect(renders).toBe(hiddenAt + 1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(renders).toBe(hiddenAt + 2);
    act(() => root.unmount());
  });
});
