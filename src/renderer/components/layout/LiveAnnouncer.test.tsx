// The app's one polite live region: what it says, when, and what it holds back.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LiveAnnouncer, SYNC_SETTLE_MS } from "./LiveAnnouncer";
import { announce, resetAnnouncements, subscribeAnnouncements, syncAnnounceState, REPEAT_WINDOW_MS } from "@/lib/announce";
import { useSyncStore } from "@/lib/sync-store";

function setSync(pairs: string[], globalPaused = false) {
  useSyncStore.setState({
    status: { globalPaused, pairs: pairs.map((status, i) => ({ pairId: `p${i}`, status })) },
  } as never);
}

describe("announce", () => {
  beforeEach(() => resetAnnouncements());

  it("drops a repeat inside the window and lets it through after", () => {
    const heard: string[] = [];
    const off = subscribeAnnouncements((m) => heard.push(m));
    announce("Sync paused", 1000);
    announce("Sync paused", 1000 + REPEAT_WINDOW_MS - 1);
    announce("All synced", 1000 + REPEAT_WINDOW_MS);
    announce("Sync paused", 1000 + REPEAT_WINDOW_MS * 3);
    announce("   ", 99_999);
    off();
    announce("after unsubscribe", 999_999);
    expect(heard).toEqual(["Sync paused", "All synced", "Sync paused"]);
  });

  it("ranks paused over error over syncing, and says nothing without pairs", () => {
    expect(syncAnnounceState({ hasPairs: false, paused: true, hasError: true, syncing: true })).toBe("none");
    expect(syncAnnounceState({ hasPairs: true, paused: true, hasError: true, syncing: true })).toBe("paused");
    expect(syncAnnounceState({ hasPairs: true, paused: false, hasError: true, syncing: true })).toBe("error");
    expect(syncAnnounceState({ hasPairs: true, paused: false, hasError: false, syncing: true })).toBe("syncing");
    expect(syncAnnounceState({ hasPairs: true, paused: false, hasError: false, syncing: false })).toBe("idle");
  });
});

describe("LiveAnnouncer", () => {
  let root: Root | null = null;
  let container: HTMLDivElement;

  beforeAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  beforeEach(() => {
    vi.useFakeTimers();
    resetAnnouncements();
    setSync(["idle"]);
    container = document.createElement("div");
    document.body.appendChild(container);
    act(() => {
      root = createRoot(container);
      root.render(<LiveAnnouncer />);
    });
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    container.remove();
    useSyncStore.setState({ status: null } as never);
    vi.useRealTimers();
  });

  const region = () => container.querySelector('[role="status"]')!;
  const advance = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

  it("is one visually hidden polite status region, silent at mount", () => {
    expect(region().getAttribute("aria-live")).toBe("polite");
    expect(region().className).toContain("sr-only");
    advance(SYNC_SETTLE_MS * 2);
    expect(region().textContent).toBe("");
  });

  it("puts an announcement in the region", () => {
    act(() => announce("Complete. 3/3 files"));
    advance(100);
    expect(region().textContent).toBe("Complete. 3/3 files");
  });

  it("says a sync state once it has held, not a flicker", () => {
    act(() => setSync(["syncing"]));
    advance(SYNC_SETTLE_MS / 2);
    act(() => setSync(["idle"]));
    advance(SYNC_SETTLE_MS * 2);
    expect(region().textContent).toBe("");

    act(() => setSync(["error"]));
    advance(SYNC_SETTLE_MS + 100);
    expect(region().textContent).toBe("Sync error");

    act(() => setSync(["error"], true));
    advance(SYNC_SETTLE_MS + 100);
    expect(region().textContent).toBe("Sync paused");
  });
});
