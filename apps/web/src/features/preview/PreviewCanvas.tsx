import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";

import type { MediaRecord } from "@mangoo/core-client";

import {
  mediaFileContentSignature,
  mediaThumbnailContentSignature,
  previewPlaceholderDataUrl,
  readCachedThumbnailObjectUrl,
  thumbnailObjectUrlCacheKey
} from "../../core/mediaResources";
import {
  isEmptyMediaFile,
  PreviewFailureNotice,
  type PreviewFailureReason
} from "./PreviewFailureNotice";

import { isDetachedBitmap, type PoolableBitmap } from "./previewBitmapPool";
import {
  pinPreviewBitmapKey,
  previewBitmapPool,
  readAnyPooledPreviewFrame,
  requestPreviewBitmap,
  unpinPreviewBitmapKey
} from "./previewBitmapSource";
import { resampleBitmapToCanvas, type GpuResampleFilter } from "./previewImageResampler";
import { canvasPaintTarget } from "./previewRenderLane";
import {
  DEFAULT_PREVIEW_RENDER_FILTER,
  isGpuResampledFilter,
  resolveGpuResampledBackingSize,
  shouldRequestOriginalForRenderFilter,
  type PreviewRenderFilter
} from "./previewRenderSettings";

const GPU_SCALE_SETTLE_DELAY_MS = 85;

type ActiveCanvasFrame = {
  bitmap: PoolableBitmap;
  key: string;
  tier: string;
  natural: { naturalHeight: number; naturalWidth: number } | null;
  mediaSignature: string;
};

// Paints the preview from a PRE-DECODED ImageBitmap on one stable canvas
// element across navigation so switching images never pays a fresh element decode.
export function PreviewCanvas({
  alt,
  displayScale,
  frameStyle,
  media,
  onBeforeFrameReplace,
  onLoadingChange,
  onMediaReady,
  onNaturalSize,
  renderFilter = DEFAULT_PREVIEW_RENDER_FILTER,
  viewportLongPx,
  zoomedBeyondFit
}: {
  alt: string;
  displayScale?: number;
  frameStyle?: CSSProperties;
  media: MediaRecord;
  onBeforeFrameReplace?: (source: HTMLCanvasElement) => void;
  onLoadingChange?: (loading: boolean) => void;
  onMediaReady?: (failed?: boolean) => void;
  onNaturalSize?: (size: { naturalHeight: number; naturalWidth: number }) => void;
  renderFilter?: PreviewRenderFilter;
  viewportLongPx: number;
  /** True once the user zooms past fit; gates the sharpening upgrade. */
  zoomedBeyondFit: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const callbacksRef = useRef({ onBeforeFrameReplace, onLoadingChange, onMediaReady, onNaturalSize });
  callbacksRef.current = { onBeforeFrameReplace, onLoadingChange, onMediaReady, onNaturalSize };
  const activeFrameRef = useRef<ActiveCanvasFrame | null>(null);
  const pinnedKeyRef = useRef<string | null>(null);
  const renderFilterRef = useRef<PreviewRenderFilter>(renderFilter);
  renderFilterRef.current = renderFilter;
  const displayScaleRef = useRef<number | undefined>(displayScale);
  displayScaleRef.current = displayScale;

  const updatePinnedKey = useCallback((nextKey: string | null) => {
    const previousKey = pinnedKeyRef.current;
    if (previousKey === nextKey) {
      return;
    }
    if (nextKey !== null) {
      pinPreviewBitmapKey(nextKey);
    }
    if (previousKey !== null) {
      unpinPreviewBitmapKey(previousKey);
    }
    pinnedKeyRef.current = nextKey;
  }, []);

  const [boxStyle, setBoxStyle] = useState<CSSProperties | undefined>(undefined);
  const [failureReason, setFailureReason] = useState<PreviewFailureReason | null>(null);
  const failureReasonRef = useRef<PreviewFailureReason | null>(null);
  failureReasonRef.current = failureReason;
  const [painted, setPainted] = useState<{
    backingLongPx: number;
    cssLongPx: number;
    tier: string;
  } | null>(null);
  const [settledDisplayScale, setSettledDisplayScale] = useState<number | undefined>(displayScale);
  const mediaSignature = mediaFileContentSignature(media);

  const dpr = typeof window === "undefined" ? 1 : Math.min(2, window.devicePixelRatio || 1);
  const usesGpuFilter = isGpuResampledFilter(renderFilter);

  useEffect(() => {
    if (!usesGpuFilter) {
      setSettledDisplayScale(displayScale);
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setSettledDisplayScale(displayScale);
    }, GPU_SCALE_SETTLE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [displayScale, usesGpuFilter]);

  const drawFrameToCanvas = useCallback(
    (
      frame: ActiveCanvasFrame,
      filter: PreviewRenderFilter,
      scaleForGpu: number | undefined
    ):
      | { status: "ok"; backingLongPx: number; cssHeight: number; cssWidth: number }
      | { status: "detached" | "error" } => {
      const canvas = canvasRef.current;
      if (!canvas) {
        return { status: "error" };
      }
      if (isDetachedBitmap(frame.bitmap)) {
        return { status: "detached" };
      }
      const target = canvasPaintTarget(frame.bitmap, frame.natural);
      if (isGpuResampledFilter(filter)) {
        const effectiveScale = scaleForGpu && scaleForGpu > 0 ? scaleForGpu : 1;
        const gpuTarget = resolveGpuResampledBackingSize({
          cssWidth: target.cssWidth,
          cssHeight: target.cssHeight,
          displayScale: effectiveScale,
          dpr
        });
        if (
          resampleBitmapToCanvas(
            frame.bitmap,
            canvas,
            gpuTarget.backingWidth,
            gpuTarget.backingHeight,
            filter as GpuResampleFilter
          )
        ) {
          return {
            status: "ok",
            backingLongPx: Math.max(gpuTarget.backingWidth, gpuTarget.backingHeight),
            cssHeight: target.cssHeight,
            cssWidth: target.cssWidth
          };
        }
        if (isDetachedBitmap(frame.bitmap)) {
          return { status: "detached" };
        }
      }

      if (canvas.width !== target.backingWidth || canvas.height !== target.backingHeight) {
        canvas.width = target.backingWidth;
        canvas.height = target.backingHeight;
      }
      const context = canvas.getContext("2d");
      if (!context) {
        return { status: "error" };
      }
      context.clearRect(0, 0, canvas.width, canvas.height);
      try {
        context.drawImage(
          frame.bitmap as unknown as CanvasImageSource,
          0,
          0,
          target.backingWidth,
          target.backingHeight
        );
      } catch (cause) {
        if (
          isDetachedBitmap(frame.bitmap) ||
          (cause instanceof DOMException && cause.name === "InvalidStateError")
        ) {
          return { status: "detached" };
        }
        return { status: "error" };
      }
      return {
        status: "ok",
        backingLongPx: Math.max(target.backingWidth, target.backingHeight),
        cssHeight: target.cssHeight,
        cssWidth: target.cssWidth
      };
    },
    [dpr]
  );

  const requiredBackingLongPx =
    painted && displayScale && displayScale > 0
      ? Math.ceil(painted.cssLongPx * displayScale * dpr)
      : Number.POSITIVE_INFINITY;
  const wantsZoomOriginal =
    zoomedBeyondFit &&
    painted !== null &&
    painted.tier !== "original" &&
    requiredBackingLongPx > painted.backingLongPx * 1.15;
  const wantsGpuOriginal =
    painted !== null &&
    painted.tier !== "original" &&
    shouldRequestOriginalForRenderFilter(renderFilter, media);
  const wantsFullResolution = wantsZoomOriginal || wantsGpuOriginal;

  useLayoutEffect(() => {
    let disposed = false;
    const controller = new AbortController();

    const natural =
      media.width && media.height && media.width > 0 && media.height > 0
        ? { naturalHeight: media.height, naturalWidth: media.width }
        : null;

    const clearCanvas = () => {
      const canvas = canvasRef.current;
      if (canvas && (canvas.width !== 0 || canvas.height !== 0)) {
        canvas.width = 0;
        canvas.height = 0;
      }
      activeFrameRef.current = null;
      updatePinnedKey(null);
      setBoxStyle(undefined);
      setPainted(null);
    };

    const failPreview = (reason: PreviewFailureReason) => {
      clearCanvas();
      setFailureReason(reason);
      callbacksRef.current.onLoadingChange?.(false);
      callbacksRef.current.onMediaReady?.(true);
    };

    if (isEmptyMediaFile(media)) {
      failPreview("empty");
      return undefined;
    }

    const paint = (bitmap: PoolableBitmap, key: string, tier: string): boolean => {
      if (disposed || isDetachedBitmap(bitmap)) {
        return false;
      }
      const previousFrame = activeFrameRef.current;
      const canvas = canvasRef.current;
      if (
        previousFrame !== null &&
        previousFrame.mediaSignature !== mediaSignature &&
        failureReasonRef.current === null &&
        canvas &&
        canvas.width > 0 &&
        canvas.height > 0
      ) {
        callbacksRef.current.onBeforeFrameReplace?.(canvas);
      }
      updatePinnedKey(key);
      const nextFrame: ActiveCanvasFrame = {
        bitmap,
        key,
        tier,
        natural,
        mediaSignature
      };
      const drawn = drawFrameToCanvas(nextFrame, renderFilterRef.current, displayScaleRef.current);
      if (drawn.status === "detached") {
        if (pinnedKeyRef.current === key) {
          updatePinnedKey(null);
        }
        return false;
      }
      if (drawn.status !== "ok") {
        failPreview("corrupt");
        return false;
      }
      activeFrameRef.current = nextFrame;
      setFailureReason(null);
      setBoxStyle({ height: `${drawn.cssHeight}px`, width: `${drawn.cssWidth}px` });
      setPainted({
        backingLongPx: drawn.backingLongPx,
        cssLongPx: Math.max(drawn.cssWidth, drawn.cssHeight),
        tier
      });
      callbacksRef.current.onNaturalSize?.({
        naturalHeight: drawn.cssHeight,
        naturalWidth: drawn.cssWidth
      });
      callbacksRef.current.onLoadingChange?.(false);
      callbacksRef.current.onMediaReady?.(false);
      return true;
    };

    // 1. Synchronous path: a pooled neighbour paints in this tick without flash.
    const warm = readAnyPooledPreviewFrame(media);
    if (warm && paint(warm.bitmap, warm.key, warm.tier)) {
      // Warm frame painted synchronously.
    } else {
      if (failureReasonRef.current !== null) {
        setFailureReason(null);
      }
      callbacksRef.current.onLoadingChange?.(true);
    }

    // 2. Resolve the intended representation.
    const preferOriginal = shouldRequestOriginalForRenderFilter(renderFilterRef.current, media);
    const loadFrame = (retryDetached: boolean) => {
      void requestPreviewBitmap(media, {
        original: preferOriginal || undefined,
        signal: controller.signal,
        viewportLongPx
      })
        .then((frame) => {
          if (disposed) {
            return;
          }
          if (!paint(frame.bitmap, frame.key, frame.tier) && retryDetached && !disposed) {
            loadFrame(false);
          }
        })
        .catch((cause) => {
          if (disposed || controller.signal.aborted) {
            return;
          }
          if (cause instanceof DOMException && cause.name === "AbortError") {
            return;
          }
          failPreview("corrupt");
        });
    };
    loadFrame(true);

    return () => {
      disposed = true;
      controller.abort();
    };
    // Keyed on the media's CONTENT SIGNATURE, not object identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawFrameToCanvas, mediaSignature, viewportLongPx]);

  // Repaint the active decoded bitmap in place whenever the selected
  // interpolation mode or settled display scale changes.
  useLayoutEffect(() => {
    const active = activeFrameRef.current;
    if (!active || active.mediaSignature !== mediaSignature || failureReasonRef.current !== null) {
      return;
    }
    const pooledLive = previewBitmapPool.peek(active.key);
    const frameToDraw =
      pooledLive && pooledLive !== active.bitmap
        ? { ...active, bitmap: pooledLive }
        : active;
    if (isDetachedBitmap(frameToDraw.bitmap)) {
      return;
    }
    const drawn = drawFrameToCanvas(frameToDraw, renderFilter, settledDisplayScale);
    if (drawn.status !== "ok") {
      return;
    }
    if (frameToDraw !== active) {
      activeFrameRef.current = frameToDraw;
    }
    setPainted((current) =>
      current && current.backingLongPx === drawn.backingLongPx
        ? current
        : {
            backingLongPx: drawn.backingLongPx,
            cssLongPx: Math.max(drawn.cssWidth, drawn.cssHeight),
            tier: frameToDraw.tier
          }
    );
  }, [drawFrameToCanvas, mediaSignature, renderFilter, settledDisplayScale]);

  // 3. Sharpening upgrade on demand when zooming past the painted tier or when
  //    a custom GPU interpolation mode requires un-pre-downscaled original pixels.
  useEffect(() => {
    if (!wantsFullResolution) {
      return;
    }
    let disposed = false;
    const controller = new AbortController();
    void requestPreviewBitmap(media, {
      original: true,
      resourcePriority: "ahead",
      signal: controller.signal
    })
      .then((sharp) => {
        if (disposed || isDetachedBitmap(sharp.bitmap)) {
          return;
        }
        const natural =
          media.width && media.height && media.width > 0 && media.height > 0
            ? { naturalHeight: media.height, naturalWidth: media.width }
            : null;
        const upgraded: ActiveCanvasFrame = {
          bitmap: sharp.bitmap,
          key: sharp.key,
          tier: sharp.tier,
          natural,
          mediaSignature
        };
        updatePinnedKey(sharp.key);
        const drawn = drawFrameToCanvas(
          upgraded,
          renderFilterRef.current,
          displayScaleRef.current
        );
        if (drawn.status !== "ok") {
          return;
        }
        activeFrameRef.current = upgraded;
        setPainted((current) =>
          current
            ? {
                ...current,
                backingLongPx: drawn.backingLongPx,
                tier: sharp.tier
              }
            : current
        );
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawFrameToCanvas, mediaSignature, wantsFullResolution]);

  useEffect(() => () => updatePinnedKey(null), [updatePinnedKey]);

  const failed = failureReason !== null;
  const underlayUrl =
    !failed && painted === null
      ? readCachedThumbnailObjectUrl(
          thumbnailObjectUrlCacheKey(media.id, mediaThumbnailContentSignature(media), null)
        ) ?? previewPlaceholderDataUrl(media)
      : null;

  return (
    <div
      className={failed ? "preview-placeholder failed" : "preview-placeholder ready"}
      data-preview-failure-reason={failureReason ?? undefined}
      data-preview-source="original"
      role={failed ? "status" : undefined}
      style={failed ? undefined : boxStyle ?? frameStyle}
    >
      {underlayUrl ? (
        <img
          alt={alt}
          className="preview-image preview-fallback-image"
          draggable={false}
          src={underlayUrl}
          style={frameStyle}
        />
      ) : null}
      <canvas
        aria-label={alt}
        className="preview-image preview-canvas"
        data-preview-media-id={media.id}
        data-render-filter={renderFilter}
        hidden={failed || painted === null}
        ref={canvasRef}
        role="img"
        style={boxStyle}
      />
      {failureReason ? <PreviewFailureNotice file={media} reason={failureReason} /> : null}
    </div>
  );
}
