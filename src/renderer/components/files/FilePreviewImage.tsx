// Ported from apps/web/src/components/file-preview-image.tsx - keep in sync with the web copy.
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { fileThumbUrl, fileRawUrl, type ThumbSize } from "@/lib/file-url";
import { getHeicPreviewUrl, releaseHeicPreviewUrl } from "@/lib/heic";
import { getLocalThumbUrl, releaseLocalThumbUrl } from "@/lib/local-thumb";
import { canMakeLocalThumb, mayUploadLocalThumb, localThumbMaxBytes } from "@/lib/local-thumb-rules";
import { currentBudget } from "@/lib/resource-budget";
import { isKnownThumb415, rememberThumb415 } from "@/lib/thumb-415";
import { isImage, isHeic } from "@/lib/file-type";

interface FilePreviewImageProps {
  fileId: string;
  fileName: string;
  version?: number;
  /** Extra query params, e.g. `ut=<unlock token>`. */
  query?: string;
  /** Longest edge of the thumbnail. */
  size?: ThumbSize;
  className?: string;
  alt?: string;
  /** Shown when the file isn't an image, or every preview path has failed. */
  fallback: React.ReactNode;
  /** Size of the original in bytes, when the caller knows it. */
  fileSize?: number;
  /**
   * A thumbnail made on this device may be sent to the server for other
   * devices. Only for normal workspace files the user can write to, with
   * `version` set to the file's current version; leave it off for anything
   * seen through a share. GIFs are never uploaded.
   */
  uploadThumb?: boolean;
}

/**
 * The one place a file preview image is rendered.
 *
 * Every image asks the server for a thumbnail sized to the caller (`/thumb`).
 * At grid, list and card sizes (512 px and under) that is the only network
 * path: the request carries `noraw=1` so the server answers 415 instead of
 * redirecting to the original, and a failure shows the file-type fallback.
 * A 10k-photo library must never pull 10k originals because their format is
 * one the server passes through (webp, avif, gif, svg) or is too large to
 * resize. Only the viewer sizes (1600) may still fall back to `/raw`. HEIC is
 * handled with a hybrid strategy: ask the server for a WebP thumbnail
 * (`/thumb`); when the server can't decode it (415 for photos too large for
 * the Worker's memory budget), decode in-renderer via the WASM worker pool;
 * if that fails too, show the `fallback` icon.
 *
 * A tile whose `/thumb` answers 415 (passthrough formats, and JPEG/PNG too
 * large for the server to resize, i.e. most phone photos) is made on this
 * device instead: a worker fetches `/raw`, decodes it straight to tile size
 * and keeps only a WebP (see lib/local-thumb.ts). An `<img>` cannot see the
 * status, so the first failed tile load is probed once with fetch. SVG and
 * originals over the budget's byte cap (200 MB, less on a small machine or
 * under memory pressure) keep the fallback.
 *
 * This wrapper picks a `key` from the file identity so React fully remounts
 * the inner component whenever it's pointed at a different file/version/query/
 * size (e.g. next/prev navigation in the viewer), resetting failure state.
 */
/** Pause before the one thumbnail retry, long enough for a transient 5xx to clear. */
export const THUMB_RETRY_MS = 700;

/** Largest size that counts as a grid, list or card thumbnail. */
const TILE_MAX: ThumbSize = 512;

export function FilePreviewImage(props: FilePreviewImageProps) {
  const resetKey = `${props.fileId}:${props.version ?? 0}:${props.query ?? ""}:${props.size ?? 256}`;
  return <FilePreviewImageForFile key={resetKey} {...props} />;
}

function FilePreviewImageForFile({
  fileId,
  fileName,
  version,
  query,
  size = 256,
  className,
  alt = "",
  fallback,
  fileSize,
  uploadThumb = false,
}: FilePreviewImageProps) {
  // `failed` = every path exhausted → show the fallback icon.
  const [failed, setFailed] = useState(false);
  // `serverFailed` = the server couldn't make a thumbnail (e.g. 415 for a photo
  // too large to decode in a Worker) → decode it in the renderer instead.
  const [serverFailed, setServerFailed] = useState(false);
  // `thumbFailed` = the server thumbnail didn't load for a non-HEIC image →
  // fall back to the raw original for this file.
  const [thumbFailed, setThumbFailed] = useState(false);
  // The first `/thumb` request for a file generates the thumbnail, and under
  // load (a search page asking for 70 at once) the Worker occasionally answers
  // a transient 5xx. One short-delayed retry turns a blank tile into the
  // thumbnail instead of falling straight through to a multi-megabyte `/raw`
  // download or an in-renderer HEIC decode. `retry=1` only makes the URL new.
  const [thumbAttempt, setThumbAttempt] = useState(0);
  // `localThumb` = the server answered 415 for a tile → make it on this device.
  // A tile already known to answer 415 (this session) starts there, instead of
  // spending a failed <img> and a status probe on every remount.
  const tile = size <= TILE_MAX;
  const probeOnError = tile && size >= 256 && !isHeic(fileName) && canMakeLocalThumb(fileName, fileSize, localThumbMaxBytes(currentBudget()));
  const [localThumb, setLocalThumb] = useState(() => probeOnError && isKnownThumb415(fileId, version, size));
  const retryTimer = useRef<number | null>(null);
  const unmounted = useRef(false);
  useEffect(() => () => {
    unmounted.current = true;
    if (retryTimer.current != null) clearTimeout(retryTimer.current);
  }, []);
  const thumbQuery = [query, tile ? "noraw=1" : null, thumbAttempt ? `retry=${thumbAttempt}` : null].filter(Boolean).join("&") || undefined;
  const scheduleRetry = () => {
    retryTimer.current = window.setTimeout(() => setThumbAttempt(1), THUMB_RETRY_MS);
  };
  const onThumbError = (giveUp: () => void) => {
    if (thumbAttempt === 0) {
      scheduleRetry();
      return;
    }
    giveUp();
  };
  // A tile the server may have refused with 415: ask once with fetch, since
  // an <img> error carries no status. 415 → local thumbnail; a transient
  // failure → the usual one retry; any other refusal → the fallback.
  const onTileError = () => {
    if (thumbAttempt !== 0) {
      setFailed(true);
      return;
    }
    const url = fileThumbUrl({ fileId, version, query: thumbQuery, size });
    void probeThumbStatus(url).then((status) => {
      if (unmounted.current) return;
      if (status === 415) {
        rememberThumb415(fileId, version, size);
        setLocalThumb(true);
      }
      else if (status === null || status >= 500) scheduleRetry();
      else if (status < 300) setThumbAttempt(1);
      else setFailed(true);
    });
  };

  if (!isImage(fileName) || failed) return <>{fallback}</>;

  if (isHeic(fileName)) {
    if (!serverFailed) {
      return (
        <img
          src={fileThumbUrl({ fileId, version, query: thumbQuery, size })}
          alt={alt}
          className={className}
          loading="lazy"
          decoding="async"
          onError={() => onThumbError(() => setServerFailed(true))}
        />
      );
    }
    return (
      <DecodedPreview
        acquire={getHeicPreviewUrl}
        release={releaseHeicPreviewUrl}
        request={{ fileId, version, query, maxDim: size }}
        className={className}
        alt={alt}
        onFail={() => setFailed(true)}
      />
    );
  }

  if (localThumb) {
    return (
      <DecodedPreview
        acquire={getLocalThumbUrl}
        release={releaseLocalThumbUrl}
        request={{ fileId, version, query, size, upload: uploadThumb && mayUploadLocalThumb(fileName) }}
        className={className}
        alt={alt}
        onFail={() => setFailed(true)}
      />
    );
  }

  // Every other image format: request a server-generated thumbnail sized to the
  // caller's `size` - a 28px table row or a grid tile shouldn't download and
  // decode the full-resolution original. A tile shows its fallback when the
  // thumbnail fails (unless it can be made locally, above); only the viewer
  // falls back to the raw original.
  if (!thumbFailed) {
    return (
      <img
        src={fileThumbUrl({ fileId, version, query: thumbQuery, size })}
        alt={alt}
        className={className}
        loading="lazy"
        decoding="async"
        onError={() => (probeOnError ? onTileError() : onThumbError(() => (tile ? setFailed(true) : setThumbFailed(true))))}
      />
    );
  }
  return (
    <img
      src={fileRawUrl({ fileId, version, query })}
      alt={alt}
      className={className}
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}

/**
 * Fetches the thumbnail URL once to read its status (an `<img>` error has
 * none). Resolves to the HTTP status, or null when no response came back.
 */
async function probeThumbStatus(url: string): Promise<number | null> {
  try {
    const res = await fetch(url, { credentials: "include" });
    // The body is a few bytes of JSON on 415; never read a 200 image here.
    void res.body?.cancel().catch(() => {});
    return res.status;
  } catch {
    return null;
  }
}

/**
 * A preview the renderer decodes itself: HEIC through the WASM pool, or a
 * tile the server refused with 415 through the local-thumbnail pool. Both
 * hand back an object URL owned by their cache. Gated on an
 * IntersectionObserver so a big grid only decodes what's actually visible
 * (an object URL can't use `loading="lazy"`).
 */
function DecodedPreview<R extends { fileId: string; version?: number; query?: string }>({
  acquire,
  release,
  request,
  className,
  alt,
  onFail,
}: {
  acquire: (req: R) => Promise<string>;
  release: (req: R) => void;
  request: R;
  className?: string;
  alt: string;
  onFail: () => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [visible, setVisible] = useState(false);

  // `onFail` is a fresh closure every render; useEffectEvent gives the decode
  // effect a stable function that always sees the latest one, so it doesn't need
  // to be a dependency and doesn't re-trigger the decode on every re-render.
  const handleFail = useEffectEvent(() => {
    onFail();
  });
  const doAcquire = useEffectEvent((req: R) => acquire(req));
  const doRelease = useEffectEvent((req: R) => release(req));

  useEffect(() => {
    const host = hostRef.current;
    if (!host || visible) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px" },
    );
    observer.observe(host);
    return () => observer.disconnect();
  }, [visible]);

  // The request object is rebuilt every render; its identity is the key.
  const reqKey = JSON.stringify(request);
  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    const req = JSON.parse(reqKey) as R;

    // `acquire` takes a live refcount on the cache entry; the cleanup below
    // releases it. This pairs exactly one acquire with one release per effect
    // run (the early `return` above skips both), so the cache knows when no
    // component is displaying this URL and can safely revoke it, or cancel
    // a decode nobody waits for any more.
    doAcquire(req)
      .then((decoded) => {
        if (!cancelled) setUrl(decoded);
      })
      .catch(() => {
        if (!cancelled) handleFail();
      });

    return () => {
      cancelled = true;
      doRelease(req);
    };
  }, [visible, reqKey]);

  // NB: the object URL is owned and revoked by the cache's LRU - never revoke
  // it here (other mounted components may still be showing it). We only
  // release our refcount on unmount so the cache can revoke it once the last
  // displaying component is gone.
  // The placeholder pulses only once the tile is near the viewport: a grid's
  // worth of off-screen placeholders each running an animation is paint work
  // nobody sees.
  if (!url) {
    return <div ref={hostRef} className={`${className ?? ""} ${visible ? "animate-pulse " : ""}bg-[var(--color-bg-tertiary)]`} />;
  }

  return <img src={url} alt={alt} className={className} decoding="async" />;
}
