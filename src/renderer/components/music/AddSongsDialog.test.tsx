// apps/desktop/src/renderer/components/music/AddSongsDialog.test.tsx
//
// "Select all" in Add songs: ticks only songs not in the list, follows the
// search, reads the pages not shown, and stops at the list's song limit.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const libMock = vi.hoisted(() => vi.fn());
const addMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/music-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/music-api')>();
  return { ...actual, getLibrary: (...a: unknown[]) => libMock(...a), addItems: (...a: unknown[]) => addMock(...a) };
});
vi.mock('@/lib/workspace-context', () => ({ useWorkspace: () => ({ active: { id: 'ws1' } }), onWorkspaceChange: () => () => {}, getActiveWorkspaceId: () => 'ws1' }));
vi.mock('@/lib/api-client', async (orig) => ({ ...(await orig<typeof import('@/lib/api-client')>()), apiBase: () => 'https://api.test' }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const { AddSongsDialog } = await import('./AddSongsDialog');

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
let root: Root | null = null;
let el: HTMLDivElement | null = null;
beforeEach(() => { libMock.mockReset(); addMock.mockReset(); addMock.mockResolvedValue(1); });
afterEach(() => { if (root) act(() => root!.unmount()); el?.remove(); root = null; el = null; });

const song = (id: string) => ({ file_id: id, name: `${id}.mp3`, folder_id: null, extension: 'mp3', size_bytes: 1, created_at: 1 });
const ids = (prefix: string, from: number, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${from + i}`);
const cursors = () => libMock.mock.calls.map(([, p]) => (p as { cursor?: string }).cursor).filter(Boolean);

/** Library pages by search, then by cursor ('' = the first page). */
type Pages = Record<string, Record<string, { items: string[]; next: string | null }>>;

async function settle() {
  await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); });
}

async function mountPages(pages: Pages, existing: Iterable<string> = []) {
  libMock.mockImplementation(async (_ws: string, p: { q?: string; cursor?: string }) => {
    const byCursor = pages[p.q ?? ''] ?? { '': { items: [], next: null } };
    const page = byCursor[p.cursor ?? ''] ?? { items: [], next: null };
    const total = Object.values(byCursor).reduce((n, x) => n + x.items.length, 0);
    return { view: 'songs', total, next_cursor: page.next, truncated: false, items: page.items.map(song) };
  });
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
  await act(async () => {
    root!.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { gcTime: 0 } } })}>
        <AddSongsDialog listId="l1" existingIds={new Set(existing)} onClose={() => {}} />
      </QueryClientProvider>,
    );
  });
  await settle();
}

const q = <T extends HTMLElement = HTMLElement>(sel: string) => document.body.querySelector<T>(sel);
const selectAll = () => q<HTMLButtonElement>('[data-testid="add-songs-select-all"]')!;
const addBtn = () => q<HTMLButtonElement>('[data-action="confirm-add-songs"]')!;
const row = (id: string) => q<HTMLButtonElement>(`[data-song="${id}"]`)!;
const click = async (b: HTMLElement) => { await act(async () => { b.click(); }); await settle(); };

async function search(text: string) {
  const input = q<HTMLInputElement>('input[type="search"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 300)); });
  await settle();
}

describe('AddSongsDialog rows', () => {
  it('shows each song\'s cover beside the tick box, asked for without the raw fallback', async () => {
    await mountPages({ '': { '': { items: ['f0', 'f1'], next: null } } });
    const cover = row('f0').querySelector('[data-list-cover="single"]');
    expect(cover).not.toBeNull();
    const img = cover!.querySelector('img')!;
    expect(img.getAttribute('src')).toContain('https://api.test/api/files/f0/thumb');
    expect(img.getAttribute('src')).toContain('noraw=1');
  });
  it('turns a cover the server refuses into the note', async () => {
    await mountPages({ '': { '': { items: ['f0'], next: null } } });
    const img = row('f0').querySelector('img')!;
    await act(async () => { img.dispatchEvent(new Event('error')); });
    expect(row('f0').querySelector('img')).toBeNull();
    expect(row('f0').querySelector('[data-cover="empty"]')).not.toBeNull();
  });
});

describe('AddSongsDialog: Select all', () => {
  it('ticks only the songs not in the playlist and counts them on the button', async () => {
    await mountPages({ '': { '': { items: ['f0', 'f1', 'f2'], next: null } } }, ['f1']);
    expect(selectAll().getAttribute('role')).toBe('checkbox');
    expect(selectAll().textContent).toContain('Select all');
    expect(selectAll().getAttribute('aria-checked')).toBe('false');
    await click(selectAll());
    expect(row('f0').getAttribute('aria-checked')).toBe('true');
    expect(row('f2').getAttribute('aria-checked')).toBe('true');
    expect(selectAll().getAttribute('aria-checked')).toBe('true');
    expect(addBtn().textContent).toContain('Add 2 songs');
  });

  it('is none, mixed, all, and unticking clears the search', async () => {
    await mountPages({ '': { '': { items: ['f0', 'f1', 'f2'], next: null } } });
    await click(row('f1'));
    expect(selectAll().getAttribute('aria-checked')).toBe('mixed');
    await click(selectAll());
    expect(selectAll().getAttribute('aria-checked')).toBe('true');
    expect(addBtn().textContent).toContain('Add 3 songs');
    await click(selectAll());
    expect(selectAll().getAttribute('aria-checked')).toBe('false');
    expect(addBtn().disabled).toBe(true);
  });

  it('keeps manual ticks across a search and applies to the new results', async () => {
    await mountPages({
      '': { '': { items: ['f0', 'f1'], next: null } },
      b: { '': { items: ['b0', 'b1'], next: null } },
    });
    await click(row('f0'));
    await search('b');
    expect(row('b0')).toBeTruthy();
    expect(selectAll().getAttribute('aria-checked')).toBe('false');
    await click(selectAll());
    expect(selectAll().getAttribute('aria-checked')).toBe('true');
    expect(addBtn().textContent).toContain('Add 3 songs');
    await click(selectAll());
    expect(addBtn().textContent).toContain('Add 1 song');
  });

  it('reads the pages not shown and ticks every matching song', async () => {
    await mountPages({ '': {
      '': { items: ids('f', 0, 200), next: '200' },
      '200': { items: ids('f', 200, 250), next: '450' },
      '450': { items: ids('f', 450, 10), next: null },
    } }, ['f3']);
    expect(selectAll().getAttribute('aria-checked')).toBe('false');
    await click(selectAll());
    expect(cursors()).toContain('200');
    expect(cursors()).toContain('450');
    expect(addBtn().textContent).toContain('Add 459 songs');
    expect(selectAll().getAttribute('aria-checked')).toBe('true');
    expect(q('[data-testid="add-songs-room-note"]')).toBeNull();
  });

  it('ticks only as many as still fit and says so', async () => {
    const existing = ids('x', 0, 4990);
    await mountPages({ '': { '': { items: ids('f', 0, 20), next: null } } }, existing);
    await click(selectAll());
    expect(addBtn().textContent).toContain('Add 10 songs');
    expect(selectAll().getAttribute('aria-checked')).toBe('true');
    expect(q('[data-testid="add-songs-room-note"]')?.textContent).toBe('Only 10 more songs fit.');
    await click(selectAll());
    expect(q('[data-testid="add-songs-room-note"]')).toBeNull();
  });

  it('stops reading pages once the room is filled', async () => {
    await mountPages({ '': {
      '': { items: ids('f', 0, 200), next: '200' },
      '200': { items: ids('f', 200, 250), next: '450' },
      '450': { items: ids('f', 450, 500), next: null },
    } }, ids('x', 0, 4700));
    await click(selectAll());
    expect(cursors()).not.toContain('450');
    expect(addBtn().textContent).toContain('Add 300 songs');
    expect(q('[data-testid="add-songs-room-note"]')?.textContent).toBe('Only 300 more songs fit.');
  });

  it('is disabled when every result is already in the playlist', async () => {
    await mountPages({ '': { '': { items: ['f0', 'f1'], next: null } } }, ['f0', 'f1']);
    expect(selectAll().disabled).toBe(true);
  });

  it('adds every ticked song', async () => {
    await mountPages({ '': { '': { items: ['f0', 'f1'], next: null } } });
    await click(selectAll());
    await click(addBtn());
    expect(addMock).toHaveBeenCalledWith('ws1', 'l1', ['f0', 'f1']);
  });
});

describe('AddSongsDialog strings', () => {
  const catalogs = import.meta.glob<Record<string, string>>('../../../i18n/messages/*.json', { eager: true, import: 'default' });
  it('every shipped language has Select all and the room note, with its count', () => {
    expect(Object.keys(catalogs).length).toBe(40);
    for (const [file, messages] of Object.entries(catalogs)) {
      expect(messages['common.action.selectAll'], file).toBeTruthy();
      expect(messages['music.label.onlyCountMoreSongsFit'], file).toMatch(/^\{count, plural, .*#/);
    }
  });
});
