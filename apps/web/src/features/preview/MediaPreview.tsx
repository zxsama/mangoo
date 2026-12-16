import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { openVideoSource } from "../../core/videoPlaybackSession";
import { flushSync } from "react-dom";
import type { MediaRecord, ThumbnailResponse } from "@mangoo/core-client";
import {
  mediaContentSignature,
  mediaPreviewKind,
  mediaPreviewContentSignature,
  mediaThumbnailContentSignature,
  isThumbnailUnavailable,
  preloadImageObjectUrl,
  previewPlaceholderDataUrl,
  readCachedThumbnailObjectUrl,
  requestOriginalPreviewBlob,
  requestThumbnailBlob,
  thumbnailObjectUrlCacheKey
} from "../../core/mediaResources";
import { FileFormatArtwork } from "../media-grid/FileFormatArtwork";
import { PreviewCanvas } from "./PreviewCanvas";
import { selectPreviewRenderLane } from "./previewRenderLane";
import { resolveVideoPreviewNaturalSize } from "./videoPreviewSizing";

const STALE_PREVIEW_OBJECT_URL_REVOKE_DELAY_MS = 8000;

type PreviewNaturalSize = {
  naturalHeight: number;
  naturalWidth: number;
};

type PendingBufferedPreview = {
  frameStyle?: CSSProperties;
  naturalSize: PreviewNaturalSize | null;
  src: string;
};

export function MediaPreview({
  media,
  onLoadingChange,
  onMediaReady,
  onNaturalSize,
  onVideoElementChange,
  preferOriginalWhilePending = false,
  zoomedBeyondFit = false,
  preserveNaturalFrame,
  source = "thumbnail",
  stableFrame = false,
  thumbnail
}: {
  media: MediaRecord;
  onLoadingChange?: (loading: boolean) => void;
  onMediaReady?: () => void;
  onNaturalSize?: (size: { naturalHeight: number; naturalWidth: number }) => void;
  onVideoElementChange?: (element: HTMLVideoElement | null) => void;
  preferOriginalWhilePending?: boolean;
  /** True once the user zooms past fit; drives the sharpening upgrade. */
  zoomedBeyondFit?: boolean;
  preserveNaturalFrame?: boolean;
  source?: "thumbnail" | "original";
  stableFrame?: boolean;
  thumbnail?: ThumbnailResponse;
}) {
  const previewKind = mediaPreviewKind(media);
  const canUseOriginal = previewKind !== "static-thumbnail" || !isThumbnailUnavailable(media);
  const viewportLongPx = usePreviewViewportLongPx();
  const previewPlaceholderUrl = previewPlaceholderDataUrl(media);
  const stableFrameStyle = stableFrame ? previewStableFrameStyle(media) : undefined;
  const shouldPreserveNaturalFrame =
    preserveNaturalFrame ?? (source === "original" && stableFrame);
  const originalVersionKey = mediaPreviewContentSignature(media);
  const hasLiveReadyThumbnail = thumbnail?.state === "ready" && thumbnail.updatedAt !== null;
  const shouldUseOriginalWhilePending =
    source === "thumbnail" &&
    preferOriginalWhilePending &&
    previewKind === "original-image" &&
    thumbnail?.state !== "failed" &&
    thumbnail?.state !== "skipped_small" &&
    thumbnail?.state !== "unavailable" &&
    !hasLiveReadyThumbnail;
  const fallbackThumbnail = useThumbnailFallbackUrl(
    source === "original" && hasLiveReadyThumbnail ? media.id : null,
    mediaContentSignature(media),
    media.customThumbnailVersion ?? media.contentVersion,
    hasLiveReadyThumbnail ? thumbnail.updatedAt : null
  );
  const fallbackUrl = fallbackThumbnail ?? previewPlaceholderUrl;
  const hasRowReadyThumbnail = media.thumbnailState === "ready";
  const hasCachedThumbnail = readCachedThumbnailObjectUrl(thumbnailObjectUrlCacheKey(media.id, mediaThumbnailContentSignature(media), null)) !== null;
  const canLoadThumbnail = hasLiveReadyThumbnail || hasRowReadyThumbnail || hasCachedThumbnail;
  const showsStaticFallback = !canUseOriginal && !canLoadThumbnail;
  useEffect(() => {
    if (!showsStaticFallback) return;
    onLoadingChange?.(false);
    onMediaReady?.();
    onVideoElementChange?.(null);
  }, [showsStaticFallback, media.id, onLoadingChange, onMediaReady, onVideoElementChange]);

  // Gate on the LITERAL `source` prop, not on `shouldUseOriginalWhilePending`.
  // The inspector panel (PreviewPanel.tsx) renders source="thumbnail" with
  // preferOriginalWhilePending, and routing that small sidebar surface into the
  // bitmap pool would spend the preview budget on thumbnails.
  if (
    source === "original" &&
    canUseOriginal &&
    selectPreviewRenderLane({ source, kind: media.kind, ext: media.ext, presentation: media.presentation }) === "canvas"
  ) {
    return (
      <PreviewCanvas
        alt={media.name}
        frameStyle={stableFrameStyle}
        media={media}
        onLoadingChange={onLoadingChange}
        onMediaReady={onMediaReady}
        onNaturalSize={onNaturalSize}
        zoomedBeyondFit={zoomedBeyondFit}
        viewportLongPx={viewportLongPx}
      />
    );
  }

  if (source === "original" && previewKind === "original-video") {
    return <PreviewVideo key={originalVersionKey} media={media} poster={fallbackUrl} frameStyle={stableFrameStyle}
      onLoadingChange={onLoadingChange} onMediaReady={onMediaReady} onNaturalSize={onNaturalSize}
      onVideoElementChange={onVideoElementChange} />;
  }

  if ((source === "original" && canUseOriginal) || shouldUseOriginalWhilePending) {
    return (
      <ReadyPreviewMedia
        alt={media.name}
        fallbackUrl={fallbackUrl}
        frameStyle={stableFrameStyle}
        media={media}
        onLoadingChange={onLoadingChange}
        onMediaReady={onMediaReady}
        onNaturalSize={onNaturalSize}
        preserveNaturalFrame={shouldPreserveNaturalFrame}
        source="original"
        versionKey={originalVersionKey}
      />
    );
  }

  if (canLoadThumbnail) {
    return (
      <ReadyPreviewMedia
        alt={media.name}
        fallbackUrl={previewPlaceholderUrl}
        media={media}
        onLoadingChange={onLoadingChange}
        onMediaReady={onMediaReady}
        preserveNaturalFrame={false}
        source="thumbnail"
        versionKey={hasLiveReadyThumbnail ? thumbnail.updatedAt : null}
      />
    );
  }

  if (previewPlaceholderUrl) {
    return <PreviewFallbackImage alt={media.name} frameStyle={stableFrameStyle} src={previewPlaceholderUrl} state="pending" />;
  }
  return <div className="preview-placeholder file-fallback" style={stableFrameStyle}><FileFormatArtwork file={media} /></div>;

}

function schedulePreviewObjectUrlRevoke(objectUrl: string): void {
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), STALE_PREVIEW_OBJECT_URL_REVOKE_DELAY_MS);
}

function useThumbnailFallbackUrl(
  fileId: number | null,
  mediaSignature: string,
  contentVersion: string | undefined,
  versionKey: number | null
): string | null {
  const cacheKey =
    fileId === null ? null : thumbnailObjectUrlCacheKey(fileId, mediaSignature, versionKey);
  const [fallbackThumbnail, setFallbackThumbnail] = useState<string | null>(() =>
    cacheKey ? readCachedThumbnailObjectUrl(cacheKey) : null
  );

  useEffect(() => {
    if (fileId === null || cacheKey === null) {
      setFallbackThumbnail(null);
      return undefined;
    }

    const cachedObjectUrl = readCachedThumbnailObjectUrl(cacheKey);
    if (cachedObjectUrl) {
      setFallbackThumbnail(cachedObjectUrl);
      return undefined;
    }

    let revoked = false;
    let objectUrl: string | null = null;
    const controller = new AbortController();
    setFallbackThumbnail(null);

    requestThumbnailBlob(fileId, versionKey, {
      contentVersion,
      requestPriority: "interactive",
      resourcePriority: "preview",
      signal: controller.signal
    })
      .then((blob) => {
        if (revoked) return;
        objectUrl = URL.createObjectURL(blob);
        setFallbackThumbnail(objectUrl);
      })
      .catch(() => {
        if (!revoked) setFallbackThumbnail(null);
      });

    return () => {
      revoked = true;
      controller.abort();
      if (objectUrl) schedulePreviewObjectUrlRevoke(objectUrl);
    };
  }, [cacheKey, contentVersion, fileId, versionKey]);

  return fallbackThumbnail;
}

function PreviewFallbackImage({
  alt,
  frameStyle,
  src,
  state
}: {
  alt: string;
  frameStyle?: CSSProperties;
  src: string;
  state: "pending" | "skipped";
}) {
  return (
    <div
      className={`preview-placeholder ${state} preview-placeholder-image`}
      data-preview-placeholder="preview"
      style={frameStyle}
    >
      <img alt={alt} className="preview-image preview-fallback-image" src={src} />
    </div>
  );
}

function PreviewVideo({ media, poster, frameStyle, onLoadingChange, onMediaReady, onNaturalSize, onVideoElementChange }: {
  media: MediaRecord;
  poster: string | null;
  frameStyle?: CSSProperties;
  onLoadingChange?: (loading: boolean) => void;
  onMediaReady?: () => void;
  onNaturalSize?: (size: PreviewNaturalSize) => void;
  onVideoElementChange?: (element: HTMLVideoElement | null) => void;
}) {
  const [src, setSrc] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [style, setStyle] = useState<CSSProperties>();
  const video = useRef<HTMLVideoElement | null>(null);
  const playback = useRef<ReturnType<typeof openVideoSource> | null>(null);
  const resume = useRef<{ time: number; paused: boolean; muted: boolean; volume: number } | null>(null);
  const callbacks = useRef({ onLoadingChange, onMediaReady });
  callbacks.current = { onLoadingChange, onMediaReady };
  const attach = useCallback((element: HTMLVideoElement | null) => {
    const old = video.current;
    if (old && old !== element) {
      old.pause();
      old.removeAttribute("src");
      old.load();
    }
    video.current = element;
    onVideoElementChange?.(element);
  }, [onVideoElementChange]);

  useEffect(() => {
    const controller = new AbortController();
    callbacks.current.onLoadingChange?.(true);
    playback.current = openVideoSource({ id: media.id, ext: media.ext }, "preview", controller.signal,
      () => video.current, url => {
        const previous = video.current;
        if (previous && !previous.error && previous.readyState > 0) {
          resume.current = { time: previous.currentTime, muted: previous.muted, paused: previous.paused, volume: previous.volume };
        }
        setSrc(url);
      }, () => {
        controller.abort();
        setFailed(true);
        callbacks.current.onLoadingChange?.(false);
        callbacks.current.onMediaReady?.();
      });
    return () => controller.abort();
  }, [media.id, media.ext]);

  if (failed) {
    return <div className="preview-placeholder failed" role="status" style={frameStyle}>
      <FileFormatArtwork file={media} />
      <span>视频无法解码，请检查文件及 FFmpeg，或用系统应用打开。</span>
    </div>;
  }
  if (!src) return poster
    ? <PreviewFallbackImage alt={media.name} frameStyle={frameStyle} src={poster} state="pending" />
    : <div className="preview-placeholder file-fallback" style={frameStyle}><FileFormatArtwork file={media} /></div>;
  return (
    <div className="preview-placeholder ready" data-preview-source="original" style={style ?? frameStyle}>
      <video
        aria-label={media.name}
        className="preview-image preview-video"
        data-preview-media-id={media.id}
        key={src}
        onError={() => playback.current?.error()}
        onLoadedMetadata={event => {
          if (!playback.current?.metadata()) return;
          const element = event.currentTarget;
          const restore = resume.current;
          if (restore) {
            resume.current = null;
            element.currentTime = restore.time;
            element.volume = restore.volume;
            element.muted = restore.muted;
            if (restore.paused) element.pause();
          }
          const size = resolveVideoPreviewNaturalSize(element, media.width && media.height
            ? { naturalHeight: media.height, naturalWidth: media.width } : null);
          if (size) {
            onNaturalSize?.(size);
            setStyle(naturalFrameStyleForSize(size));
          }
          onLoadingChange?.(false);
          onMediaReady?.();
        }}
        playsInline
        poster={poster ?? undefined}
        preload="auto"
        ref={attach}
        src={src}
      />
    </div>
  );
}

function ReadyPreviewMedia({
  alt,
  fallbackUrl,
  frameStyle,
  media,
  onLoadingChange,
  onMediaReady,
  onNaturalSize,
  preserveNaturalFrame,
  source,
  versionKey
}: {
  alt: string;
  fallbackUrl: string | null;
  frameStyle?: CSSProperties;
  media: MediaRecord;
  onLoadingChange?: (loading: boolean) => void;
  onMediaReady?: () => void;
  onNaturalSize?: (size: { naturalHeight: number; naturalWidth: number }) => void;
  preserveNaturalFrame: boolean;
  source: "thumbnail" | "original";
  versionKey?: number | string | null;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const [pendingPreview, setPendingPreview] = useState<PendingBufferedPreview | null>(null);
  const [error, setError] = useState(false);
  const [containedMediaStyle, setContainedMediaStyle] = useState<CSSProperties | undefined>(undefined);
  const [naturalFrameStyle, setNaturalFrameStyle] = useState<CSSProperties | undefined>(undefined);
  const objectUrlRef = useRef<string | null>(null);
  const pendingObjectUrlRef = useRef<string | null>(null);
  const shouldUseBufferedSwap = source === "original" && preserveNaturalFrame;
  const contentVersion = source === "original" ? media.contentVersion : media.customThumbnailVersion ?? media.contentVersion;

  useEffect(() => {
    return () => {
      if (pendingObjectUrlRef.current) {
        schedulePreviewObjectUrlRevoke(pendingObjectUrlRef.current);
        pendingObjectUrlRef.current = null;
      }
      if (objectUrlRef.current) {
        schedulePreviewObjectUrlRevoke(objectUrlRef.current);
        objectUrlRef.current = null;
      }
    };
  }, []);

  const commitBufferedPreview = (preview: PendingBufferedPreview, size: PreviewNaturalSize) => {
    if (pendingObjectUrlRef.current !== preview.src) {
      return;
    }
    const previousObjectUrl = objectUrlRef.current;
    flushSync(() => {
      objectUrlRef.current = preview.src;
      pendingObjectUrlRef.current = null;
      setContainedMediaStyle(undefined);
      setNaturalFrameStyle(naturalFrameStyleForSize(size));
      setSrc(preview.src);
      setPendingPreview(null);
      setError(false);
      onNaturalSize?.(size);
      onLoadingChange?.(false);
      onMediaReady?.();
    });
    if (previousObjectUrl && previousObjectUrl !== preview.src) {
      schedulePreviewObjectUrlRevoke(previousObjectUrl);
    }
  };

  useEffect(() => {
    let revoked = false;
    let objectUrl: string | null = null;
    onLoadingChange?.(true);
    setError(false);
    if (shouldUseBufferedSwap) {
      setPendingPreview(null);
    }
    const initialNaturalSize =
      source === "original" &&
      preserveNaturalFrame &&
      media.width &&
      media.height &&
      media.width > 0 &&
      media.height > 0
        ? { naturalHeight: media.height, naturalWidth: media.width }
        : null;

    const controller = new AbortController();
    const request = source === "original"
      ? requestOriginalPreviewBlob(media, {
          requestPriority: "interactive",
          resourcePriority: "preview",
          signal: controller.signal
        })
      : requestThumbnailBlob(media.id, typeof versionKey === "number" ? versionKey : null, {
          contentVersion,
          requestPriority: "interactive",
          resourcePriority: "preview",
          signal: controller.signal
        });
    request
      .then((blob) => {
        objectUrl = URL.createObjectURL(blob);
        if (revoked) {
          URL.revokeObjectURL(objectUrl);
          return;
        }
        const nextObjectUrl = objectUrl;

        if (shouldUseBufferedSwap) {
          pendingObjectUrlRef.current = nextObjectUrl;
          setPendingPreview({
            frameStyle: initialNaturalSize ? naturalFrameStyleForSize(initialNaturalSize) : undefined,
            naturalSize: initialNaturalSize,
            src: nextObjectUrl
          });
          return;
        }

        if (initialNaturalSize) {
          onNaturalSize?.(initialNaturalSize);
          setContainedMediaStyle(undefined);
          setNaturalFrameStyle({
            height: `${initialNaturalSize.naturalHeight}px`,
            width: `${initialNaturalSize.naturalWidth}px`
          });
        } else if (source !== "original" || !preserveNaturalFrame) {
          setNaturalFrameStyle(undefined);
          setContainedMediaStyle(undefined);
        }
        const previousObjectUrl = objectUrlRef.current;
        objectUrlRef.current = nextObjectUrl;
        setSrc(nextObjectUrl);
        onLoadingChange?.(false);
        if (previousObjectUrl) schedulePreviewObjectUrlRevoke(previousObjectUrl);
        void preloadImageObjectUrl(nextObjectUrl)
          .then((naturalSize) => {
            if (revoked || objectUrlRef.current !== nextObjectUrl) {
              return;
            }
            if (source === "original" && preserveNaturalFrame) {
              onNaturalSize?.(naturalSize);
              setContainedMediaStyle(undefined);
              setNaturalFrameStyle({
                height: `${naturalSize.naturalHeight}px`,
                width: `${naturalSize.naturalWidth}px`
              });
            } else if (!preserveNaturalFrame) {
              setNaturalFrameStyle(undefined);
              setContainedMediaStyle(containedPreviewMediaStyle(naturalSize));
            }
          })
          .catch(() => undefined);
      })
      .catch(() => {
        if (objectUrl && objectUrlRef.current !== objectUrl) {
          schedulePreviewObjectUrlRevoke(objectUrl);
          objectUrl = null;
        }
        if (!revoked && !controller.signal.aborted) {
          setError(true);
          onLoadingChange?.(false);
          onMediaReady?.();
        }
      });

    return () => {
      revoked = true;
      controller.abort();
      if (objectUrl && objectUrlRef.current !== objectUrl) {
        if (pendingObjectUrlRef.current === objectUrl) {
          pendingObjectUrlRef.current = null;
        }
        schedulePreviewObjectUrlRevoke(objectUrl);
      }
    };
  }, [
    contentVersion,
    media.height,
    media.id,
    media.width,
    onLoadingChange,
    onNaturalSize,
    preserveNaturalFrame,
    shouldUseBufferedSwap,
    source,
    versionKey
  ]);

  const effectiveFrameStyle = shouldUseBufferedSwap
    ? naturalFrameStyle ?? frameStyle
    : frameStyle ?? naturalFrameStyle;
  const pendingImage = pendingPreview ? (
    <img
      alt=""
      aria-hidden="true"
      className="preview-image preview-image-pending"
      decoding="async"
      key={pendingPreview.src}
      onError={() => {
        if (pendingObjectUrlRef.current !== pendingPreview.src) {
          return;
        }
        pendingObjectUrlRef.current = null;
        setPendingPreview(null);
        setError(true);
        onLoadingChange?.(false);
        onMediaReady?.();
        schedulePreviewObjectUrlRevoke(pendingPreview.src);
      }}
      onLoad={(event) => {
        const image = event.currentTarget;
        const naturalSize =
          image.naturalWidth > 0 && image.naturalHeight > 0
            ? {
                naturalHeight: image.naturalHeight,
                naturalWidth: image.naturalWidth
              }
            : pendingPreview.naturalSize;
        if (naturalSize) {
          decodePendingPreviewImage(image)
            .then(() => {
              commitBufferedPreview(pendingPreview, naturalSize);
            })
            .catch(() => {
              commitBufferedPreview(pendingPreview, naturalSize);
            });
        }
      }}
      src={pendingPreview.src}
      style={pendingPreview.frameStyle}
    />
  ) : null;

  if (error) {
    return (
      <>
        <div className="preview-placeholder failed" style={effectiveFrameStyle}>
          <FileFormatArtwork file={media} />
        </div>
        {pendingImage}
      </>
    );
  }

  if (!src) {
    if (fallbackUrl) {
      return (
        <>
          <PreviewFallbackImage alt={alt} frameStyle={effectiveFrameStyle} src={fallbackUrl} state="pending" />
          {pendingImage}
        </>
      );
    }
    return (
      <>
        <div className="preview-placeholder file-fallback" style={effectiveFrameStyle}><FileFormatArtwork file={media} /></div>
        {pendingImage}
      </>
    );
  }

  return (
    <>
      <div
        className="preview-placeholder ready"
        data-preview-source={source}
        key={src}
        style={effectiveFrameStyle}
      >
        <img
          alt={alt}
          className="preview-image"
          decoding="async"
          key={src}
          onLoad={(event) => {
            const image = event.currentTarget;
            const naturalSize = {
              naturalHeight: image.naturalHeight,
              naturalWidth: image.naturalWidth
            };
            if (source === "original" && preserveNaturalFrame) {
              onNaturalSize?.(naturalSize);
              setContainedMediaStyle(undefined);
              setNaturalFrameStyle({
                height: `${naturalSize.naturalHeight}px`,
                width: `${naturalSize.naturalWidth}px`
              });
            } else if (!preserveNaturalFrame) {
              setNaturalFrameStyle(undefined);
              setContainedMediaStyle(containedPreviewMediaStyle(naturalSize));
            }
            onMediaReady?.();
          }}
          onError={() => {
            setError(true);
            onLoadingChange?.(false);
            onMediaReady?.();
          }}
          src={src}
          style={containedMediaStyle}
        />
      </div>
      {pendingImage}
    </>
  );
}

function containedPreviewMediaStyle(size: {
  naturalHeight: number;
  naturalWidth: number;
}): CSSProperties {
  return {
    height: "auto",
    maxHeight: "100cqh",
    maxWidth: "100cqw",
    width: "auto"
  };
}

function naturalFrameStyleForSize(size: PreviewNaturalSize): CSSProperties {
  return {
    height: `${size.naturalHeight}px`,
    width: `${size.naturalWidth}px`
  };
}

function decodePendingPreviewImage(image: HTMLImageElement): Promise<void> {
  if (typeof image.decode !== "function") {
    return Promise.resolve();
  }
  return image.decode().catch(() => undefined);
}

// Longest side of the window in device pixels, which is what the fit-long-edge
// preview fills. Core turns this into a tier choice; 0 means "unknown", which
// Core reads as "send the original bytes verbatim". Exported because the
// neighbour-prefetch effect in App.tsx must ask for the same tier.
export function previewViewportLongPx(): number {
  if (typeof window === "undefined") {
    return 0;
  }
  const longest = Math.max(window.innerWidth, window.innerHeight);
  // Quantised to a step so ordinary resize jitter does not invalidate every
  // pooled frame. The tier boundaries are hundreds of pixels apart, so this
  // costs nothing in tier accuracy and keeps the value stable enough to use as
  // a React dependency and as a cache-warmth key.
  const raw = longest * (window.devicePixelRatio || 1);
  return Math.max(1, Math.ceil(raw / VIEWPORT_QUANTUM_PX) * VIEWPORT_QUANTUM_PX);
}

const VIEWPORT_QUANTUM_PX = 128;

/**
 * The preview viewport, RECOMPUTED ON RESIZE.
 *
 * It used to be read once per render with no resize subscription, so maximizing
 * the window left both the canvas and the prefetch effect asking for the tier
 * that suited the old size — and because the prefetch short-circuit treated any
 * pooled frame as warm, that never healed for the rest of the session.
 */
export function usePreviewViewportLongPx(): number {
  const [value, setValue] = useState(() => previewViewportLongPx());
  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const onResize = () => setValue(previewViewportLongPx());
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return value;
}

function previewStableFrameStyle(media: MediaRecord): CSSProperties | undefined {
  if (!media.width || !media.height || media.width <= 0 || media.height <= 0) {
    return undefined;
  }
  return naturalFrameStyleForSize({
    naturalHeight: media.height,
    naturalWidth: media.width
  });
}
