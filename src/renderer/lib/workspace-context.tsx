import {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useMemo,
  type ReactNode,
} from "react";
import { useQuery } from "@tanstack/react-query";
import type { Workspace } from "@dosya-dev/shared";
import { api } from "./api-client";
import { useAuth } from "./auth-context";
import { SESSION_RESET_EVENT } from "./session-reset";
import { setActiveGlobalWorkspaceId } from "./vault/active-workspace";

interface WorkspaceState {
  workspaces: Workspace[];
  active: Workspace | null;
  setActive: (ws: Workspace) => void;
  isLoading: boolean;
  isError: boolean;
  refetch: () => void;
}

const WorkspaceContext = createContext<WorkspaceState | null>(null);

const STORAGE_KEY = "dosya_active_workspace";

// ── Active workspace for code outside React ─────────────────────────
// The Music player store lives at module level and must drop its queue when
// the workspace changes (the queued files, and their /raw URLs, belong to the
// old one). WorkspaceProvider publishes every change of the active id here.
let publishedId: string | null = null;
const changeListeners = new Set<(id: string | null, prev: string | null) => void>();

/** The active workspace id as last published by WorkspaceProvider. */
export function getActiveWorkspaceId(): string | null {
  return publishedId;
}

/** Called whenever the active workspace id changes (including to null on sign-out). */
export function onWorkspaceChange(cb: (id: string | null, prev: string | null) => void): () => void {
  changeListeners.add(cb);
  return () => {
    changeListeners.delete(cb);
  };
}

/** Exported for tests; WorkspaceProvider is the only production caller. */
export function publishActiveWorkspace(id: string | null): void {
  if (id === publishedId) return;
  const prev = publishedId;
  publishedId = id;
  for (const cb of [...changeListeners]) cb(id, prev);
}

// Stable reference while workspaces are loading, so the memoized context value
// below doesn't churn (and re-render every consumer) on each render.
const EMPTY_WORKSPACES: Workspace[] = [];

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const { isAuthenticated } = useAuth();
  const [activeId, setActiveId] = useState<string | null>(() => {
    try {
      return localStorage.getItem(STORAGE_KEY);
    } catch {
      return null;
    }
  });

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ["workspaces"],
    queryFn: () =>
      api.get<{ ok: boolean; workspaces: Workspace[] }>("/api/workspaces"),
    staleTime: 10_000,
    refetchOnWindowFocus: true,
    enabled: isAuthenticated,
    // Override global no-retry-on-401: the cookie may not be ready yet
    // right after login (SameSite fix is async).
    retry: 3,
    retryDelay: 500,
  });

  const workspaces = data?.workspaces ?? EMPTY_WORKSPACES;
  const active =
    workspaces.find((w) => w.id === activeId) ?? workspaces[0] ?? null;

  useEffect(() => {
    if (active) {
      localStorage.setItem(STORAGE_KEY, active.id);
    }
  }, [active]);

  // Publish for the Vault store, which cannot read React context. Cleared on
  // the same path as `active` itself (null once workspaces are gone).
  useEffect(() => {
    setActiveGlobalWorkspaceId(active?.id ?? null);
  }, [active]);

  const activeWsId = active?.id ?? null;
  useEffect(() => {
    publishActiveWorkspace(activeWsId);
  }, [activeWsId]);

  const setActive = useCallback((ws: Workspace) => {
    setActiveId(ws.id);
  }, []);

  // The in-memory activeId outlives logout (only the localStorage copy is
  // wiped by the main process). Reset it so the next account starts from its
  // own first workspace instead of a dangling previous-account id.
  useEffect(() => {
    const onReset = () => setActiveId(null);
    window.addEventListener(SESSION_RESET_EVENT, onReset);
    return () => window.removeEventListener(SESSION_RESET_EVENT, onReset);
  }, []);

  // Memoize so consumers only re-render when a real input changes - not on every
  // provider render (e.g. the window-focus refetch would otherwise churn a fresh
  // value object and re-render the whole tree). `setActive` is stable and
  // react-query's `refetch` is referentially stable across renders.
  const value = useMemo<WorkspaceState>(
    () => ({ workspaces, active, setActive, isLoading, isError, refetch }),
    [workspaces, active, setActive, isLoading, isError, refetch],
  );

  return (
    <WorkspaceContext.Provider value={value}>
      {children}
    </WorkspaceContext.Provider>
  );
}

export function useWorkspace() {
  const ctx = useContext(WorkspaceContext);
  if (!ctx)
    throw new Error("useWorkspace must be used within WorkspaceProvider");
  return ctx;
}
