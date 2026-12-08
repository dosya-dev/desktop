import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('./auth-context', () => ({ useAuth: () => ({ isAuthenticated: true }) }));
vi.mock('./api-client', () => ({
  api: { get: vi.fn().mockResolvedValue({ ok: true, workspaces: [{ id: 'w1', name: 'One' }, { id: 'w2', name: 'Two' }] }) },
}));

import { WorkspaceProvider, onWorkspaceChange, getActiveWorkspaceId, useWorkspace } from './workspace-context';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); container?.remove(); root = null; container = null; });

describe('onWorkspaceChange', () => {
  it('fires from the provider when the active workspace changes', async () => {
    try { localStorage.clear(); } catch { /* none */ }
    const heard: [string | null, string | null][] = [];
    const off = onWorkspaceChange((id, prev) => heard.push([id, prev]));
    let ws: ReturnType<typeof useWorkspace> | null = null;
    function Probe() { ws = useWorkspace(); return null; }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const qc = new QueryClient();
    await act(async () => {
      root!.render(<QueryClientProvider client={qc}><WorkspaceProvider><Probe /></WorkspaceProvider></QueryClientProvider>);
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(getActiveWorkspaceId()).toBe('w1');
    await act(async () => { ws!.setActive(ws!.workspaces[1]); });
    expect(getActiveWorkspaceId()).toBe('w2');
    expect(heard).toEqual([['w1', null], ['w2', 'w1']]);
    off();
    await act(async () => { ws!.setActive(ws!.workspaces[0]); });
    expect(heard).toHaveLength(2);
  });
});
