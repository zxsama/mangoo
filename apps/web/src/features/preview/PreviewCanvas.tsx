import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";

import type { MediaRecord } from "@mangoo/core-client";

import {
  captureOriginalFallbackObjectUrlToken,
  isBrowserRenderableImageExtension,
  mediaFileContentSignature,
  mediaThumbnailContentSignature,
  previewPlaceholderDataUrl,
  readCachedOriginalFallbackObjectUrl,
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
  isPreviewAbortError,
  isTransientPreviewError,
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
  const lastDrawnRef = useRef<{
    canvas: HTMLCanvasElement;
    key: string;
    filter: PreviewRenderFilter;
    backingWidth: number;
    backingHeight: number;
  } | null>(null);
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
    if (!usesGpuFilter || activeFrameRef.current === null) {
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
      | { status: "detached" | "unmounted" | "error" } => {
      const canvas = canvasRef.current;
      if (!canvas) {
        return { status: "unmounted" };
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
        const prev = lastDrawnRef.current;
        if (
          prev &&
          prev.canvas === canvas &&
          prev.key === frame.key &&
          prev.filter === filter &&
          prev.backingWidth === gpuTarget.backingWidth &&
          prev.backingHeight === gpuTarget.backingHeight &&
          canvas.width === gpuTarget.backingWidth &&
          canvas.height === gpuTarget.backingHeight
        ) {
          return {
            status: "ok",
            backingLongPx: Math.max(gpuTarget.backingWidth, gpuTarget.backingHeight),
            cssHeight: target.cssHeight,
            cssWidth: target.cssWidth
          };
        }
        if (
          resampleBitmapToCanvas(
            frame.bitmap,
            canvas,
            gpuTarget.backingWidth,
            gpuTarget.backingHeight,
            filter as GpuResampleFilter
          )
        ) {
          lastDrawnRef.current = {
            canvas,
            key: frame.key,
            filter,
            backingWidth: gpuTarget.backingWidth,
            backingHeight: gpuTarget.backingHeight
          };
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

      const prev2d = lastDrawnRef.current;
      if (
        prev2d &&
        prev2d.canvas === canvas &&
        prev2d.key === frame.key &&
        prev2d.filter === filter &&
        prev2d.backingWidth === target.backingWidth &&
        prev2d.backingHeight === target.backingHeight &&
        canvas.width === target.backingWidth &&
        canvas.height === target.backingHeight
      ) {
        return {
          status: "ok",
          backingLongPx: Math.max(target.backingWidth, target.backingHeight),
          cssHeight: target.cssHeight,
          cssWidth: target.cssWidth
        };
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
      lastDrawnRef.current = {
        canvas,
        key: frame.key,
        filter,
        backingWidth: target.backingWidth,
        backingHeight: target.backingHeight
      };
      return {
        status: "ok",
        backingLongPx: Math.max(target.backingWidth, target.backingHeight),
        cssHeight: target.cssHeight,
        cssWidth: target.cssWidth
      };
    },
    [dpr]
  );

  const canFetchOriginal = isBrowserRenderableImageExtension(media.ext);
  const hasKnownDimensions =
    typeof media.width === "number" &&
    typeof media.height === "number" &&
    media.width > 0 &&
    media.height > 0;
  const canPreferGpuOriginal =
    canFetchOriginal &&
    shouldRequestOriginalForRenderFilter(renderFilter, media) &&
    (hasKnownDimensions || media.size <= 16 * 1024 * 1024);
  const requiredBackingLongPx =
    painted && displayScale && displayScale > 0
      ? Math.ceil(painted.cssLongPx * displayScale * dpr)
      : Number.POSITIVE_INFINITY;
  const wantsZoomOriginal =
    canFetchOriginal &&
    zoomedBeyondFit &&
    painted !== null &&
    painted.tier !== "original" &&
    requiredBackingLongPx > painted.backingLongPx * 1.15;
  const wantsGpuOriginal =
    canPreferGpuOriginal &&
    painted !== null &&
    painted.tier !== "original";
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
      lastDrawnRef.current = null;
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

    const paint = (
      bitmap: PoolableBitmap,
      key: string,
      tier: string
    ): "ok" | "detached" | "unmounted" | "error" => {
      if (disposed) {
        return "unmounted";
      }
      if (isDetachedBitmap(bitmap)) {
        return "detached";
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
      if (drawn.status === "detached" || drawn.status === "unmounted") {
        if (pinnedKeyRef.current === key) {
          updatePinnedKey(null);
        }
        return drawn.status;
      }
      if (drawn.status !== "ok") {
        if (pinnedKeyRef.current === key) {
          updatePinnedKey(null);
        }
        return "error";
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
      return "ok";
    };

    // 1. Synchronous path: a pooled neighbour paints in this tick without flash.
    const warm = readAnyPooledPreviewFrame(media);
    const warmPainted = Boolean(warm && paint(warm.bitmap, warm.key, warm.tier) === "ok");
    if (!warmPainted) {
      if (failureReasonRef.current !== null) {
        setFailureReason(null);
      }
      callbacksRef.current.onLoadingChange?.(true);
    }

    // 2. Resolve the intended representation.
    const preferOriginal =
      canFetchOriginal &&
      shouldRequestOriginalForRenderFilter(renderFilterRef.current, media) &&
      (hasKnownDimensions || media.size <= 16 * 1024 * 1024);
    if (warmPainted && warm && preferOriginal && warm.tier !== "original") {
      // Let the background sharpening effect (#3) perform the single original
      // upgrade instead of issuing a duplicate original request here.
      return () => {
        disposed = true;
        controller.abort();
      };
    }

    let retryTimer: number | null = null;
    const clearRetryTimer = () => {
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    type LoadFrameOptions = {
      original: boolean;
      detachedRetriesLeft: number;
      abortRetriesLeft: number;
      transientRetriesLeft: number;
      allowModeFallback: boolean;
    };

    const fallbackOrFail = (opts: LoadFrameOptions) => {
      if (opts.allowModeFallback && canFetchOriginal) {
        loadFrame({
          original: !opts.original,
          detachedRetriesLeft: 1,
          abortRetriesLeft: 1,
          transientRetriesLeft: 0,
          allowModeFallback: false
        });
        return;
      }
      failPreview("corrupt");
    };

    const loadFrame = (opts: LoadFrameOptions) => {
      void requestPreviewBitmap(media, {
        original: opts.original || undefined,
        signal: controller.signal,
        viewportLongPx
      })
        .then((frame) => {
          if (disposed || controller.signal.aborted) {
            return;
          }
          if (activeFrameRef.current?.key === frame.key) {
            return;
          }
          const outcome = paint(frame.bitmap, frame.key, frame.tier);
          if (outcome === "ok" || outcome === "unmounted") {
            return;
          }
          if (outcome === "detached" && opts.detachedRetriesLeft > 0 && !disposed) {
            loadFrame({
              ...opts,
              detachedRetriesLeft: opts.detachedRetriesLeft - 1
            });
            return;
          }
          fallbackOrFail(opts);
        })
        .catch((cause) => {
          if (disposed || controller.signal.aborted) {
            return;
          }
          if (isPreviewAbortError(cause)) {
            // An external abort (for example cache invalidation on a shared
            // in-flight request) does not mean the file is corrupt; retry once.
            if (opts.abortRetriesLeft > 0) {
              loadFrame({
                ...opts,
                abortRetriesLeft: opts.abortRetriesLeft - 1
              });
            }
            return;
          }
          if (isTransientPreviewError(cause) && opts.transientRetriesLeft > 0) {
            clearRetryTimer();
            retryTimer = window.setTimeout(() => {
              retryTimer = null;
              if (!disposed && !controller.signal.aborted) {
                loadFrame({
                  ...opts,
                  transientRetriesLeft: opts.transientRetriesLeft - 1
                });
              }
            }, 250);
            return;
          }
          fallbackOrFail(opts);
        });
    };
    loadFrame({
      original: preferOriginal,
      detachedRetriesLeft: 2,
      abortRetriesLeft: 1,
      transientRetriesLeft: 1,
      allowModeFallback: canFetchOriginal
    });

    return () => {
      disposed = true;
      clearRetryTimer();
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
        if (activeFrameRef.current?.key === sharp.key) {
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
        if (upgraded.natural === null) {
          setBoxStyle({ height: `${drawn.cssHeight}px`, width: `${drawn.cssWidth}px` });
          callbacksRef.current.onNaturalSize?.({
            naturalHeight: drawn.cssHeight,
            naturalWidth: drawn.cssWidth
          });
        }
        setPainted((current) =>
          current
            ? {
                ...current,
                backingLongPx: drawn.backingLongPx,
                cssLongPx: Math.max(drawn.cssWidth, drawn.cssHeight),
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
        ) ??
        readCachedOriginalFallbackObjectUrl(captureOriginalFallbackObjectUrlToken(media)) ??
        previewPlaceholderDataUrl(media)
      : null;

  return (
    <div
      className={failed ? "preview-placeholder failed" : "preview-placeholder ready"}
      data-preview-failure-reason={failureReason ?? undefined}
      data-preview-source="original"
      data-preview-underlay-ready={underlayUrl ? "true" : undefined}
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
