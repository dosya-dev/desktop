import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { mountDosyaPlayer, type DosyaPlayer, type PlayerOptions } from './player';
import { findSidecarCaptions, loadCaptionTracks, revokeCaptionTracks, type CaptionTrack, type SidecarFile } from './captions';

export interface DosyaVideoHandle {
  currentTimeMs(): number;
  seekMs(ms: number): void;
  pause(): void;
}

export interface DosyaVideoProps extends Omit<PlayerOptions, 'src'> {
  /** `${fileId}:${version ?? 'current'}`. A change destroys and re-mounts the player. */
  identity: string;
  /** Read only when a player mounts. A new src with the same identity is ignored. */
  src: string;
  className?: string;
}

export const DosyaVideo = forwardRef<DosyaVideoHandle, DosyaVideoProps>(function DosyaVideo(props, ref) {
  const { identity, className } = props;
  const hostRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<DosyaPlayer | null>(null);
  // Latest props, read by the mount effect and by callbacks without re-mounting.
  const latest = useRef(props);
  latest.current = props;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const p = latest.current;
    const player = mountDosyaPlayer(host, {
      src: p.src,
      title: p.title,
      autoplay: p.autoplay,
      preload: p.preload,
      compact: p.compact,
      keys: p.keys,
      downloadUrl: p.downloadUrl,
      onDownloadClick: p.onDownloadClick ? () => latest.current.onDownloadClick?.() : undefined,
      failureText: p.failureText,
      markers: p.markers,
      report: p.report,
      reducedMotion: p.reducedMotion,
      labels: p.labels,
      tracks: p.tracks,
      onMarkerSelect: (id) => latest.current.onMarkerSelect?.(id),
      onDuration: (s) => latest.current.onDuration?.(s),
      onFailed: () => latest.current.onFailed?.(),
      explainFailure: p.explainFailure ? () => latest.current.explainFailure?.() ?? Promise.resolve(null) : undefined,
    });
    playerRef.current = player;
    return () => {
      player.destroy();
      playerRef.current = null;
    };
  }, [identity]);

  const { markers, title, report, tracks } = props;
  useEffect(() => {
    playerRef.current?.update({ markers, title, report });
  }, [markers, title, report]);
  // Hosts usually find captions after the player has mounted.
  useEffect(() => {
    playerRef.current?.update({ tracks: tracks ?? [] });
  }, [tracks]);

  useImperativeHandle(
    ref,
    () => ({
      currentTimeMs: () => playerRef.current?.currentTimeMs() ?? 0,
      seekMs: (ms) => playerRef.current?.seekMs(ms),
      pause: () => playerRef.current?.pause(),
    }),
    [],
  );

  return <div ref={hostRef} className={className} />;
});

const NO_TRACKS: CaptionTrack[] = [];

/**
 * Subtitle tracks for `video` from caption files beside it in `files` (the
 * folder listing the host already has): `name.vtt`, `name.srt`, and
 * language-tagged `name.en.vtt` / `name.tr.srt`, the UI language first.
 * `readText` fetches a file's text through the host's authenticated path.
 * Each track is an object URL, revoked when the video changes or closes.
 */
export function useSidecarCaptions<F extends SidecarFile>(
  video: SidecarFile,
  files: readonly F[],
  uiLang: string,
  readText: (file: F, signal: AbortSignal) => Promise<string>,
): CaptionTrack[] {
  const read = useRef(readText);
  useEffect(() => { read.current = readText; });
  const candidates = useMemo(() => findSidecarCaptions(video, files, uiLang), [video.id, video.name, files, uiLang]); // eslint-disable-line react-hooks/exhaustive-deps
  // Only a different set of files (or language) reloads; a re-render with an equal listing does not.
  const key = `${video.id}|${uiLang}|${candidates.map((c) => c.file.id).join(',')}`;
  const [loaded, setLoaded] = useState<{ key: string; tracks: CaptionTrack[] }>({ key: '', tracks: NO_TRACKS });

  useEffect(() => {
    if (!candidates.length) return;
    const ctrl = new AbortController();
    let made: CaptionTrack[] = [];
    loadCaptionTracks(candidates, uiLang, (f, signal) => read.current(f, signal), ctrl.signal).then((tracks) => {
      if (ctrl.signal.aborted) { revokeCaptionTracks(tracks); return; }
      made = tracks;
      setLoaded({ key, tracks });
    }, () => {});
    return () => {
      ctrl.abort();
      revokeCaptionTracks(made);
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  return loaded.key === key ? loaded.tracks : NO_TRACKS;
}
