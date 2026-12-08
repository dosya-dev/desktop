/**
 * The Music section's player: the queue, the current song, play/pause,
 * position and volume, over ONE HTMLAudioElement held at module level. That
 * element is created on first use and nothing else touches it, so playback
 * carries on while the member moves between Music pages (and the player bar
 * that shows it is remounted).
 *
 * A play is recorded (POST /api/music/plays) once per track start, after 30 s
 * of actual playback, or at the end of a song shorter than that. Time spent
 * paused or buffering does not count, and a long song dragged to its end is
 * not a play. Replaying under repeat one is a new start.
 *
 * The element's own events are trusted over the store's intent: a pause the
 * OS makes (a call, headphones unplugged) shows as paused and stops the clock.
 *
 * Switching workspace clears everything: the queue's files belong to the old
 * one, and their /raw URLs would 404 or, worse, keep playing another
 * workspace's music under this one's name.
 *
 * Desktop deltas (ported from apps/web/src/stores/music-player.ts):
 *  - The workspace is React context here, so the store listens through
 *    onWorkspaceChange / getActiveWorkspaceId (lib/workspace-context.tsx).
 *  - A song's source comes from resolveSrc, which is async (a kept, offline
 *    copy is served from disk once Task B6 lands). Every track start bumps a
 *    generation; a source, a failed play() or an error event that belongs to
 *    an older start is ignored, so a broken song is skipped exactly once.
 *  - An unplayable song shows a toast as it is skipped.
 *  - Main is told when playback starts and stops (setPlayerPlaying), so a
 *    window hidden to the tray is not reclaimed mid-song.
 *  - Media keys and the OS media panel come through navigator.mediaSession,
 *    which Electron's Chromium wires to the hardware keys.
 */
import { create } from 'zustand';
import { toast } from 'sonner';
import type { AudioTags } from '@dosya-dev/audio-player';
import { fileRawUrl } from '@/lib/file-url';
import { t } from '@/lib/i18n';
import { recordPlay } from '@/lib/music-api';
import { isKept, keptCopyMissing, keptSrc, resetKeptCache } from '@/lib/music-keep';
import { getActiveWorkspaceId, onWorkspaceChange } from '@/lib/workspace-context';

export interface QueueTrack {
  fileId: string;
  name: string;
  title: string;
  artist: string | null;
  durationMs: number | null;
  listId: string | null;
  /** The file's size, when the caller has it. The waveform only decodes files it knows are small enough. */
  sizeBytes?: number | null;
}

export type RepeatMode = 'off' | 'all' | 'one';

interface MusicPlayerState {
  queue: QueueTrack[];
  index: number;
  playing: boolean;
  position: number;
  duration: number;
  shuffle: boolean;
  repeat: RepeatMode;
  volume: number;
  muted: boolean;
  /** The queue in the order it was given, so shuffle can be turned off again. */
  original: QueueTrack[];
  playQueue(tracks: QueueTrack[], startIndex: number): void;
  toggle(): void;
  next(): void;
  prev(): void;
  seek(sec: number): void;
  setVolume(v: number): void;
  toggleMute(): void;
  toggleShuffle(): void;
  cycleRepeat(): void;
  /** Jump to a queue position (the Up next list). */
  playAt(index: number): void;
  clear(): void;
}

/** Seconds of playback after which a play counts. */
export const PLAY_RECORD_MS = 30_000;
/** prev() restarts the song past this many seconds, and steps back before it. */
const RESTART_AFTER_SEC = 3;

let audio: HTMLAudioElement | null = null;

/** Bumped by every track start and by clear(): an async step from an older start drops itself. */
let generation = 0;
/** The generation whose source the element holds. */
let loadedGeneration = -1;
/** The generation whose failure has already been toasted. */
let toastedGeneration = -1;
/**
 * True from a track start until its source is on the element (or failed).
 * Play and pause pressed in that window only change the intent (`playing`);
 * the element is left alone - play() on it would start the old song or, with
 * no source yet, fail with NotSupportedError and skip a good song - and the
 * intent is applied when the source lands.
 */
let resolving = false;

/**
 * Where the element loads a song from: the kept copy on disk
 * (`dosya-media://file/<id>`, src/main/media-protocol.ts) when the file is
 * kept on this Mac, else the /raw URL. The lookup is one IPC per song, cached
 * until something is kept or removed (lib/music-keep.ts); it never rejects,
 * so a broken bridge streams instead.
 */
export async function resolveSrc(track: QueueTrack): Promise<string> {
  if (await isKept(track.fileId)) return keptSrc(track.fileId);
  return fileRawUrl({ fileId: track.fileId });
}

// The play-record clock for the current track start.
let listenedMs = 0;
let clockStartedAt: number | null = null;
let recordTimer: ReturnType<typeof setTimeout> | null = null;
let recorded = true;
let pending: { ws: string; fileId: string; listId: string | null } | null = null;

function stopClock() {
  if (clockStartedAt !== null) listenedMs += Date.now() - clockStartedAt;
  clockStartedAt = null;
  if (recordTimer) clearTimeout(recordTimer);
  recordTimer = null;
}

function startClock() {
  if (recorded || clockStartedAt !== null) return;
  clockStartedAt = Date.now();
  recordTimer = setTimeout(fireRecord, Math.max(0, PLAY_RECORD_MS - listenedMs));
}

function fireRecord() {
  stopClock();
  if (recorded || !pending) return;
  recorded = true;
  const { ws, fileId, listId } = pending;
  // A lost play count is not worth an error in front of the member.
  recordPlay(ws, fileId, listId ?? undefined).catch(() => {});
}

function resetClock(track: QueueTrack | null) {
  stopClock();
  listenedMs = 0;
  // No workspace, nothing to record against.
  const ws = getActiveWorkspaceId();
  pending = track && ws ? { ws, fileId: track.fileId, listId: track.listId } : null;
  recorded = !pending;
}

function shuffled<T>(items: T[]): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** The current track first, the rest in a fresh random order. */
function shuffleFrom(tracks: QueueTrack[], current: number): QueueTrack[] {
  if (tracks.length === 0) return [];
  return [tracks[current], ...shuffled(tracks.filter((_, i) => i !== current))];
}

function mediaSession(): MediaSession | null {
  return typeof navigator !== 'undefined' && 'mediaSession' in navigator ? navigator.mediaSession : null;
}

function element(): HTMLAudioElement {
  if (audio) return audio;
  audio = new Audio();
  audio.preload = 'auto';
  const el = audio;
  el.addEventListener('timeupdate', () => {
    useMusicPlayer.setState({ position: el.currentTime || 0 });
    reportPosition();
  });
  el.addEventListener('loadedmetadata', () => {
    if (Number.isFinite(el.duration) && el.duration > 0) useMusicPlayer.setState({ duration: el.duration });
    reportPosition();
  });
  // The play clock runs only while sound actually comes out: from 'playing'
  // until a pause, a stall ('waiting') or the end. Buffering does not count.
  el.addEventListener('playing', () => {
    if (useMusicPlayer.getState().queue.length === 0) return;
    if (!useMusicPlayer.getState().playing) useMusicPlayer.setState({ playing: true });
    setPlaybackState('playing');
    startClock();
  });
  el.addEventListener('waiting', stopClock);
  // A pause the store did not ask for: a phone call, Siri, headphones
  // unplugged. A stale 'pause' from swapping the source arrives after the
  // store has already called play() again, so the element is no longer
  // paused by then and the event is ignored.
  el.addEventListener('pause', () => {
    if (!el.paused) return;
    stopClock();
    if (useMusicPlayer.getState().playing) useMusicPlayer.setState({ playing: false });
    setPlaybackState('paused');
  });
  el.addEventListener('ended', onEnded);
  el.addEventListener('error', () => {
    // A file this app cannot play (or that failed to load): move on.
    if (!el.getAttribute('src')) return; // clear() dropped the source
    // The error belongs to the previous song while the next one's source is
    // still being resolved: the queue has already moved on.
    if (loadedGeneration !== generation) return;
    failCurrent();
  });

  const ms = mediaSession();
  if (ms) {
    const set = (action: MediaSessionAction, fn: MediaSessionActionHandler) => {
      try { ms.setActionHandler(action, fn); } catch { /* an action this browser does not know */ }
    };
    set('play', () => { if (!useMusicPlayer.getState().playing) useMusicPlayer.getState().toggle(); });
    set('pause', () => { if (useMusicPlayer.getState().playing) useMusicPlayer.getState().toggle(); });
    set('nexttrack', () => useMusicPlayer.getState().next());
    set('previoustrack', () => useMusicPlayer.getState().prev());
    set('seekto', (d) => { if (typeof d.seekTime === 'number') useMusicPlayer.getState().seek(d.seekTime); });
  }
  return el;
}

function setPlaybackState(state: MediaSessionPlaybackState) {
  const ms = mediaSession();
  if (ms) ms.playbackState = state;
}

/** Keeps the lock screen's scrubber in step with the element. */
function reportPosition() {
  const ms = mediaSession();
  const el = audio;
  if (!ms || !el || typeof ms.setPositionState !== 'function') return;
  const duration = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : useMusicPlayer.getState().duration;
  if (!(duration > 0)) return;
  try {
    ms.setPositionState({ duration, position: Math.min(Math.max(0, el.currentTime || 0), duration), playbackRate: el.playbackRate || 1 });
  } catch { /* an inconsistent moment mid-load */ }
}

/** The generation whose kept copy has already been swapped for the stream. */
let streamedGeneration = -1;

/**
 * The current song failed to load. A kept copy that is gone (Clear cache or
 * Remove all deleted it under the player) is not a broken song: forget it and
 * stream the same song once, from where the queue is. Anything else is skipped.
 */
function failCurrent() {
  const el = audio;
  const { queue, index } = useMusicPlayer.getState();
  const track = queue[index];
  const src = el?.getAttribute('src') ?? '';
  if (el && track && src.startsWith('dosya-media:') && streamedGeneration !== generation) {
    streamedGeneration = generation;
    keptCopyMissing(track.fileId);
    el.src = fileRawUrl({ fileId: track.fileId });
    if (useMusicPlayer.getState().playing) play();
    return;
  }
  skipBroken();
}

/** The current song failed: say so, stop showing it as playing and go on to the next, without wrapping round. */
function skipBroken() {
  stopClock();
  setPlaybackState('paused');
  useMusicPlayer.setState({ playing: false });
  const { queue, index } = useMusicPlayer.getState();
  const broken = queue[index];
  // An error event and a refused play() can both report the same start: one toast.
  if (broken && toastedGeneration !== generation) {
    toastedGeneration = generation;
    toast.error(t('music.error.titleCantBePlayed', { title: broken.title }));
  }
  // start() bumps the generation, so a second report about this start is dropped.
  if (index + 1 < queue.length) start(index + 1);
}

/**
 * Title, artist and cover on the lock screen, the OS media panel and headset
 * controls. The store sets the text when a track starts; the player bar adds
 * the cover once the file's own tags have been read.
 */
export function setMediaMetadata(track: QueueTrack | null, artworkUrl?: string | null) {
  const ms = mediaSession();
  if (!ms || typeof MediaMetadata === 'undefined') return;
  ms.metadata = track
    ? new MediaMetadata({
        title: track.title,
        artist: track.artist ?? '',
        artwork: artworkUrl ? [{ src: artworkUrl }] : [],
      })
    : null;
}

/** The element itself, for tests. Null until something has played. */
export function musicAudioElement(): HTMLAudioElement | null {
  return audio;
}

function play() {
  const el = element();
  useMusicPlayer.setState({ playing: true });
  setPlaybackState('playing');
  const src = el.getAttribute('src');
  const gen = generation;
  const p = el.play();
  if (p && typeof p.catch === 'function') {
    p.catch((err: unknown) => {
      const name = (err as { name?: string })?.name;
      if (name === 'AbortError') return; // a newer src replaced this one
      if (gen !== generation || el.getAttribute('src') !== src) return; // the queue has moved on
      if (name === 'NotSupportedError') { failCurrent(); return; }
      // Refused (autoplay without a gesture): show it as paused, on this song.
      stopClock();
      setPlaybackState('paused');
      useMusicPlayer.setState({ playing: false });
    });
  }
}

function pause() {
  stopClock();
  audio?.pause();
  setPlaybackState('paused');
  useMusicPlayer.setState({ playing: false });
}

function setPosition(sec: number) {
  const el = element();
  try { el.currentTime = sec; } catch { /* not seekable yet */ }
  useMusicPlayer.setState({ position: sec });
}

/** Load the queue's track at `index` from the start and play it. */
function start(index: number) {
  const { queue } = useMusicPlayer.getState();
  const track = queue[index];
  if (!track) return;
  const el = element();
  const gen = ++generation;
  resetClock(track);
  useMusicPlayer.setState({
    index,
    position: 0,
    duration: track.durationMs ? track.durationMs / 1000 : 0,
  });
  setMediaMetadata(track);
  // A start means play: shown at once, so play/pause pressed before the source lands act on this song.
  resolving = true;
  useMusicPlayer.setState({ playing: true });
  setPlaybackState('playing');
  resolveSrc(track).then(
    (src) => {
      if (gen !== generation) return; // another start or a clear() came first
      resolving = false;
      loadedGeneration = gen;
      el.src = src;
      // Paused while it resolved: load the song, but leave it paused.
      if (useMusicPlayer.getState().playing) play();
      else setPlaybackState('paused');
    },
    () => {
      if (gen !== generation) return;
      resolving = false;
      skipBroken();
    },
  );
}

/** Back to the start of the current track, counted as a new start. */
function replay() {
  const { queue, index } = useMusicPlayer.getState();
  resetClock(queue[index] ?? null);
  setPosition(0);
  play();
}

function onEnded() {
  // The previous song ending while the next one's source is on its way: the queue has already moved on.
  if (resolving) return;
  // A song shorter than 30 s counts once it has played through. A longer one
  // dragged to its end has not been listened to, so it does not.
  const el = audio;
  const length = el && Number.isFinite(el.duration) && el.duration > 0 ? el.duration : useMusicPlayer.getState().duration;
  if (!recorded && length > 0 && length * 1000 < PLAY_RECORD_MS) fireRecord();
  stopClock();
  if (useMusicPlayer.getState().repeat === 'one') { replay(); return; }
  useMusicPlayer.getState().next();
}

const EMPTY = { queue: [] as QueueTrack[], original: [] as QueueTrack[], index: 0, playing: false, position: 0, duration: 0 };

export const useMusicPlayer = create<MusicPlayerState>()((set, get) => ({
  ...EMPTY,
  shuffle: false,
  repeat: 'off',
  volume: 1,
  muted: false,

  playQueue(tracks, startIndex) {
    if (tracks.length === 0) { get().clear(); return; }
    const at = Math.min(Math.max(0, startIndex), tracks.length - 1);
    const queue = get().shuffle ? shuffleFrom(tracks, at) : tracks.slice();
    set({ original: tracks.slice(), queue });
    start(get().shuffle ? 0 : at);
  },

  toggle() {
    if (get().queue.length === 0) return;
    if (resolving) {
      // The source is still on its way: change the intent only (see `resolving`).
      const playing = !get().playing;
      if (!playing) audio?.pause(); // the old song, if it is still going
      setPlaybackState(playing ? 'playing' : 'paused');
      set({ playing });
      return;
    }
    if (get().playing) pause(); else play();
  },

  next() {
    const { queue, index, repeat } = get();
    if (queue.length === 0) return;
    if (index + 1 < queue.length) { start(index + 1); return; }
    if (repeat === 'all') { start(0); return; }
    // End of the queue: stop on the last song, back at its start.
    pause();
    setPosition(0);
  },

  prev() {
    const { queue, index, position } = get();
    if (queue.length === 0) return;
    if (position > RESTART_AFTER_SEC || index === 0) { setPosition(0); return; }
    start(index - 1);
  },

  playAt(i) {
    if (i < 0 || i >= get().queue.length) return;
    start(i);
  },

  seek(sec) {
    if (get().queue.length === 0) return;
    const max = get().duration || Number.POSITIVE_INFINITY;
    setPosition(Math.min(Math.max(0, sec), max));
  },

  setVolume(v) {
    const volume = Math.min(1, Math.max(0, Number.isFinite(v) ? v : 1));
    const el = element();
    el.volume = volume;
    el.muted = false;
    set({ volume, muted: false });
  },

  toggleMute() {
    const muted = !get().muted;
    element().muted = muted;
    set({ muted });
  },

  toggleShuffle() {
    const { shuffle, queue, original, index } = get();
    const current = queue[index];
    if (shuffle) {
      const back = current ? original.findIndex((t) => t.fileId === current.fileId) : 0;
      set({ shuffle: false, queue: original.slice(), index: Math.max(0, back) });
    } else {
      set({ shuffle: true, queue: shuffleFrom(queue, index), index: 0 });
    }
  },

  cycleRepeat() {
    const order: RepeatMode[] = ['off', 'all', 'one'];
    set({ repeat: order[(order.indexOf(get().repeat) + 1) % order.length] });
  },

  clear() {
    generation++;
    resolving = false;
    resetClock(null);
    if (audio) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
    const ms = mediaSession();
    if (ms) { ms.metadata = null; ms.playbackState = 'none'; }
    useNowPlayingTags.setState({ fileId: null, tags: {}, artworkUrl: null });
    set({ ...EMPTY });
  },
}));

onWorkspaceChange(() => {
  useMusicPlayer.getState().clear();
  // Signing out empties the keep cache in main; forget what this window last heard.
  resetKeptCache();
});

// Main holds the window reclaim while music plays (src/main/window-reclaim.ts).
useMusicPlayer.subscribe((s, prev) => {
  if (s.playing === prev.playing) return;
  try {
    window.electronAPI?.setPlayerPlaying?.(s.playing);
  } catch {
    /* no bridge (tests, a torn-down window) */
  }
});

/**
 * The current song's own tags (cover, lyrics), read once by the player bar and
 * shared with the Now playing page, which sits under the same layout. Without
 * it both would make the same ranged read of the file.
 */
interface NowPlayingTags {
  fileId: string | null;
  tags: AudioTags;
  artworkUrl: string | null;
}
export const useNowPlayingTags = create<NowPlayingTags>()(() => ({ fileId: null, tags: {}, artworkUrl: null }));
