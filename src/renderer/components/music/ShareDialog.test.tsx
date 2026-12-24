// apps/desktop/src/renderer/components/music/ShareDialog.test.tsx
//
// The share dialog seeds itself from the stored member list. When that read
// fails it shows an error with Retry and Close instead of spinning forever.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const stored = vi.hoisted(() => ({
  current: { data: undefined as unknown, isError: false, isFetching: false, error: null as unknown, refetch: vi.fn() },
}));
const roster = vi.hoisted(() => ({
  current: { members: [] as unknown[], loaded: true, unavailable: false, error: null as unknown, retry: vi.fn(), retrying: false },
}));
vi.mock("@/lib/use-music", () => ({
  MAX_MUSIC_MEMBERS: 100,
  useMusicMembers: () => stored.current,
  useMusicRoster: () => roster.current,
  useRereadMusicMembers: () => vi.fn(),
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
  stored.current = { data: undefined, isError: false, isFetching: false, error: null, refetch: vi.fn() };
  roster.current = { members: [], loaded: true, unavailable: false, error: null, retry: vi.fn(), retrying: false };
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
    expect(q("share-error")!.textContent).toContain("We couldn't load who has access");
    act(() => q("share-error")!.querySelector<HTMLButtonElement>("[data-error-retry]")!.click());
    expect(stored.current.refetch).toHaveBeenCalledTimes(1);
    act(() => q("share-close")!.click());
    expect(onClose).toHaveBeenCalled();
  });

  it("a failed roster read (not a 403) shows the error state with Try again", async () => {
    const { ApiError } = await import("@/lib/api-client");
    stored.current.data = [];
    roster.current = { members: [], loaded: false, unavailable: true, error: new ApiError("boom", 500), retry: vi.fn(), retrying: false };
    act(() => root!.render(<ShareDialog list={list} onClose={() => {}} />));
    const err = q("share-roster-error")!;
    expect(err).toBeTruthy();
    act(() => err.querySelector<HTMLButtonElement>("[data-error-retry]")!.click());
    expect(roster.current.retry).toHaveBeenCalledTimes(1);
  });

  it("a 403 roster read keeps the by-design 'member list unavailable' line, no retry", async () => {
    const { ApiError } = await import("@/lib/api-client");
    stored.current.data = [];
    roster.current = { members: [], loaded: false, unavailable: true, error: new ApiError("no", 403), retry: vi.fn(), retrying: false };
    act(() => root!.render(<ShareDialog list={list} onClose={() => {}} />));
    expect(q("share-roster-error")).toBeNull();
  });

  it("still shows the spinner while the read is pending", () => {
    act(() => root!.render(<ShareDialog list={list} onClose={() => {}} />));
    expect(q("share-error")).toBeNull();
    expect(document.querySelector('[role="status"]')).toBeTruthy();
  });
});
