// apps/desktop/src/renderer/components/music/ShareDialog.test.tsx
//
// The share dialog seeds itself from the stored member list. When that read
// fails it shows an error with Retry and Close instead of spinning forever.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const stored = vi.hoisted(() => ({
  current: { data: undefined as unknown, isError: false, isFetching: false, refetch: vi.fn() },
}));
vi.mock("@/lib/use-music", () => ({
  MAX_MUSIC_MEMBERS: 100,
  useMusicMembers: () => stored.current,
  useMusicRoster: () => ({ members: [], loaded: true, unavailable: false }),
  useSetMusicMembers: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/lib/workspace-context", () => ({ useWorkspace: () => ({ active: { id: "ws1" } }), onWorkspaceChange: () => () => {}, getActiveWorkspaceId: () => "ws1" }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

const { ShareDialog } = await import("./ShareDialog");

const list = { id: "L1", title: "Road trip", created_by: "u_owner" } as unknown as Parameters<typeof ShareDialog>[0]["list"];

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
let root: Root | null = null;
let container: HTMLDivElement | null = null;
beforeEach(() => {
  stored.current = { data: undefined, isError: false, isFetching: false, refetch: vi.fn() };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root?.unmount()); container?.remove(); root = null; container = null; });

const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe("ShareDialog", () => {
  it("a failed member read shows an error with Retry and Close, not a spinner", () => {
    stored.current.isError = true;
    const onClose = vi.fn();
    act(() => root!.render(<ShareDialog list={list} onClose={onClose} />));
    expect(q("share-error")).toBeTruthy();
    expect(document.querySelector('[role="status"]')).toBeNull();
    act(() => q("share-retry")!.click());
    expect(stored.current.refetch).toHaveBeenCalledTimes(1);
    act(() => q("share-close")!.click());
    expect(onClose).toHaveBeenCalled();
  });

  it("still shows the spinner while the read is pending", () => {
    act(() => root!.render(<ShareDialog list={list} onClose={() => {}} />));
    expect(q("share-error")).toBeNull();
    expect(document.querySelector('[role="status"]')).toBeTruthy();
  });
});
