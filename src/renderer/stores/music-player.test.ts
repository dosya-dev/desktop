import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const recordPlay = vi.fn().mockResolvedValue(undefined);
vi.mock('@/lib/music-api', () => ({ recordPlay: (...a: unknown[]) => recordPlay(...a) }));
const toastError = vi.fn();
vi.mock('sonner', () => ({ toast: { error: (...a: unknown[]) => toastError(...a) } }));
vi.mock('@/lib/api-client', () => ({ apiBase: () => 'https://api.test', api: { get: vi.fn(), post: vi.fn() } }));

type Store = typeof import('./music-player');
type Ctx = typeof import('@/lib/workspace-context');
let store: Store;
let ctx: Ctx;
const handlers: Record<string, (d: Record<string, unknown>) => void> = {};
const setPlayerPlaying = vi.fn();

const tracks = ['a', 'b', 'c'].map((id) => ({
  fileId: id, name: `${id}.mp3`, title: `Song ${id}`, artist: null, durationMs: 200_000, listId: 'l1',
}));

/** resolveSrc is async: let its promise settle before looking at the element. */
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
const el = () => store.musicAudioElement()!;

beforeAll(async () => {
  HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
  HTMLMediaElement.prototype.pause = vi.fn();
  HTMLMediaElement.prototype.load = vi.fn();
  Object.defineProperty(navigator, 'mediaSession', {
    configurable: true,
    value: {
      metadata: null,
      playbackState: 'none',
      setPositionState: vi.fn(),
      setActionHandler: vi.fn((action: string, fn: (d: Record<string, unknown>) => void) => { handlers[action] = fn; }),
    },
  });
  (window as unknown as { electronAPI: unknown }).electronAPI = { setPlayerPlaying };
  ctx = await import('@/lib/workspace-context');
  store = await import('./music-player');
});

beforeEach(() => {
  ctx.publishActiveWorkspace('ws1');
  store.useMusicPlayer.getState().clear();
  recordPlay.mockClear();
  toastError.mockClear();
  setPlayerPlaying.mockClear();
});

afterEach(() => { vi.useRealTimers(); });

describe('music player store', () => {
  it('records one play after 30 s of playback', async () => {
    vi.useFakeTimers();
    store.useMusicPlayer.getState().playQueue(tracks, 1);
    await flush();
    expect(el().getAttribute('src')).toBe('https://api.test/api/files/b/raw');
    el().dispatchEvent(new Event('playing'));
    vi.advanceTimersByTime(29_000);
    expect(recordPlay).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(recordPlay).toHaveBeenCalledTimes(1);
    expect(recordPlay).toHaveBeenCalledWith('ws1', 'b', 'l1');
    vi.advanceTimersByTime(60_000);
    expect(recordPlay).toHaveBeenCalledTimes(1);
  });

  it('does not count time spent buffering', async () => {
    vi.useFakeTimers();
    store.useMusicPlayer.getState().playQueue(tracks, 0);
    await flush();
    el().dispatchEvent(new Event('playing'));
    vi.advanceTimersByTime(20_000);
    el().dispatchEvent(new Event('waiting'));
    vi.advanceTimersByTime(60_000);
    expect(recordPlay).not.toHaveBeenCalled();
    el().dispatchEvent(new Event('playing'));
    vi.advanceTimersByTime(10_000);
    expect(recordPlay).toHaveBeenCalledTimes(1);
  });

  it('clears on workspace switch', async () => {
    store.useMusicPlayer.getState().playQueue(tracks, 0);
    await flush();
    expect(store.useMusicPlayer.getState().queue).toHaveLength(3);
    ctx.publishActiveWorkspace('ws2');
    const s = store.useMusicPlayer.getState();
    expect(s.queue).toHaveLength(0);
    expect(s.playing).toBe(false);
    expect(el().getAttribute('src')).toBeNull();
  });

  it('mediaSession handlers drive next/prev/seek', async () => {
    store.useMusicPlayer.getState().playQueue(tracks, 0);
    await flush();
    handlers.nexttrack({});
    await flush();
    expect(store.useMusicPlayer.getState().index).toBe(1);
    expect(el().getAttribute('src')).toBe('https://api.test/api/files/b/raw');
    handlers.seekto({ seekTime: 42 });
    expect(store.useMusicPlayer.getState().position).toBe(42);
    // Past 3 s, previous restarts the song; at its start, it steps back.
    handlers.previoustrack({});
    expect(store.useMusicPlayer.getState().position).toBe(0);
    expect(store.useMusicPlayer.getState().index).toBe(1);
    handlers.previoustrack({});
    await flush();
    expect(store.useMusicPlayer.getState().index).toBe(0);
  });

  it('unplayable track skips with a toast', async () => {
    store.useMusicPlayer.getState().playQueue(tracks, 0);
    await flush();
    el().dispatchEvent(new Event('error'));
    await flush();
    expect(store.useMusicPlayer.getState().index).toBe(1);
    expect(el().getAttribute('src')).toBe('https://api.test/api/files/b/raw');
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(String(toastError.mock.calls[0][0])).toContain('Song a');
  });

  it('a failed play() for the same song does not skip a second time', async () => {
    let reject!: (e: unknown) => void;
    vi.mocked(HTMLMediaElement.prototype.play).mockImplementationOnce(
      () => new Promise<void>((_, r) => { reject = r; }),
    );
    store.useMusicPlayer.getState().playQueue(tracks, 0);
    await flush();
    el().dispatchEvent(new Event('error'));
    reject(Object.assign(new Error('x'), { name: 'NotSupportedError' }));
    await flush();
    expect(store.useMusicPlayer.getState().index).toBe(1);
    expect(toastError).toHaveBeenCalledTimes(1);
  });

  it('tells main when playback starts and stops', async () => {
    store.useMusicPlayer.getState().playQueue(tracks, 0);
    await flush();
    expect(setPlayerPlaying).toHaveBeenLastCalledWith(true);
    store.useMusicPlayer.getState().toggle();
    expect(setPlayerPlaying).toHaveBeenLastCalledWith(false);
    expect(setPlayerPlaying).toHaveBeenCalledTimes(2);
  });

  it('resolveSrc returns the /raw URL', async () => {
    await expect(store.resolveSrc(tracks[2])).resolves.toBe('https://api.test/api/files/c/raw');
  });
});

describe('songs kept on this Mac', () => {
  type Api = { musicKept?: (ids: string[]) => Promise<Record<string, { version: number; bytes: number }>> };
  const api = () => (window as unknown as { electronAPI: Api }).electronAPI;
  let keep: typeof import('@/lib/music-keep');
  beforeAll(async () => { keep = await import('@/lib/music-keep'); });
  beforeEach(() => { keep.resetKeptCache(); });
  afterEach(() => { delete api().musicKept; keep.resetKeptCache(); });

  it('resolveSrc plays a kept song from disk, and asks main once', async () => {
    const musicKept = vi.fn(async (ids: string[]) => (ids[0] === 'a' ? { a: { version: 2, bytes: 10 } } : {}));
    api().musicKept = musicKept;
    await expect(store.resolveSrc(tracks[0])).resolves.toBe('dosya-media://file/a');
    await expect(store.resolveSrc(tracks[0])).resolves.toBe('dosya-media://file/a');
    await expect(store.resolveSrc(tracks[1])).resolves.toBe('https://api.test/api/files/b/raw');
    expect(musicKept).toHaveBeenCalledTimes(2);
  });

  it('a kept copy deleted under the player streams the same song once instead of skipping it', async () => {
    api().musicKept = vi.fn(async (ids: string[]) => ({ [ids[0]]: { version: 1, bytes: 10 } }));
    const heard = vi.fn();
    const off = keep.onKeptChange(heard);
    try {
      store.useMusicPlayer.getState().playQueue(tracks, 0);
      await flush();
      expect(el().getAttribute('src')).toBe('dosya-media://file/a');
      el().dispatchEvent(new Event('error')); // Clear cache / Remove all deleted it: 404
      await flush();
      const s = store.useMusicPlayer.getState();
      expect(s.index).toBe(0);
      expect(el().getAttribute('src')).toBe('https://api.test/api/files/a/raw');
      expect(toastError).not.toHaveBeenCalled();
      expect(heard).toHaveBeenCalledTimes(1);
      await expect(keep.isKept('a')).resolves.toBe(false);
      // The stream fails too: now it is a broken song, skipped with a toast.
      el().dispatchEvent(new Event('error'));
      await flush();
      expect(store.useMusicPlayer.getState().index).toBe(1);
      expect(toastError).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });

  it('a bridge that fails streams instead', async () => {
    api().musicKept = vi.fn().mockRejectedValue(new Error('gone'));
    await expect(store.resolveSrc(tracks[0])).resolves.toBe('https://api.test/api/files/a/raw');
  });

  /** A musicKept whose answer the test releases, so the source stays "resolving". */
  function slowLookup() {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    api().musicKept = vi.fn(async () => { await gate; return {}; });
    return () => release();
  }

  it('a pause while the source resolves holds when it lands', async () => {
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    const release = slowLookup();
    store.useMusicPlayer.getState().playQueue(tracks, 0);
    await flush();
    play.mockClear();
    expect(store.useMusicPlayer.getState().playing).toBe(true);
    store.useMusicPlayer.getState().toggle();
    expect(store.useMusicPlayer.getState().playing).toBe(false);
    release();
    await flush();
    expect(el().getAttribute('src')).toBe('https://api.test/api/files/a/raw');
    expect(play).not.toHaveBeenCalled();
    expect(store.useMusicPlayer.getState().playing).toBe(false);
    // Play from here starts the song that landed.
    store.useMusicPlayer.getState().toggle();
    expect(play).toHaveBeenCalledTimes(1);
    expect(store.useMusicPlayer.getState().playing).toBe(true);
  });

  it('play pressed while the source resolves never plays an empty element or skips a good song', async () => {
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    // Like Chromium: play() with no source is a NotSupportedError.
    play.mockImplementation(function (this: HTMLMediaElement) {
      return this.getAttribute('src')
        ? Promise.resolve()
        : Promise.reject(Object.assign(new Error('no src'), { name: 'NotSupportedError' }));
    });
    try {
      const release = slowLookup();
      store.useMusicPlayer.getState().playQueue(tracks, 0);
      await flush();
      // Media keys: pause, then play, both before the source is there.
      handlers.pause({});
      handlers.play({});
      await flush();
      expect(toastError).not.toHaveBeenCalled();
      expect(store.useMusicPlayer.getState().index).toBe(0);
      release();
      await flush();
      expect(el().getAttribute('src')).toBe('https://api.test/api/files/a/raw');
      expect(store.useMusicPlayer.getState().index).toBe(0);
      expect(store.useMusicPlayer.getState().playing).toBe(true);
      expect(toastError).not.toHaveBeenCalled();
    } finally {
      play.mockReset();
      play.mockResolvedValue(undefined);
    }
  });
});

describe('the last song in the queue', () => {
  it('stops on a broken last song, and a retry that fails again still shows paused', async () => {
    store.useMusicPlayer.getState().playQueue(tracks, 2);
    await flush();
    el().dispatchEvent(new Event('error'));
    expect(store.useMusicPlayer.getState().playing).toBe(false);
    expect(store.useMusicPlayer.getState().index).toBe(2);
    expect(toastError).toHaveBeenCalledTimes(1);
    store.useMusicPlayer.getState().toggle();
    expect(store.useMusicPlayer.getState().playing).toBe(true);
    el().dispatchEvent(new Event('error'));
    expect(store.useMusicPlayer.getState().playing).toBe(false);
    expect(toastError).toHaveBeenCalledTimes(1);
  });
});
