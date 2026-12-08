import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const ws = vi.hoisted(() => ({ active: null as Record<string, unknown> | null, isLoading: false }));
const perms = vi.hoisted(() => ({ value: undefined as Record<string, boolean> | undefined, isError: false }));
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ workspaces: [], active: ws.active, setActive: () => {}, isLoading: ws.isLoading, isError: false, refetch: () => {} }),
}));
vi.mock("@/lib/use-permissions", () => ({
  usePermissions: () => ({ permissions: perms.value, isError: perms.isError, can: (p: string) => (perms.value ? perms.value[p] ?? false : true) }),
}));

const { useMusicState } = await import("./use-music-enabled");

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

let root: Root | null = null;
function read(): string {
  const el = document.createElement("div");
  let out = "";
  function Probe() { out = useMusicState(); return null; }
  root = createRoot(el);
  act(() => root!.render(<Probe />));
  return out;
}
afterEach(() => { act(() => root?.unmount()); root = null; });

describe("useMusicState", () => {
  it("state is loading until permissions arrive, then off for e2ee, on for flag+perm", () => {
    ws.active = { id: "w", music_enabled: 1, e2ee_mode: 0 };
    perms.value = undefined;
    expect(read()).toBe("loading");
    act(() => root?.unmount());
    perms.value = { access_music: true };
    expect(read()).toBe("on");
    act(() => root?.unmount());
    perms.value = { access_music: false };
    expect(read()).toBe("off");
    act(() => root?.unmount());
    ws.active = { id: "w", music_enabled: 1, e2ee_mode: 1 };
    perms.value = { access_music: true };
    expect(read()).toBe("off");
    act(() => root?.unmount());
    ws.active = { id: "w", music_enabled: 0, e2ee_mode: 0 };
    expect(read()).toBe("off");
  });

  it("a failed permissions read is off, not an endless loading", () => {
    ws.active = { id: "w", music_enabled: 1, e2ee_mode: 0 };
    perms.value = undefined;
    perms.isError = true;
    try { expect(read()).toBe("off"); } finally { perms.isError = false; }
  });
});
