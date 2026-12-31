import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { openVideoSource } from "../../core/videoPlaybackSession";
import { flushSync } from "react-dom";
import type { MediaRecord, ThumbnailResponse } from "@mangoo/core-client";
import {
  isBrowserRenderableImageExtension,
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
import { isPreviewAbortError, isTransientPreviewError } from "./previewBitmapSource";
import {
  isEmptyMediaFile,
  PreviewFailureNotice,
  type PreviewFailureReason
} from "./PreviewFailureNotice";
import { selectPreviewRenderLane } from "./previewRenderLane";
import {
  DEFAULT_PREVIEW_RENDER_FILTER,
  type PreviewRenderFilter
} from "./previewRenderSettings";
import {
  AnimatedImageSession,
  animatedFrameAt,
  isAnimatedFrameCandidateExtension,
  stepAnimatedFrame,
  type AnimatedImageController
} from "./animatedFrames";
import {
  readSessionVideoPosition,
  writeSessionVideoPosition
} from "./videoSessionPosition";
import { waitForVideoFrameReady } from "./videoFrameReady";
import { resolveVideoPreviewNaturalSize } from "./videoPreviewSizing";

const STALE_PREVIEW_OBJECT_URL_REVOKE_DELAY_MS = 8000;

type PreviewNaturalSize = {
  naturalHeight: number;
  naturalWidth: number;
};

type CentralOriginalLane = "canvas" | "video" | "ready-image" | "fallback";

type VideoSlotIndex = 0 | 1;

type VideoSlotState = {
  mediaId: number;
  mediaName: string;
  naturalSize: PreviewNaturalSize | null;
  src: string;
  style?: CSSProperties;
  versionKey: string;
};

type StandbyVideoSlotState = VideoSlotState & {
  fallbackSize: PreviewNaturalSize | null;
  requestId: number;
  slot: VideoSlotIndex;
};

type PendingBufferedPreview = {
  frameStyle?: CSSProperties;
  naturalSize: PreviewNaturalSize | null;
  src: string;
};

export function MediaPreview({
  displayScale,
  loop = true,
  media,
  onAnimatedControllerChange,
  onBeforeFrameReplace,
  onLoadingChange,
  onMediaReady,
  onNaturalSize,
  onVideoElementChange,
  preferOriginalWhilePending = false,
  renderFilter = DEFAULT_PREVIEW_RENDER_FILTER,
  zoomedBeyondFit = false,
  preserveNaturalFrame,
  source = "thumbnail",
  stableFrame = false,
  thumbnail
}: {
  displayScale?: number;
  loop?: boolean;
  media: MediaRecord;
  onAnimatedControllerChange?: (controller: AnimatedImageController | null) => void;
  onBeforeFrameReplace?: (source: HTMLCanvasElement | HTMLVideoElement | HTMLImageElement | null) => void;
  onLoadingChange?: (loading: boolean) => void;
  onMediaReady?: (failed?: boolean) => void;
  onNaturalSize?: (size: { naturalHeight: number; naturalWidth: number }) => void;
  onVideoElementChange?: (element: HTMLVideoElement | null) => void;
  preferOriginalWhilePending?: boolean;
  renderFilter?: PreviewRenderFilter;
  /** True once the user zooms past fit; drives the sharpening upgrade. */
  zoomedBeyondFit?: boolean;
  preserveNaturalFrame?: boolean;
  source?: "thumbnail" | "original";
  stableFrame?: boolean;
  thumbnail?: ThumbnailResponse;
}) {
  const previewKind = mediaPreviewKind(media);
  const staticThumbnailUnavailable =
    previewKind === "static-thumbnail" &&
    (isThumbnailUnavailable(media) ||
      thumbnail?.state === "unavailable" ||
      media.thumbnailState === "unavailable");
  const canUseOriginal = previewKind !== "static-thumbnail" || !staticThumbnailUnavailable;
  const usesCanvasLane =
    source === "original" &&
    canUseOriginal &&
    selectPreviewRenderLane({ source, kind: media.kind, ext: media.ext, presentation: media.presentation }) === "canvas";
  const usesVideoLane = source === "original" && previewKind === "original-video";
  const usesCentralOriginalHost = source === "original" && stableFrame;
  const viewportLongPx = usePreviewViewportLongPx();
  const previewPlaceholderUrl = previewPlaceholderDataUrl(media);
  const stableFrameStyle = stableFrame ? previewStableFrameStyle(media) : undefined;
  const shouldPreserveNaturalFrame =
    preserveNaturalFrame ?? (source === "original" && stableFrame);
  const originalVersionKey = mediaPreviewContentSignature(media);
  const isEmptySource = isEmptyMediaFile(media) && !media.customThumbnailVersion;
  const hasLiveReadyThumbnail = thumbnail?.state === "ready" && thumbnail.updatedAt !== null;
  const hasRowReadyThumbnail = media.thumbnailState === "ready" && (!thumbnail || thumbnail.state === "ready");
  const hasCachedThumbnail = readCachedThumbnailObjectUrl(thumbnailObjectUrlCacheKey(media.id, mediaThumbnailContentSignature(media), null)) !== null;
  const shouldUseOriginalWhilePending =
    source === "thumbnail" &&
    preferOriginalWhilePending &&
    previewKind === "original-image" &&
    isBrowserRenderableImageExtension(media.ext) &&
    media.size <= 16 * 1024 * 1024 &&
    !isEmptySource &&
    thumbnail?.state !== "failed" &&
    thumbnail?.state !== "skipped_small" &&
    thumbnail?.state !== "unavailable" &&
    !hasLiveReadyThumbnail &&
    !hasRowReadyThumbnail &&
    !hasCachedThumbnail;
  const fallbackThumbnail = useThumbnailFallbackUrl(
    !usesCanvasLane && !usesVideoLane && source === "original" && hasLiveReadyThumbnail ? media.id : null,
    mediaContentSignature(media),
    media.customThumbnailVersion ?? media.contentVersion,
    hasLiveReadyThumbnail ? thumbnail.updatedAt : null
  );
  const fallbackUrl = fallbackThumbnail ?? previewPlaceholderUrl;
  const canLoadThumbnail = hasLiveReadyThumbnail || hasRowReadyThumbnail || hasCachedThumbnail;
  const showsStaticFallback = !usesCentralOriginalHost && !canUseOriginal && !canLoadThumbnail;
  useEffect(() => {
    if (!showsStaticFallback) return;
    onLoadingChange?.(false);
    onMediaReady?.();
    onVideoElementChange?.(null);
    onAnimatedControllerChange?.(null);
  }, [showsStaticFallback, media.id, onAnimatedControllerChange, onLoadingChange, onMediaReady, onVideoElementChange]);

  if (usesCentralOriginalHost) {
    return (
      <CentralOriginalPreviewHost
        displayScale={displayScale}
        fallbackUrl={fallbackUrl}
        loop={loop}
        media={media}
        onAnimatedControllerChange={onAnimatedControllerChange}
        onBeforeFrameReplace={onBeforeFrameReplace}
        onLoadingChange={onLoadingChange}
        onMediaReady={onMediaReady}
        onNaturalSize={onNaturalSize}
        onVideoElementChange={onVideoElementChange}
        preserveNaturalFrame={shouldPreserveNaturalFrame}
        renderFilter={renderFilter}
        thumbnail={thumbnail}
        viewportLongPx={viewportLongPx}
        zoomedBeyondFit={zoomedBeyondFit}
      />
    );
  }

  // Gate on the LITERAL `source` prop, not on `shouldUseOriginalWhilePending`.
  // The inspector panel (PreviewPanel.tsx) renders source="thumbnail" with
  // preferOriginalWhilePending, and routing that small sidebar surface into the
  // bitmap pool would spend the preview budget on thumbnails.
  if (usesCanvasLane) {
    return (
      <PreviewCanvas
        alt={media.name}
        displayScale={displayScale}
        frameStyle={stableFrameStyle}
        media={media}
        onBeforeFrameReplace={onBeforeFrameReplace}
        onLoadingChange={onLoadingChange}
        onMediaReady={onMediaReady}
        onNaturalSize={onNaturalSize}
        renderFilter={renderFilter}
        zoomedBeyondFit={zoomedBeyondFit}
        viewportLongPx={viewportLongPx}
      />
    );
  }

  if (usesVideoLane) {
    return (
      <PreviewVideo
        frameStyle={stableFrameStyle}
        loop={loop}
        media={media}
        onBeforeFrameReplace={onBeforeFrameReplace}
        onLoadingChange={onLoadingChange}
        onMediaReady={onMediaReady}
        onNaturalSize={onNaturalSize}
        onVideoElementChange={onVideoElementChange}
      />
    );
  }

  if (source === "original" && canUseOriginal) {
    return (
      <ReadyPreviewMedia
        alt={media.name}
        fallbackUrl={fallbackUrl}
        frameStyle={stableFrameStyle}
        media={media}
        onAnimatedControllerChange={onAnimatedControllerChange}
        onBeforeFrameReplace={onBeforeFrameReplace}
        onLoadingChange={onLoadingChange}
        onMediaReady={onMediaReady}
        onNaturalSize={onNaturalSize}
        preserveNaturalFrame={shouldPreserveNaturalFrame}
        source="original"
        versionKey={originalVersionKey}
      />
    );
  }

  const thumbnailFailed =
    source === "thumbnail" &&
    (isEmptySource || thumbnail?.state === "failed" || (!thumbnail && media.thumbnailState === "failed"));
  const isAwaitingInspectorThumbnail =
    source === "thumbnail" &&
    !shouldPreserveNaturalFrame &&
    !isEmptySource &&
    !thumbnailFailed &&
    !showsStaticFallback &&
    thumbnail?.state !== "skipped_small" &&
    thumbnail?.state !== "unavailable" &&
    (media.kind === "image" || media.kind === "video");

  if (shouldUseOriginalWhilePending || canLoadThumbnail || isAwaitingInspectorThumbnail) {
    const resolvedSource = shouldUseOriginalWhilePending ? "original" : "thumbnail";
    const deferLoad = !shouldUseOriginalWhilePending && !canLoadThumbnail;
    return (
      <ReadyPreviewMedia
        alt={media.name}
        deferLoad={deferLoad}
        fallbackUrl={shouldUseOriginalWhilePending ? fallbackUrl : previewPlaceholderUrl}
        frameStyle={shouldUseOriginalWhilePending ? stableFrameStyle : undefined}
        media={media}
        onBeforeFrameReplace={shouldUseOriginalWhilePending ? onBeforeFrameReplace : undefined}
        onLoadingChange={onLoadingChange}
        onMediaReady={onMediaReady}
        onNaturalSize={shouldUseOriginalWhilePending ? onNaturalSize : undefined}
        preserveNaturalFrame={shouldUseOriginalWhilePending ? shouldPreserveNaturalFrame : false}
        source={resolvedSource}
        versionKey={
          shouldUseOriginalWhilePending
            ? originalVersionKey
            : hasLiveReadyThumbnail
              ? thumbnail.updatedAt
              : null
        }
      />
    );
  }

  if (previewPlaceholderUrl) {
    return <PreviewFallbackImage alt={media.name} frameStyle={stableFrameStyle} src={previewPlaceholderUrl} state="pending" />;
  }
  if (thumbnailFailed) {
    const failureReason: PreviewFailureReason = isEmptySource ? "empty" : "corrupt";
    return (
      <div
        className="preview-placeholder failed"
        data-preview-failure-reason={failureReason}
        role="status"
        style={stableFrameStyle}
      >
        <PreviewFailureNotice file={media} reason={failureReason} />
      </div>
    );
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

function resolveCentralOriginalLane(
  media: MediaRecord,
  thumbnail?: ThumbnailResponse
): CentralOriginalLane {
  const previewKind = mediaPreviewKind(media);
  const staticThumbnailUnavailable =
    previewKind === "static-thumbnail" &&
    (isThumbnailUnavailable(media) ||
      thumbnail?.state === "unavailable" ||
      media.thumbnailState === "unavailable");
  const canUseOriginal = previewKind !== "static-thumbnail" || !staticThumbnailUnavailable;
  if (
    canUseOriginal &&
    selectPreviewRenderLane({
      source: "original",
      kind: media.kind,
      ext: media.ext,
      presentation: media.presentation
    }) === "canvas"
  ) {
    return "canvas";
  }
  if (previewKind === "original-video") {
    return "video";
  }
  if (canUseOriginal) {
    return "ready-image";
  }
  return "fallback";
}

function StaticFallbackPreview({
  frameStyle,
  media,
  onLoadingChange,
  onMediaReady,
  onVideoElementChange,
  placeholderUrl,
  suspended = false
}: {
  frameStyle?: CSSProperties;
  media: MediaRecord;
  onLoadingChange?: (loading: boolean) => void;
  onMediaReady?: () => void;
  onVideoElementChange?: (element: HTMLVideoElement | null) => void;
  placeholderUrl: string | null;
  suspended?: boolean;
}) {
  const callbacksRef = useRef({ onLoadingChange, onMediaReady, onVideoElementChange });
  callbacksRef.current = { onLoadingChange, onMediaReady, onVideoElementChange };
  useEffect(() => {
    if (suspended) return;
    callbacksRef.current.onLoadingChange?.(false);
    callbacksRef.current.onVideoElementChange?.(null);
    callbacksRef.current.onMediaReady?.();
  }, [media.id, suspended]);
  if (placeholderUrl) {
    return <PreviewFallbackImage alt={media.name} frameStyle={frameStyle} src={placeholderUrl} state="pending" />;
  }
  return (
    <div className="preview-placeholder file-fallback" style={frameStyle}>
      <FileFormatArtwork file={media} />
    </div>
  );
}

// Buffers cross-lane transitions (such as image <-> video) under one stable host
// so the outgoing frame stays visible until the incoming lane commits its first
// decoded frame, then promotes the incoming slot without remounting it.
function CentralOriginalPreviewHost({
  displayScale,
  fallbackUrl,
  loop,
  media,
  onAnimatedControllerChange,
  onBeforeFrameReplace,
  onLoadingChange,
  onMediaReady,
  onNaturalSize,
  onVideoElementChange,
  preserveNaturalFrame,
  renderFilter,
  thumbnail,
  viewportLongPx,
  zoomedBeyondFit
}: {
  displayScale?: number;
  fallbackUrl: string | null;
  loop: boolean;
  media: MediaRecord;
  onAnimatedControllerChange?: (controller: AnimatedImageController | null) => void;
  onBeforeFrameReplace?: (source: HTMLCanvasElement | HTMLVideoElement | HTMLImageElement | null) => void;
  onLoadingChange?: (loading: boolean) => void;
  onMediaReady?: (failed?: boolean) => void;
  onNaturalSize?: (size: PreviewNaturalSize) => void;
  onVideoElementChange?: (element: HTMLVideoElement | null) => void;
  preserveNaturalFrame: boolean;
  renderFilter: PreviewRenderFilter;
  thumbnail?: ThumbnailResponse;
  viewportLongPx: number;
  zoomedBeyondFit: boolean;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const targetLane = resolveCentralOriginalLane(media, thumbnail);
  const targetVersionKey = mediaPreviewContentSignature(media);
  const [committedLane, setCommittedLane] = useState<CentralOriginalLane | null>(null);
  const committedMediaRef = useRef<MediaRecord>(media);
  const lastTargetVersionRef = useRef(targetVersionKey);
  const incomingNaturalSizeRef = useRef<PreviewNaturalSize | null>(null);
  const incomingVideoElementRef = useRef<HTMLVideoElement | null>(null);
  const incomingAnimatedControllerRef = useRef<AnimatedImageController | null>(null);
  if (lastTargetVersionRef.current !== targetVersionKey) {
    lastTargetVersionRef.current = targetVersionKey;
    incomingNaturalSizeRef.current = null;
    incomingVideoElementRef.current = null;
    incomingAnimatedControllerRef.current = null;
  }

  const isCrossLane = committedLane !== null && committedLane !== targetLane;
  const stateRef = useRef({
    committedLane,
    isCrossLane,
    media,
    onAnimatedControllerChange,
    onBeforeFrameReplace,
    onLoadingChange,
    onMediaReady,
    onNaturalSize,
    onVideoElementChange,
    targetLane,
    targetVersionKey
  });
  stateRef.current = {
    committedLane,
    isCrossLane,
    media,
    onAnimatedControllerChange,
    onBeforeFrameReplace,
    onLoadingChange,
    onMediaReady,
    onNaturalSize,
    onVideoElementChange,
    targetLane,
    targetVersionKey
  };

  useEffect(() => () => {
    stateRef.current.onAnimatedControllerChange?.(null);
  }, []);

  const laneCallbacksRef = useRef<
    Record<
      CentralOriginalLane,
      {
        onAnimatedControllerChange: (controller: AnimatedImageController | null) => void;
        onLoadingChange: (loading: boolean) => void;
        onMediaReady: (failed?: boolean) => void;
        onNaturalSize: (size: PreviewNaturalSize) => void;
        onVideoElementChange: (element: HTMLVideoElement | null) => void;
      }
    > | null
  >(null);

  if (!laneCallbacksRef.current) {
    const makeCallbacks = (lane: CentralOriginalLane) => ({
      onAnimatedControllerChange: (controller: AnimatedImageController | null) => {
        const current = stateRef.current;
        if (current.targetLane !== lane) return;
        if (current.isCrossLane) {
          incomingAnimatedControllerRef.current = controller;
          return;
        }
        current.onAnimatedControllerChange?.(controller);
      },
      onLoadingChange: (loading: boolean) => {
        if (stateRef.current.targetLane !== lane) return;
        stateRef.current.onLoadingChange?.(loading);
      },
      onNaturalSize: (size: PreviewNaturalSize) => {
        const current = stateRef.current;
        if (current.targetLane !== lane) return;
        if (current.isCrossLane) {
          incomingNaturalSizeRef.current = size;
          return;
        }
        current.onNaturalSize?.(size);
      },
      onVideoElementChange: (element: HTMLVideoElement | null) => {
        const current = stateRef.current;
        if (current.targetLane !== lane) return;
        if (current.isCrossLane) {
          incomingVideoElementRef.current = element;
          return;
        }
        current.onVideoElementChange?.(element);
      },
      onMediaReady: (failed = false) => {
        const current = stateRef.current;
        if (current.targetLane !== lane) return;
        committedMediaRef.current = current.media;
        if (current.isCrossLane) {
          if (!failed) {
            const activeSlot = hostRef.current?.querySelector<HTMLElement>(
              ".preview-lane-slot:not(.preview-lane-standby)"
            );
            const outgoing = activeSlot?.querySelector<
              HTMLCanvasElement | HTMLVideoElement | HTMLImageElement
            >(
              "canvas.preview-canvas, img.preview-image:not(.preview-image-pending), video.preview-video:not(.preview-video-standby):not(.preview-video-decoder)"
            );
            if (outgoing) {
              current.onBeforeFrameReplace?.(outgoing);
            }
          }
          setCommittedLane(lane);
          if (!failed && incomingNaturalSizeRef.current) {
            current.onNaturalSize?.(incomingNaturalSizeRef.current);
          }
          incomingNaturalSizeRef.current = null;
          current.onVideoElementChange?.(
            lane === "video" && !failed ? incomingVideoElementRef.current : null
          );
          incomingVideoElementRef.current = null;
          current.onAnimatedControllerChange?.(
            lane === "ready-image" && !failed ? incomingAnimatedControllerRef.current : null
          );
          incomingAnimatedControllerRef.current = null;
          current.onLoadingChange?.(false);
          current.onMediaReady?.(failed);
          return;
        }
        if (current.committedLane !== lane) {
          setCommittedLane(lane);
        }
        if (lane !== "video" || failed) {
          current.onVideoElementChange?.(null);
        }
        if (lane !== "ready-image" || failed) {
          current.onAnimatedControllerChange?.(null);
        }
        current.onMediaReady?.(failed);
      }
    });
    laneCallbacksRef.current = {
      canvas: makeCallbacks("canvas"),
      video: makeCallbacks("video"),
      "ready-image": makeCallbacks("ready-image"),
      fallback: makeCallbacks("fallback")
    };
  }

  const renderLane = (lane: CentralOriginalLane, laneMedia: MediaRecord, suspended: boolean) => {
    const callbacks = laneCallbacksRef.current![lane];
    const laneFrameStyle = previewStableFrameStyle(laneMedia);
    const laneVersionKey = mediaPreviewContentSignature(laneMedia);
    if (lane === "canvas") {
      return (
        <PreviewCanvas
          alt={laneMedia.name}
          displayScale={displayScale}
          frameStyle={laneFrameStyle}
          media={laneMedia}
          onBeforeFrameReplace={suspended ? undefined : onBeforeFrameReplace}
          onLoadingChange={callbacks.onLoadingChange}
          onMediaReady={callbacks.onMediaReady}
          onNaturalSize={callbacks.onNaturalSize}
          renderFilter={renderFilter}
          viewportLongPx={viewportLongPx}
          zoomedBeyondFit={zoomedBeyondFit}
        />
      );
    }
    if (lane === "video") {
      return (
        <PreviewVideo
          frameStyle={laneFrameStyle}
          loop={loop}
          media={laneMedia}
          onBeforeFrameReplace={suspended ? undefined : onBeforeFrameReplace}
          onLoadingChange={callbacks.onLoadingChange}
          onMediaReady={callbacks.onMediaReady}
          onNaturalSize={callbacks.onNaturalSize}
          onVideoElementChange={callbacks.onVideoElementChange}
          suspended={suspended}
        />
      );
    }
    if (lane === "ready-image") {
      return (
        <ReadyPreviewMedia
          alt={laneMedia.name}
          fallbackUrl={suspended ? null : fallbackUrl}
          frameStyle={laneFrameStyle}
          media={laneMedia}
          onAnimatedControllerChange={suspended ? undefined : callbacks.onAnimatedControllerChange}
          onBeforeFrameReplace={suspended ? undefined : onBeforeFrameReplace}
          onLoadingChange={callbacks.onLoadingChange}
          onMediaReady={callbacks.onMediaReady}
          onNaturalSize={callbacks.onNaturalSize}
          preserveNaturalFrame={preserveNaturalFrame}
          source="original"
          suspended={suspended}
          versionKey={laneVersionKey}
        />
      );
    }
    return (
      <StaticFallbackPreview
        frameStyle={laneFrameStyle}
        media={laneMedia}
        onLoadingChange={callbacks.onLoadingChange}
        onMediaReady={callbacks.onMediaReady}
        onVideoElementChange={callbacks.onVideoElementChange}
        placeholderUrl={previewPlaceholderDataUrl(laneMedia)}
        suspended={suspended}
      />
    );
  };

  return (
    <div className="preview-lane-host" ref={hostRef}>
      {isCrossLane ? (
        <div className="preview-lane-slot" key={committedLane}>
          {renderLane(committedLane, committedMediaRef.current, true)}
        </div>
      ) : null}
      <div
        className={isCrossLane ? "preview-lane-slot preview-lane-standby" : "preview-lane-slot"}
        key={targetLane}
      >
        {renderLane(targetLane, media, false)}
      </div>
    </div>
  );
}

function resetVideoElement(element: HTMLVideoElement | null): void {
  if (!element) return;
  element.pause();
  element.removeAttribute("src");
  element.load();
}

type VideoElementWithFrameCallback = HTMLVideoElement & {
  requestVideoFrameCallback?: (callback: () => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

function PreviewVideo({
  loop = true,
  media,
  frameStyle,
  onBeforeFrameReplace,
  onLoadingChange,
  onMediaReady,
  onNaturalSize,
  onVideoElementChange,
  suspended = false
}: {
  loop?: boolean;
  media: MediaRecord;
  frameStyle?: CSSProperties;
  onBeforeFrameReplace?: (source: HTMLCanvasElement | HTMLVideoElement | null) => void;
  onLoadingChange?: (loading: boolean) => void;
  onMediaReady?: (failed?: boolean) => void;
  onNaturalSize?: (size: PreviewNaturalSize) => void;
  onVideoElementChange?: (element: HTMLVideoElement | null) => void;
  suspended?: boolean;
}) {
  const versionKey = mediaPreviewContentSignature(media);
  const [activeSlot, setActiveSlot] = useState<VideoSlotIndex>(0);
  const [activeState, setActiveState] = useState<VideoSlotState | null>(null);
  const [standbyState, setStandbyState] = useState<StandbyVideoSlotState | null>(null);
  const [canvasPresentationReady, setCanvasPresentationReady] = useState(false);
  const [failedTarget, setFailedTarget] = useState<{
    key: string;
    reason: PreviewFailureReason;
  } | null>(null);
  const activeSlotRef = useRef<VideoSlotIndex>(0);
  const activeStateRef = useRef<VideoSlotState | null>(null);
  const videoRefs = useRef<[HTMLVideoElement | null, HTMLVideoElement | null]>([null, null]);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const canvasCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const canvasPresentationReadyRef = useRef(false);
  const activeControllerRef = useRef<AbortController | null>(null);
  const activePlaybackRef = useRef<ReturnType<typeof openVideoSource> | null>(null);
  const pendingControllerRef = useRef<AbortController | null>(null);
  const pendingPlaybackRef = useRef<ReturnType<typeof openVideoSource> | null>(null);
  const pendingMarkCommittedRef = useRef<(() => void) | null>(null);
  const pendingFrameCancelRef = useRef<(() => void) | null>(null);
  const pendingRestoreSeekRequestRef = useRef<number | null>(null);
  const pendingRestoreSeekTimerRef = useRef<number | null>(null);
  const requestSeqRef = useRef(0);
  const metadataAcceptedRequestRef = useRef<number | null>(null);
  const committingRequestRef = useRef<number | null>(null);
  const resumeRef = useRef<{ time: number; paused: boolean; muted: boolean; volume: number } | null>(null);
  const callbacksRef = useRef({
    onBeforeFrameReplace,
    onLoadingChange,
    onMediaReady,
    onNaturalSize,
    onVideoElementChange,
    suspended
  });
  callbacksRef.current = {
    onBeforeFrameReplace,
    onLoadingChange,
    onMediaReady,
    onNaturalSize,
    onVideoElementChange,
    suspended
  };

  const drawVideoFrameToCanvas = useCallback(
    (video: HTMLVideoElement | null, fallbackSize?: PreviewNaturalSize | null): boolean => {
      const canvas = canvasRef.current;
      const ctx = canvasCtxRef.current;
      if (!canvas || !ctx || !video || video.readyState < 2) {
        return false;
      }
      const width = video.videoWidth > 0 ? video.videoWidth : fallbackSize?.naturalWidth ?? 0;
      const height = video.videoHeight > 0 ? video.videoHeight : fallbackSize?.naturalHeight ?? 0;
      if (width <= 0 || height <= 0) {
        return false;
      }
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      try {
        ctx.drawImage(video, 0, 0, width, height);
        return true;
      } catch {
        return false;
      }
    },
    []
  );

  const handleCanvasRef = useCallback(
    (node: HTMLCanvasElement | null) => {
      canvasRef.current = node;
      if (!node) {
        canvasCtxRef.current = null;
        canvasPresentationReadyRef.current = false;
        return;
      }
      let ctx: CanvasRenderingContext2D | null = null;
      try {
        ctx = node.getContext("2d", { alpha: false });
      } catch {
        ctx = null;
      }
      canvasCtxRef.current = ctx;
      const ready = ctx !== null;
      if (canvasPresentationReadyRef.current !== ready) {
        canvasPresentationReadyRef.current = ready;
        setCanvasPresentationReady(ready);
      }
      if (ready && activeStateRef.current) {
        drawVideoFrameToCanvas(
          videoRefs.current[activeSlotRef.current],
          activeStateRef.current.naturalSize
        );
      }
    },
    [drawVideoFrameToCanvas]
  );

  const clearPendingRestoreSeek = useCallback(() => {
    pendingRestoreSeekRequestRef.current = null;
    if (pendingRestoreSeekTimerRef.current !== null) {
      window.clearTimeout(pendingRestoreSeekTimerRef.current);
      pendingRestoreSeekTimerRef.current = null;
    }
  }, []);

  const saveActiveVideoSessionPosition = useCallback(() => {
    const current = activeStateRef.current;
    const video = videoRefs.current[activeSlotRef.current];
    if (!current || !video) return;
    if (Number.isFinite(video.currentTime)) {
      writeSessionVideoPosition(current.mediaId, current.versionKey, video.currentTime, video.duration);
    }
  }, []);

  const cancelPending = useCallback(() => {
    clearPendingRestoreSeek();
    pendingFrameCancelRef.current?.();
    pendingFrameCancelRef.current = null;
    pendingControllerRef.current?.abort();
    pendingControllerRef.current = null;
    pendingPlaybackRef.current = null;
    pendingMarkCommittedRef.current = null;
    metadataAcceptedRequestRef.current = null;
    committingRequestRef.current = null;
    if (activeStateRef.current) {
      const inactiveSlot: VideoSlotIndex = activeSlotRef.current === 0 ? 1 : 0;
      resetVideoElement(videoRefs.current[inactiveSlot]);
    } else {
      resetVideoElement(videoRefs.current[0]);
      resetVideoElement(videoRefs.current[1]);
    }
  }, [clearPendingRestoreSeek]);

  const clearActiveVideoSlots = useCallback(() => {
    saveActiveVideoSessionPosition();
    activeControllerRef.current?.abort();
    activeControllerRef.current = null;
    activePlaybackRef.current = null;
    activeStateRef.current = null;
    resetVideoElement(videoRefs.current[0]);
    resetVideoElement(videoRefs.current[1]);
    setActiveState(null);
    setStandbyState(null);
  }, [saveActiveVideoSessionPosition]);

  const scheduleStandbyCommit = useCallback((standby: StandbyVideoSlotState, element: HTMLVideoElement) => {
    if (
      committingRequestRef.current === standby.requestId ||
      standby.requestId !== requestSeqRef.current ||
      callbacksRef.current.suspended
    ) {
      return;
    }
    committingRequestRef.current = standby.requestId;
    pendingFrameCancelRef.current?.();
    pendingFrameCancelRef.current = waitForVideoFrameReady(
      element,
      () => {
        pendingFrameCancelRef.current = null;
        if (standby.requestId !== requestSeqRef.current || callbacksRef.current.suspended) {
          return;
        }
        const size = resolveVideoPreviewNaturalSize(element, standby.fallbackSize);
        const nextActive: VideoSlotState = {
          mediaId: standby.mediaId,
          mediaName: standby.mediaName,
          naturalSize: size,
          src: standby.src,
          style: size ? naturalFrameStyleForSize(size) : undefined,
          versionKey: standby.versionKey
        };
        const previousActiveSlot = activeSlotRef.current;
        const previousActiveController = activeControllerRef.current;
        const promotingController = pendingControllerRef.current;
        const promotingPlayback = pendingPlaybackRef.current;
        pendingMarkCommittedRef.current?.();
        pendingMarkCommittedRef.current = null;
        pendingControllerRef.current = null;
        pendingPlaybackRef.current = null;
        activeControllerRef.current = promotingController;
        activePlaybackRef.current = promotingPlayback;
        activeSlotRef.current = standby.slot;
        const hadPreviousActive = activeStateRef.current !== null;
        activeStateRef.current = nextActive;

        if (hadPreviousActive && previousActiveSlot !== standby.slot) {
          callbacksRef.current.onBeforeFrameReplace?.(
            canvasPresentationReadyRef.current && canvasRef.current
              ? canvasRef.current
              : videoRefs.current[previousActiveSlot]
          );
        }

        drawVideoFrameToCanvas(element, size);

        flushSync(() => {
          setActiveSlot(standby.slot);
          setActiveState(nextActive);
          setStandbyState(null);
          setFailedTarget(null);
          if (size) {
            callbacksRef.current.onNaturalSize?.(size);
          }
          callbacksRef.current.onVideoElementChange?.(element);
          callbacksRef.current.onLoadingChange?.(false);
          callbacksRef.current.onMediaReady?.(false);
        });

        if (previousActiveSlot !== standby.slot) {
          resetVideoElement(videoRefs.current[previousActiveSlot]);
        }
        if (previousActiveController && previousActiveController !== promotingController) {
          previousActiveController.abort();
        }
      },
      { fallbackTimeoutMs: 280 }
    );
  }, [drawVideoFrameToCanvas]);

  useEffect(() => {
    if (suspended || !canvasPresentationReady || !activeState) {
      return undefined;
    }
    const video = videoRefs.current[activeSlot] as VideoElementWithFrameCallback | null;
    if (!video) {
      return undefined;
    }

    let disposed = false;
    let rvfcId: number | null = null;
    let rafId = 0;
    let seekRafId = 0;
    let watchdogId: number | null = null;
    let rvfcAlive = false;
    let forceRafFallback = false;

    const paintNow = () => {
      if (disposed) return;
      drawVideoFrameToCanvas(video, activeState.naturalSize);
    };

    const stopPlaybackLoop = () => {
      if (rvfcId !== null && typeof video.cancelVideoFrameCallback === "function") {
        try {
          video.cancelVideoFrameCallback(rvfcId);
        } catch {
          // Ignore stale callback handles.
        }
        rvfcId = null;
      }
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (watchdogId !== null) {
        window.clearTimeout(watchdogId);
        watchdogId = null;
      }
    };

    const startRafLoop = () => {
      if (rafId || disposed || video.paused || video.ended) return;
      const tick = () => {
        rafId = 0;
        if (disposed || video.paused || video.ended) return;
        paintNow();
        rafId = window.requestAnimationFrame(tick);
      };
      rafId = window.requestAnimationFrame(tick);
    };

    const startPlaybackLoop = () => {
      if (disposed || video.paused || video.ended) return;
      if (forceRafFallback || typeof video.requestVideoFrameCallback !== "function") {
        startRafLoop();
        return;
      }
      if (rvfcId !== null) return;
      const onVideoFrame = () => {
        rvfcId = null;
        rvfcAlive = true;
        if (watchdogId !== null) {
          window.clearTimeout(watchdogId);
          watchdogId = null;
        }
        if (disposed) return;
        paintNow();
        if (!video.paused && !video.ended) {
          rvfcId = video.requestVideoFrameCallback!(onVideoFrame);
        }
      };
      rvfcId = video.requestVideoFrameCallback(onVideoFrame);
      if (!rvfcAlive && watchdogId === null) {
        watchdogId = window.setTimeout(() => {
          watchdogId = null;
          if (disposed || rvfcAlive || video.paused || video.ended) return;
          if (rvfcId !== null && typeof video.cancelVideoFrameCallback === "function") {
            try {
              video.cancelVideoFrameCallback(rvfcId);
            } catch {
              // Ignore stale callback handles.
            }
            rvfcId = null;
          }
          forceRafFallback = true;
          startRafLoop();
        }, 140);
      }
    };

    const syncLoop = () => {
      paintNow();
      if (!video.paused && !video.ended) {
        startPlaybackLoop();
      } else {
        stopPlaybackLoop();
      }
    };

    const handlePauseOrEnd = () => {
      stopPlaybackLoop();
      paintNow();
      saveActiveVideoSessionPosition();
    };

    const handleSeeked = () => {
      paintNow();
      saveActiveVideoSessionPosition();
      if (seekRafId) {
        window.cancelAnimationFrame(seekRafId);
      }
      seekRafId = window.requestAnimationFrame(() => {
        seekRafId = 0;
        paintNow();
      });
    };

    const handleTimeUpdate = () => {
      paintNow();
      saveActiveVideoSessionPosition();
    };

    video.addEventListener("play", syncLoop);
    video.addEventListener("playing", syncLoop);
    video.addEventListener("pause", handlePauseOrEnd);
    video.addEventListener("ended", handlePauseOrEnd);
    video.addEventListener("loadeddata", paintNow);
    video.addEventListener("canplay", paintNow);
    video.addEventListener("seeked", handleSeeked);
    video.addEventListener("timeupdate", handleTimeUpdate);
    video.addEventListener("resize", paintNow);

    syncLoop();

    return () => {
      disposed = true;
      stopPlaybackLoop();
      if (seekRafId) {
        window.cancelAnimationFrame(seekRafId);
        seekRafId = 0;
      }
      video.removeEventListener("play", syncLoop);
      video.removeEventListener("playing", syncLoop);
      video.removeEventListener("pause", handlePauseOrEnd);
      video.removeEventListener("ended", handlePauseOrEnd);
      video.removeEventListener("loadeddata", paintNow);
      video.removeEventListener("canplay", paintNow);
      video.removeEventListener("seeked", handleSeeked);
      video.removeEventListener("timeupdate", handleTimeUpdate);
      video.removeEventListener("resize", paintNow);
    };
  }, [activeSlot, activeState, canvasPresentationReady, drawVideoFrameToCanvas, saveActiveVideoSessionPosition, suspended]);

  useEffect(() => {
    return () => {
      saveActiveVideoSessionPosition();
      clearPendingRestoreSeek();
      requestSeqRef.current += 1;
      pendingFrameCancelRef.current?.();
      pendingFrameCancelRef.current = null;
      pendingControllerRef.current?.abort();
      pendingControllerRef.current = null;
      pendingPlaybackRef.current = null;
      pendingMarkCommittedRef.current = null;
      activeControllerRef.current?.abort();
      activeControllerRef.current = null;
      activePlaybackRef.current = null;
      activeStateRef.current = null;
      resetVideoElement(videoRefs.current[0]);
      resetVideoElement(videoRefs.current[1]);
      if (!callbacksRef.current.suspended) {
        callbacksRef.current.onVideoElementChange?.(null);
      }
    };
  }, [clearPendingRestoreSeek, saveActiveVideoSessionPosition]);

  const tryBeginStandbyRestoreSeek = useCallback(
    (standby: StandbyVideoSlotState, element: HTMLVideoElement): boolean => {
      const savedPosition = readSessionVideoPosition(standby.mediaId, standby.versionKey);
      if (
        savedPosition === null ||
        !Number.isFinite(element.duration) ||
        element.duration <= 0 ||
        savedPosition >= element.duration - 0.25
      ) {
        return false;
      }
      clearPendingRestoreSeek();
      pendingRestoreSeekRequestRef.current = standby.requestId;
      try {
        element.currentTime = savedPosition;
      } catch {
        clearPendingRestoreSeek();
        return false;
      }
      pendingRestoreSeekTimerRef.current = window.setTimeout(() => {
        if (pendingRestoreSeekRequestRef.current !== standby.requestId) return;
        clearPendingRestoreSeek();
        if (
          standby.requestId === requestSeqRef.current &&
          element.getAttribute("src") === standby.src &&
          element.readyState >= 2
        ) {
          scheduleStandbyCommit(standby, element);
        }
      }, 420);
      return true;
    },
    [clearPendingRestoreSeek, scheduleStandbyCommit]
  );

  useEffect(() => {
    if (suspended) {
      saveActiveVideoSessionPosition();
      videoRefs.current[activeSlotRef.current]?.pause();
      cancelPending();
      setStandbyState(null);
      return undefined;
    }

    const currentActive = activeStateRef.current;
    if (currentActive && currentActive.versionKey === versionKey) {
      cancelPending();
      setStandbyState(null);
      setFailedTarget(null);
      if (currentActive.naturalSize) {
        callbacksRef.current.onNaturalSize?.(currentActive.naturalSize);
      }
      callbacksRef.current.onVideoElementChange?.(videoRefs.current[activeSlotRef.current]);
      callbacksRef.current.onLoadingChange?.(false);
      callbacksRef.current.onMediaReady?.(false);
      return undefined;
    }

    if (isEmptyMediaFile(media)) {
      requestSeqRef.current += 1;
      cancelPending();
      clearActiveVideoSlots();
      setFailedTarget({ key: versionKey, reason: "empty" });
      callbacksRef.current.onVideoElementChange?.(null);
      callbacksRef.current.onLoadingChange?.(false);
      callbacksRef.current.onMediaReady?.(true);
      return undefined;
    }

    cancelPending();
    if (currentActive) {
      saveActiveVideoSessionPosition();
      videoRefs.current[activeSlotRef.current]?.pause();
      callbacksRef.current.onVideoElementChange?.(null);
    }

    const standbySlot: VideoSlotIndex = currentActive
      ? (activeSlotRef.current === 0 ? 1 : 0)
      : activeSlotRef.current;
    const requestId = ++requestSeqRef.current;
    const controller = new AbortController();
    const fallbackSize =
      media.width && media.height && media.width > 0 && media.height > 0
        ? { naturalHeight: media.height, naturalWidth: media.width }
        : null;
    let committed = false;

    pendingControllerRef.current = controller;
    pendingMarkCommittedRef.current = () => {
      committed = true;
    };
    setStandbyState(null);
    callbacksRef.current.onLoadingChange?.(true);

    pendingPlaybackRef.current = openVideoSource(
      { id: media.id, ext: media.ext },
      "preview",
      controller.signal,
      () => videoRefs.current[standbySlot],
      (url) => {
        if (controller.signal.aborted) return;
        if (committed) {
          const currentVideo = videoRefs.current[standbySlot];
          if (currentVideo && !currentVideo.error && currentVideo.readyState > 0) {
            resumeRef.current = {
              muted: currentVideo.muted,
              paused: currentVideo.paused,
              time: currentVideo.currentTime,
              volume: currentVideo.volume
            };
          }
          setActiveState((current) => {
            if (!current || current.versionKey !== versionKey) return current;
            const next = { ...current, src: url };
            activeStateRef.current = next;
            return next;
          });
          return;
        }
        if (requestId !== requestSeqRef.current || callbacksRef.current.suspended) return;
        pendingFrameCancelRef.current?.();
        pendingFrameCancelRef.current = null;
        metadataAcceptedRequestRef.current = null;
        committingRequestRef.current = null;
        const standbyVideo = videoRefs.current[standbySlot];
        if (standbyVideo) {
          standbyVideo.muted = true;
        }
        setStandbyState({
          fallbackSize,
          mediaId: media.id,
          mediaName: media.name,
          naturalSize: null,
          requestId,
          slot: standbySlot,
          src: url,
          versionKey
        });
      },
      () => {
        controller.abort();
        if (committed) {
          if (activeControllerRef.current === controller) {
            activeControllerRef.current = null;
            activePlaybackRef.current = null;
            activeStateRef.current = null;
            resetVideoElement(videoRefs.current[standbySlot]);
            setActiveState(null);
            setFailedTarget({ key: versionKey, reason: "corrupt" });
            callbacksRef.current.onVideoElementChange?.(null);
            callbacksRef.current.onLoadingChange?.(false);
            callbacksRef.current.onMediaReady?.(true);
          }
          return;
        }
        if (requestId !== requestSeqRef.current || callbacksRef.current.suspended) return;
        pendingFrameCancelRef.current?.();
        pendingFrameCancelRef.current = null;
        pendingControllerRef.current = null;
        pendingPlaybackRef.current = null;
        pendingMarkCommittedRef.current = null;
        clearActiveVideoSlots();
        setFailedTarget({ key: versionKey, reason: "corrupt" });
        callbacksRef.current.onVideoElementChange?.(null);
        callbacksRef.current.onLoadingChange?.(false);
        callbacksRef.current.onMediaReady?.(true);
      }
    );

    return () => {
      if (!committed) {
        controller.abort();
        if (pendingControllerRef.current === controller) {
          pendingFrameCancelRef.current?.();
          pendingFrameCancelRef.current = null;
          pendingControllerRef.current = null;
          pendingPlaybackRef.current = null;
          pendingMarkCommittedRef.current = null;
        }
      }
    };
  }, [cancelPending, clearActiveVideoSlots, media.ext, media.height, media.id, media.name, media.size, media.width, suspended, versionKey]);

  const failureReason =
    failedTarget?.key === versionKey && activeState === null ? failedTarget.reason : null;
  const isFailed = failureReason !== null;
  const containerStyle = isFailed
    ? undefined
    : activeState?.style ?? frameStyle ?? { height: "180px", width: "320px" };
  const underlayPosterUrl =
    !isFailed && activeState === null
      ? readCachedThumbnailObjectUrl(
          thumbnailObjectUrlCacheKey(media.id, mediaThumbnailContentSignature(media), null)
        ) ?? previewPlaceholderDataUrl(media)
      : null;

  return (
    <div
      className={
        isFailed
          ? "preview-placeholder failed preview-video-stage"
          : "preview-placeholder ready preview-video-stage"
      }
      data-preview-failure-reason={failureReason ?? undefined}
      data-preview-source="original"
      role={isFailed ? "status" : undefined}
      style={containerStyle}
    >
      {underlayPosterUrl ? (
        <img
          alt=""
          aria-hidden="true"
          className="preview-image preview-fallback-image"
          draggable={false}
          src={underlayPosterUrl}
          style={{
            height: "100%",
            inset: 0,
            objectFit: "contain",
            pointerEvents: "none",
            position: "absolute",
            width: "100%"
          }}
        />
      ) : null}
      {!isFailed ? (
        <canvas
          aria-hidden={!activeState || !canvasPresentationReady || undefined}
          aria-label={activeState?.mediaName}
          className={
            activeState && canvasPresentationReady
              ? "preview-image preview-canvas preview-video-canvas"
              : "preview-video-canvas-idle"
          }
          data-preview-media-id={activeState?.mediaId}
          ref={handleCanvasRef}
        />
      ) : null}
      {([0, 1] as const).map((slotIndex) => {
        const isActive = !isFailed && activeState !== null && activeSlot === slotIndex;
        const slotStandby = standbyState?.slot === slotIndex ? standbyState : null;
        const slotData = isActive ? activeState : slotStandby;
        const activeVideoClassName = canvasPresentationReady
          ? "preview-video preview-video-decoder"
          : "preview-image preview-video";
        return (
          <video
            aria-hidden={!isActive || canvasPresentationReady || undefined}
            aria-label={slotData?.mediaName}
            className={
              isActive
                ? activeVideoClassName
                : "preview-image preview-video preview-video-standby"
            }
            data-preview-media-id={slotData?.mediaId}
            data-video-version-key={slotData?.versionKey}
            key={slotIndex}
            loop={loop}
            onCanPlay={(event) => {
              if (isActive || !slotStandby || slotStandby.requestId !== requestSeqRef.current) return;
              const element = event.currentTarget;
              if (element.getAttribute("src") !== slotStandby.src || element.readyState < 2) return;
              if (metadataAcceptedRequestRef.current !== slotStandby.requestId) {
                if (!pendingPlaybackRef.current?.metadata()) return;
                metadataAcceptedRequestRef.current = slotStandby.requestId;
                if (tryBeginStandbyRestoreSeek(slotStandby, element)) return;
              }
              if (pendingRestoreSeekRequestRef.current === slotStandby.requestId && element.seeking) {
                return;
              }
              clearPendingRestoreSeek();
              scheduleStandbyCommit(slotStandby, element);
            }}
            onError={(event) => {
              const currentSrc = event.currentTarget.getAttribute("src");
              if (!currentSrc || currentSrc !== slotData?.src) return;
              if (isActive) {
                activePlaybackRef.current?.error();
              } else if (slotStandby && slotStandby.requestId === requestSeqRef.current) {
                pendingPlaybackRef.current?.error();
              }
            }}
            onLoadedData={(event) => {
              if (isActive || !slotStandby || slotStandby.requestId !== requestSeqRef.current) return;
              const element = event.currentTarget;
              if (element.getAttribute("src") !== slotStandby.src) return;
              if (metadataAcceptedRequestRef.current !== slotStandby.requestId) {
                if (!pendingPlaybackRef.current?.metadata()) return;
                metadataAcceptedRequestRef.current = slotStandby.requestId;
                if (tryBeginStandbyRestoreSeek(slotStandby, element)) return;
              }
              if (pendingRestoreSeekRequestRef.current === slotStandby.requestId && element.seeking) {
                return;
              }
              clearPendingRestoreSeek();
              scheduleStandbyCommit(slotStandby, element);
            }}
            onLoadedMetadata={(event) => {
              const element = event.currentTarget;
              if (element.getAttribute("src") !== slotData?.src) return;
              if (isActive) {
                if (!activePlaybackRef.current?.metadata()) return;
                const restore = resumeRef.current;
                if (restore) {
                  resumeRef.current = null;
                  if (Number.isFinite(restore.time) && restore.time > 0) {
                    try {
                      element.currentTime = restore.time;
                    } catch {
                      // Ignore seek error before duration is seekable.
                    }
                  }
                  element.volume = restore.volume;
                  element.muted = restore.muted;
                  if (restore.paused) {
                    element.pause();
                  } else {
                    void element.play().catch(() => {
                      element.muted = true;
                      void element.play().catch(() => undefined);
                    });
                  }
                }
                return;
              }
              if (!slotStandby || slotStandby.requestId !== requestSeqRef.current) return;
              if (!pendingPlaybackRef.current?.metadata()) return;
              metadataAcceptedRequestRef.current = slotStandby.requestId;
              if (tryBeginStandbyRestoreSeek(slotStandby, element)) return;
              if (element.readyState >= 2) {
                scheduleStandbyCommit(slotStandby, element);
              }
            }}
            onSeeked={(event) => {
              if (isActive || !slotStandby || slotStandby.requestId !== requestSeqRef.current) return;
              if (pendingRestoreSeekRequestRef.current !== slotStandby.requestId) return;
              clearPendingRestoreSeek();
              const element = event.currentTarget;
              if (element.getAttribute("src") !== slotStandby.src) return;
              if (element.readyState >= 2) {
                scheduleStandbyCommit(slotStandby, element);
              }
            }}
            playsInline
            preload="auto"
            ref={(element) => {
              videoRefs.current[slotIndex] = element;
            }}
            src={slotData?.src}
          />
        );
      })}
      {failureReason ? <PreviewFailureNotice file={media} reason={failureReason} /> : null}
    </div>
  );
}

function ReadyPreviewMedia({
  alt,
  deferLoad = false,
  fallbackUrl,
  frameStyle,
  media,
  onAnimatedControllerChange,
  onBeforeFrameReplace,
  onLoadingChange,
  onMediaReady,
  onNaturalSize,
  preserveNaturalFrame,
  source,
  suspended = false,
  versionKey
}: {
  alt: string;
  deferLoad?: boolean;
  fallbackUrl: string | null;
  frameStyle?: CSSProperties;
  media: MediaRecord;
  onAnimatedControllerChange?: (controller: AnimatedImageController | null) => void;
  onBeforeFrameReplace?: (source: HTMLCanvasElement | HTMLImageElement | null) => void;
  onLoadingChange?: (loading: boolean) => void;
  onMediaReady?: (failed?: boolean) => void;
  onNaturalSize?: (size: { naturalHeight: number; naturalWidth: number }) => void;
  preserveNaturalFrame: boolean;
  source: "thumbnail" | "original";
  suspended?: boolean;
  versionKey?: number | string | null;
}) {
  const cachedThumbnailUrl =
    source === "thumbnail"
      ? readCachedThumbnailObjectUrl(
          thumbnailObjectUrlCacheKey(media.id, mediaThumbnailContentSignature(media), null)
        )
      : null;
  const [loadedSrc, setSrc] = useState<string | null>(() => cachedThumbnailUrl);
  const [srcInvalidated, setSrcInvalidated] = useState(false);
  const [inspectorFrame, setInspectorFrame] = useState<{
    src: string;
    key: number;
    style?: CSSProperties;
    animateIn: boolean;
  } | null>(() =>
    !preserveNaturalFrame && cachedThumbnailUrl
      ? { src: cachedThumbnailUrl, key: 1, style: undefined, animateIn: false }
      : null
  );
  const [outgoingSwitchFrame, setOutgoingSwitchFrame] = useState<{
    src: string;
    key: number;
    style?: CSSProperties;
  } | null>(null);
  const [pendingPreview, setPendingPreview] = useState<PendingBufferedPreview | null>(null);
  const [failureReason, setFailureReason] = useState<PreviewFailureReason | null>(null);
  const [containedMediaStyle, setContainedMediaStyle] = useState<CSSProperties | undefined>(undefined);
  const [naturalFrameStyle, setNaturalFrameStyle] = useState<CSSProperties | undefined>(undefined);
  const [animatedView, setAnimatedView] = useState<{
    mediaId: number;
    width: number;
    height: number;
    frameCount: number;
    playing: boolean;
    sessionId: number;
  } | null>(null);
  const activeImgRef = useRef<HTMLImageElement | null>(null);
  const activeAnimatedCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const animatedSessionRef = useRef<AnimatedImageSession | null>(null);
  const animatedSessionSeqRef = useRef(0);
  const animatedIndexRef = useRef(0);
  const animatedPlayingRef = useRef(true);
  const animatedSpeedRef = useRef(1);
  const animatedLoopRef = useRef(true);
  const animatedElapsedMsRef = useRef(0);
  const animatedMediaIdRef = useRef(media.id);
  const animatedFrameSeqRef = useRef(0);
  const animatedPaintGenRef = useRef(0);
  const animatedListenersRef = useRef<Set<() => void>>(new Set());
  const animatedSnapshotRef = useRef<ReturnType<AnimatedImageController["getState"]> | null>(null);
  const activeInspectorFrameRef = useRef<{
    src: string;
    key: number;
    style?: CSSProperties;
  } | null>(
    !preserveNaturalFrame && cachedThumbnailUrl
      ? { src: cachedThumbnailUrl, key: 1, style: undefined }
      : null
  );
  const switchFrameSeqRef = useRef(cachedThumbnailUrl ? 1 : 0);
  const outgoingClearTimerRef = useRef<number | null>(null);
  const outgoingObjectUrlRef = useRef<string | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const pendingObjectUrlRef = useRef<string | null>(null);
  const onBeforeFrameReplaceRef = useRef(onBeforeFrameReplace);
  onBeforeFrameReplaceRef.current = onBeforeFrameReplace;
  const onMediaReadyRef = useRef(onMediaReady);
  onMediaReadyRef.current = onMediaReady;
  const onAnimatedControllerChangeRef = useRef(onAnimatedControllerChange);
  onAnimatedControllerChangeRef.current = onAnimatedControllerChange;
  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;
  const shouldUseBufferedSwap = source === "original" && preserveNaturalFrame;
  const contentVersion = source === "original" ? media.contentVersion : media.customThumbnailVersion ?? media.contentVersion;

  const notifyAnimatedSubscribers = useCallback(() => {
    const session = animatedSessionRef.current;
    if (!session) {
      animatedSnapshotRef.current = null;
      return;
    }
    animatedSnapshotRef.current = {
      mediaId: animatedMediaIdRef.current,
      frameCount: session.frameCount,
      index: animatedIndexRef.current,
      playing: animatedPlayingRef.current,
      speed: animatedSpeedRef.current,
      loop: animatedLoopRef.current,
      durations: session.timeline.durations,
      startTimes: session.timeline.starts,
      totalMs: session.timeline.total
    };
    for (const listener of animatedListenersRef.current) {
      listener();
    }
  }, []);

  const drawAnimatedBitmap = useCallback(
    (canvas: HTMLCanvasElement, bitmap: ImageBitmap, width: number, height: number) => {
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(bitmap, 0, 0, width, height);
      animatedFrameSeqRef.current += 1;
      canvas.dataset.frameSeq = String(animatedFrameSeqRef.current);
    },
    []
  );

  const paintAnimatedFrameIndex = useCallback(
    (index: number, notifyBackdrop: boolean) => {
      const session = animatedSessionRef.current;
      if (!session) return;
      const clamped = Math.max(0, Math.min(session.frameCount - 1, Math.floor(index)));
      animatedIndexRef.current = clamped;
      const canvas = activeAnimatedCanvasRef.current;
      const cached = session.getCachedFrame(clamped);
      if (cached && canvas) {
        drawAnimatedBitmap(canvas, cached, session.width, session.height);
        if (notifyBackdrop && typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("mangoo:preview-backdrop-dirty"));
        }
        const nextWarm = (clamped + 1) % session.frameCount;
        if (!session.getCachedFrame(nextWarm)) {
          void session.frame(nextWarm).catch(() => undefined);
        }
      } else {
        const paintGen = ++animatedPaintGenRef.current;
        const targetSession = session;
        void targetSession
          .frame(clamped)
          .then((bitmap) => {
            if (
              animatedSessionRef.current !== targetSession ||
              animatedPaintGenRef.current !== paintGen
            ) {
              return;
            }
            const liveCanvas = activeAnimatedCanvasRef.current;
            if (liveCanvas) {
              drawAnimatedBitmap(liveCanvas, bitmap, targetSession.width, targetSession.height);
              if (notifyBackdrop && typeof window !== "undefined") {
                window.dispatchEvent(new CustomEvent("mangoo:preview-backdrop-dirty"));
              }
            }
            const nextWarm = (clamped + 1) % targetSession.frameCount;
            if (!targetSession.getCachedFrame(nextWarm)) {
              void targetSession.frame(nextWarm).catch(() => undefined);
            }
          })
          .catch(() => undefined);
      }
      notifyAnimatedSubscribers();
    },
    [drawAnimatedBitmap, notifyAnimatedSubscribers]
  );

  const disposeAnimatedSession = useCallback(
    (notifyNull = true) => {
      animatedPaintGenRef.current += 1;
      const current = animatedSessionRef.current;
      if (current) {
        animatedSessionRef.current = null;
        current.dispose();
      }
      animatedSnapshotRef.current = null;
      animatedListenersRef.current.clear();
      if (notifyNull && !suspendedRef.current) {
        onAnimatedControllerChangeRef.current?.(null);
      }
    },
    []
  );

  const buildAnimatedController = useCallback(
    (session: AnimatedImageSession, mediaId: number): AnimatedImageController => {
      const controller: AnimatedImageController = {
        mediaId,
        frameCount: session.frameCount,
        getState: () => {
          if (animatedSnapshotRef.current) {
            return animatedSnapshotRef.current;
          }
          const initial = {
            mediaId,
            frameCount: session.frameCount,
            index: animatedIndexRef.current,
            playing: animatedPlayingRef.current,
            speed: animatedSpeedRef.current,
            loop: animatedLoopRef.current,
            durations: session.timeline.durations,
            startTimes: session.timeline.starts,
            totalMs: session.timeline.total
          };
          animatedSnapshotRef.current = initial;
          return initial;
        },
        subscribe: (listener) => {
          animatedListenersRef.current.add(listener);
          return () => {
            animatedListenersRef.current.delete(listener);
          };
        },
        playPause: () => {
          if (animatedSessionRef.current !== session) return;
          const nextPlaying = !animatedPlayingRef.current;
          if (
            nextPlaying &&
            !animatedLoopRef.current &&
            animatedIndexRef.current >= session.frameCount - 1
          ) {
            animatedElapsedMsRef.current = 0;
            paintAnimatedFrameIndex(0, true);
          }
          animatedPlayingRef.current = nextPlaying;
          setAnimatedView((cur) => (cur ? { ...cur, playing: nextPlaying } : null));
          notifyAnimatedSubscribers();
        },
        step: (delta) => {
          if (animatedSessionRef.current !== session) return;
          animatedPlayingRef.current = false;
          setAnimatedView((cur) => (cur && cur.playing ? { ...cur, playing: false } : cur));
          const nextIndex = stepAnimatedFrame(
            session.frameCount,
            animatedIndexRef.current,
            delta,
            animatedLoopRef.current
          );
          animatedElapsedMsRef.current = session.timeline.starts[nextIndex] ?? 0;
          paintAnimatedFrameIndex(nextIndex, true);
        },
        seek: (targetIndex) => {
          if (animatedSessionRef.current !== session) return;
          const clamped = Math.max(0, Math.min(session.frameCount - 1, Math.floor(targetIndex)));
          animatedPlayingRef.current = false;
          setAnimatedView((cur) => (cur && cur.playing ? { ...cur, playing: false } : cur));
          animatedElapsedMsRef.current = session.timeline.starts[clamped] ?? 0;
          paintAnimatedFrameIndex(clamped, true);
        },
        setSpeed: (nextSpeed) => {
          if (animatedSessionRef.current !== session) return;
          if (!Number.isFinite(nextSpeed) || nextSpeed <= 0) return;
          animatedSpeedRef.current = nextSpeed;
          notifyAnimatedSubscribers();
        },
        setLoop: (nextLoop) => {
          if (animatedSessionRef.current !== session) return;
          animatedLoopRef.current = nextLoop;
          notifyAnimatedSubscribers();
        }
      };
      return controller;
    },
    [notifyAnimatedSubscribers, paintAnimatedFrameIndex]
  );

  const handleAnimatedCanvasRef = useCallback(
    (node: HTMLCanvasElement | null) => {
      activeAnimatedCanvasRef.current = node;
      if (!node) return;
      const session = animatedSessionRef.current;
      if (!session) return;
      const bitmap = session.getCachedFrame(animatedIndexRef.current);
      if (bitmap) {
        drawAnimatedBitmap(node, bitmap, session.width, session.height);
      }
    },
    [drawAnimatedBitmap]
  );

  const commitInspectorDisplaySrc = useCallback(
    (nextSrc: string, nextStyle?: CSSProperties, previousOwnedObjectUrl?: string | null) => {
      const prevFrame = activeInspectorFrameRef.current;
      if (prevFrame && prevFrame.src === nextSrc) {
        if (nextStyle) {
          const updated = { ...prevFrame, style: nextStyle };
          activeInspectorFrameRef.current = updated;
          setInspectorFrame((current) =>
            current && current.src === nextSrc ? { ...current, style: nextStyle } : current
          );
        }
        setFailureReason(null);
        setSrcInvalidated(false);
        setSrc(nextSrc);
        onMediaReadyRef.current?.(false);
        return;
      }

      const shouldTransition =
        !preserveNaturalFrame &&
        prevFrame !== null &&
        typeof window !== "undefined" &&
        !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

      switchFrameSeqRef.current += 1;
      const nextKey = switchFrameSeqRef.current;
      activeInspectorFrameRef.current = { src: nextSrc, key: nextKey, style: nextStyle };

      if (outgoingClearTimerRef.current !== null) {
        window.clearTimeout(outgoingClearTimerRef.current);
        outgoingClearTimerRef.current = null;
      }
      if (outgoingObjectUrlRef.current && outgoingObjectUrlRef.current !== previousOwnedObjectUrl) {
        schedulePreviewObjectUrlRevoke(outgoingObjectUrlRef.current);
        outgoingObjectUrlRef.current = null;
      }

      if (shouldTransition && prevFrame) {
        outgoingObjectUrlRef.current = previousOwnedObjectUrl ?? null;
        setOutgoingSwitchFrame({
          src: prevFrame.src,
          key: prevFrame.key,
          style: prevFrame.style
        });
        outgoingClearTimerRef.current = window.setTimeout(() => {
          outgoingClearTimerRef.current = null;
          setOutgoingSwitchFrame(null);
          if (outgoingObjectUrlRef.current) {
            schedulePreviewObjectUrlRevoke(outgoingObjectUrlRef.current);
            outgoingObjectUrlRef.current = null;
          }
        }, 220);
      } else {
        setOutgoingSwitchFrame(null);
        if (previousOwnedObjectUrl) {
          schedulePreviewObjectUrlRevoke(previousOwnedObjectUrl);
        }
      }

      setFailureReason(null);
      setSrcInvalidated(false);
      setContainedMediaStyle(nextStyle);
      setSrc(nextSrc);
      setInspectorFrame({
        src: nextSrc,
        key: nextKey,
        style: nextStyle,
        animateIn: shouldTransition
      });
      onMediaReadyRef.current?.(false);
    },
    [preserveNaturalFrame]
  );

  useEffect(() => {
    return () => {
      if (outgoingClearTimerRef.current !== null) {
        window.clearTimeout(outgoingClearTimerRef.current);
        outgoingClearTimerRef.current = null;
      }
      if (outgoingObjectUrlRef.current) {
        schedulePreviewObjectUrlRevoke(outgoingObjectUrlRef.current);
        outgoingObjectUrlRef.current = null;
      }
    };
  }, []);

  const enterFailure = useCallback(
    (reason: PreviewFailureReason) => {
      disposeAnimatedSession(true);
      if (pendingObjectUrlRef.current) {
        schedulePreviewObjectUrlRevoke(pendingObjectUrlRef.current);
        pendingObjectUrlRef.current = null;
      }
      if (objectUrlRef.current) {
        schedulePreviewObjectUrlRevoke(objectUrlRef.current);
        objectUrlRef.current = null;
      }
      activeInspectorFrameRef.current = null;
      setAnimatedView(null);
      setInspectorFrame(null);
      setOutgoingSwitchFrame(null);
      setPendingPreview(null);
      setSrcInvalidated(true);
      setContainedMediaStyle(undefined);
      setNaturalFrameStyle(undefined);
      setFailureReason(reason);
      onLoadingChange?.(false);
      onMediaReadyRef.current?.(true);
    },
    [disposeAnimatedSession, onLoadingChange]
  );

  useEffect(() => {
    return () => {
      disposeAnimatedSession(true);
      if (pendingObjectUrlRef.current) {
        schedulePreviewObjectUrlRevoke(pendingObjectUrlRef.current);
        pendingObjectUrlRef.current = null;
      }
      if (objectUrlRef.current) {
        schedulePreviewObjectUrlRevoke(objectUrlRef.current);
        objectUrlRef.current = null;
      }
    };
  }, [disposeAnimatedSession]);

  useEffect(() => {
    if (!animatedView || !animatedView.playing || suspended) {
      return undefined;
    }
    const session = animatedSessionRef.current;
    if (!session || session.frameCount < 2 || session.timeline.total <= 0) {
      return undefined;
    }
    let rafId = 0;
    let lastMs = 0;
    let cancelled = false;

    const tick = (now: number) => {
      rafId = 0;
      if (cancelled || animatedSessionRef.current !== session || !animatedPlayingRef.current) {
        return;
      }
      if (lastMs > 0) {
        const dtMs = Math.min(250, Math.max(0, now - lastMs)) * animatedSpeedRef.current;
        animatedElapsedMsRef.current += dtMs;
        if (animatedElapsedMsRef.current >= session.timeline.total) {
          if (animatedLoopRef.current) {
            animatedElapsedMsRef.current %= session.timeline.total;
          } else {
            animatedElapsedMsRef.current = Math.max(0, session.timeline.total - 1);
            const lastIdx = session.frameCount - 1;
            if (lastIdx !== animatedIndexRef.current) {
              paintAnimatedFrameIndex(lastIdx, true);
            }
            animatedPlayingRef.current = false;
            setAnimatedView((cur) => (cur ? { ...cur, playing: false } : null));
            notifyAnimatedSubscribers();
            return;
          }
        }
        const nextIdx = animatedFrameAt(session.timeline, animatedElapsedMsRef.current);
        if (nextIdx !== animatedIndexRef.current) {
          paintAnimatedFrameIndex(nextIdx, false);
        }
      }
      lastMs = now;
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [
    animatedView?.playing,
    animatedView?.sessionId,
    notifyAnimatedSubscribers,
    paintAnimatedFrameIndex,
    suspended
  ]);

  const commitBufferedPreview = (preview: PendingBufferedPreview, size: PreviewNaturalSize) => {
    if (pendingObjectUrlRef.current !== preview.src) {
      return;
    }
    const previousObjectUrl = objectUrlRef.current;
    const outgoingSource = activeAnimatedCanvasRef.current ?? activeImgRef.current;
    if ((previousObjectUrl !== preview.src || animatedSessionRef.current !== null) && outgoingSource) {
      onBeforeFrameReplaceRef.current?.(outgoingSource);
    }
    disposeAnimatedSession(true);
    flushSync(() => {
      objectUrlRef.current = preview.src;
      pendingObjectUrlRef.current = null;
      setAnimatedView(null);
      setContainedMediaStyle(undefined);
      setNaturalFrameStyle(naturalFrameStyleForSize(size));
      setSrcInvalidated(false);
      setSrc(preview.src);
      setPendingPreview(null);
      setFailureReason(null);
      onNaturalSize?.(size);
      onLoadingChange?.(false);
      onMediaReady?.(false);
    });
    if (previousObjectUrl && previousObjectUrl !== preview.src) {
      schedulePreviewObjectUrlRevoke(previousObjectUrl);
    }
  };

  useEffect(() => {
    if (deferLoad || suspended) {
      return undefined;
    }
    if (source === "thumbnail" && cachedThumbnailUrl) {
      let cancelled = false;
      onLoadingChange?.(false);
      if (!preserveNaturalFrame) {
        if (activeInspectorFrameRef.current?.src === cachedThumbnailUrl) {
          setFailureReason(null);
          return undefined;
        }
        const previousObjectUrl = objectUrlRef.current;
        void preloadImageObjectUrl(cachedThumbnailUrl)
          .then((naturalSize) => {
            if (cancelled) return;
            objectUrlRef.current = null;
            commitInspectorDisplaySrc(
              cachedThumbnailUrl,
              containedPreviewMediaStyle(naturalSize),
              previousObjectUrl
            );
          })
          .catch(() => {
            if (cancelled) return;
            objectUrlRef.current = null;
            commitInspectorDisplaySrc(cachedThumbnailUrl, undefined, previousObjectUrl);
          });
        return () => {
          cancelled = true;
        };
      }
      setFailureReason(null);
      setSrcInvalidated(false);
      setSrc(cachedThumbnailUrl);
      return undefined;
    }
    if (isEmptyMediaFile(media) && (source === "original" || !media.customThumbnailVersion)) {
      enterFailure("empty");
      return undefined;
    }
    let revoked = false;
    let objectUrl: string | null = null;
    onLoadingChange?.(true);
    if (preserveNaturalFrame) {
      setFailureReason(null);
    }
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
    let retryTimer: number | null = null;
    const clearRetryTimer = () => {
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
    };
    const runFetch = (retriesLeft: number) => {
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
        .then(async (blob) => {
          if (blob.size === 0) {
            throw new Error("empty preview image");
          }
          if (shouldUseBufferedSwap && isAnimatedFrameCandidateExtension(media.ext)) {
            const session = await AnimatedImageSession.open(blob, media.ext, controller.signal);
            if (revoked || controller.signal.aborted) {
              session?.dispose();
              return;
            }
            if (session !== null) {
              const firstBitmap =
                session.getCachedFrame(0) ??
                (await session.frame(0).catch(() => null));
              if (revoked || controller.signal.aborted || !firstBitmap) {
                session.dispose();
                return;
              }
              const outgoingSource = activeAnimatedCanvasRef.current ?? activeImgRef.current;
              if (outgoingSource) {
                onBeforeFrameReplaceRef.current?.(outgoingSource);
              }
              const previousObjectUrl = objectUrlRef.current;
              if (pendingObjectUrlRef.current) {
                schedulePreviewObjectUrlRevoke(pendingObjectUrlRef.current);
                pendingObjectUrlRef.current = null;
              }
              objectUrlRef.current = null;
              disposeAnimatedSession(false);
              animatedSessionRef.current = session;
              animatedMediaIdRef.current = media.id;
              animatedIndexRef.current = 0;
              animatedPlayingRef.current = true;
              animatedSpeedRef.current = 1;
              animatedLoopRef.current = true;
              animatedElapsedMsRef.current = 0;
              const nextSessionId = ++animatedSessionSeqRef.current;
              const nextNaturalSize = {
                naturalWidth: session.width,
                naturalHeight: session.height
              };
              const nextController = buildAnimatedController(session, media.id);
              notifyAnimatedSubscribers();
              if (!suspendedRef.current) {
                onAnimatedControllerChangeRef.current?.(nextController);
              }
              flushSync(() => {
                setPendingPreview(null);
                setSrc(null);
                setSrcInvalidated(false);
                setFailureReason(null);
                setContainedMediaStyle(undefined);
                setNaturalFrameStyle(naturalFrameStyleForSize(nextNaturalSize));
                setAnimatedView({
                  mediaId: media.id,
                  width: session.width,
                  height: session.height,
                  frameCount: session.frameCount,
                  playing: true,
                  sessionId: nextSessionId
                });
                onNaturalSize?.(nextNaturalSize);
                onLoadingChange?.(false);
                onMediaReady?.(false);
              });
              if (activeAnimatedCanvasRef.current) {
                drawAnimatedBitmap(
                  activeAnimatedCanvasRef.current,
                  firstBitmap,
                  session.width,
                  session.height
                );
              }
              if (previousObjectUrl) {
                schedulePreviewObjectUrlRevoke(previousObjectUrl);
              }
              if (session.frameCount > 1 && !session.getCachedFrame(1)) {
                void session.frame(1).catch(() => undefined);
              }
              if (typeof window !== "undefined") {
                window.dispatchEvent(new CustomEvent("mangoo:preview-backdrop-dirty"));
              }
              return;
            }
          }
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

          if (!preserveNaturalFrame) {
            // Decode the incoming bitmap before swapping so the outgoing frame stays solid and never flickers.
            return preloadImageObjectUrl(nextObjectUrl).then((naturalSize) => {
              if (revoked) {
                schedulePreviewObjectUrlRevoke(nextObjectUrl);
                return;
              }
              const previousObjectUrl = objectUrlRef.current;
              objectUrlRef.current = nextObjectUrl;
              setNaturalFrameStyle(undefined);
              commitInspectorDisplaySrc(
                nextObjectUrl,
                containedPreviewMediaStyle(naturalSize),
                previousObjectUrl
              );
              onLoadingChange?.(false);
            });
          }

          if (initialNaturalSize) {
            onNaturalSize?.(initialNaturalSize);
            setContainedMediaStyle(undefined);
            setNaturalFrameStyle({
              height: `${initialNaturalSize.naturalHeight}px`,
              width: `${initialNaturalSize.naturalWidth}px`
            });
          }
          const previousObjectUrl = objectUrlRef.current;
          if (
            source === "original" &&
            previousObjectUrl &&
            previousObjectUrl !== nextObjectUrl &&
            activeImgRef.current
          ) {
            onBeforeFrameReplaceRef.current?.(activeImgRef.current);
          }
          objectUrlRef.current = nextObjectUrl;
          setFailureReason(null);
          setSrcInvalidated(false);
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
              }
            })
            .catch(() => undefined);
        })
        .catch((cause) => {
          if (objectUrl && objectUrlRef.current !== objectUrl) {
            schedulePreviewObjectUrlRevoke(objectUrl);
            objectUrl = null;
          }
          if (revoked || controller.signal.aborted) {
            return;
          }
          const recoverable = isPreviewAbortError(cause) || isTransientPreviewError(cause);
          if (recoverable && retriesLeft > 0) {
            clearRetryTimer();
            retryTimer = window.setTimeout(() => {
              retryTimer = null;
              if (!revoked && !controller.signal.aborted) {
                runFetch(retriesLeft - 1);
              }
            }, 250);
            return;
          }
          if (recoverable && source === "original" && !preserveNaturalFrame) {
            // Inspector temporary original fallback while the thumbnail is pending:
            // avoid permanently stamping "corrupt" on a transient error.
            onLoadingChange?.(false);
            return;
          }
          enterFailure(isEmptyMediaFile(media) ? "empty" : "corrupt");
        });
    };
    runFetch(1);

    return () => {
      revoked = true;
      clearRetryTimer();
      controller.abort();
      if (objectUrl && objectUrlRef.current !== objectUrl) {
        if (pendingObjectUrlRef.current === objectUrl) {
          pendingObjectUrlRef.current = null;
        }
        schedulePreviewObjectUrlRevoke(objectUrl);
      }
    };
  }, [
    buildAnimatedController,
    cachedThumbnailUrl,
    commitInspectorDisplaySrc,
    contentVersion,
    deferLoad,
    disposeAnimatedSession,
    drawAnimatedBitmap,
    enterFailure,
    media.customThumbnailVersion,
    media.ext,
    media.height,
    media.id,
    media.size,
    media.width,
    notifyAnimatedSubscribers,
    onLoadingChange,
    onMediaReady,
    onNaturalSize,
    preserveNaturalFrame,
    shouldUseBufferedSwap,
    source,
    suspended,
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
        enterFailure("corrupt");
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
        } else {
          enterFailure("corrupt");
        }
      }}
      src={pendingPreview.src}
      style={pendingPreview.frameStyle}
    />
  ) : null;

  if (failureReason) {
    if (mediaPreviewKind(media) === "static-thumbnail" && !isEmptyMediaFile(media)) {
      return (
        <>
          <div
            className="preview-placeholder file-fallback"
            data-preview-source={source}
            style={effectiveFrameStyle}
          >
            <FileFormatArtwork file={media} />
          </div>
          {pendingImage}
        </>
      );
    }
    return (
      <>
        <div
          className="preview-placeholder failed"
          data-preview-failure-reason={failureReason}
          data-preview-source={source}
          role="status"
        >
          <PreviewFailureNotice file={media} reason={failureReason} />
        </div>
        {pendingImage}
      </>
    );
  }

  if (animatedView) {
    return (
      <>
        <div
          className="preview-placeholder ready"
          data-preview-source={source}
          style={effectiveFrameStyle}
        >
          <canvas
            aria-label={alt}
            className="preview-image preview-canvas preview-animated-canvas"
            data-animated-playing={animatedView.playing && !suspended ? "true" : "false"}
            data-preview-media-id={animatedView.mediaId}
            ref={handleAnimatedCanvasRef}
          />
        </div>
        {pendingImage}
      </>
    );
  }

  const src = srcInvalidated ? null : (!preserveNaturalFrame ? inspectorFrame?.src ?? loadedSrc : loadedSrc);
  const activeImageIncoming = !preserveNaturalFrame && Boolean(inspectorFrame?.animateIn);
  const activeImageKey = !preserveNaturalFrame && inspectorFrame ? inspectorFrame.key : undefined;

  return (
    <>
      <div
        className={
          src
            ? "preview-placeholder ready"
            : fallbackUrl
              ? "preview-placeholder pending preview-placeholder-image"
              : "preview-placeholder file-fallback"
        }
        data-preview-placeholder={!src && fallbackUrl ? "preview" : undefined}
        data-preview-source={source}
        data-preview-underlay-ready={!src && fallbackUrl ? "true" : undefined}
        style={effectiveFrameStyle}
      >
        {!src ? (
          fallbackUrl ? (
            <img alt={alt} className="preview-image preview-fallback-image" src={fallbackUrl} />
          ) : (
            <FileFormatArtwork file={media} />
          )
        ) : (
          <>
            {!preserveNaturalFrame && outgoingSwitchFrame && outgoingSwitchFrame.src !== src ? (
              <img
                alt=""
                aria-hidden="true"
                className="preview-image-outgoing"
                decoding="async"
                draggable={false}
                key={outgoingSwitchFrame.key}
                src={outgoingSwitchFrame.src}
                style={outgoingSwitchFrame.style}
              />
            ) : null}
            <img
              alt={alt}
              className="preview-image"
              data-preview-incoming={activeImageIncoming ? "true" : undefined}
              data-preview-media-id={media.id}
              decoding={preserveNaturalFrame ? "async" : "sync"}
              key={activeImageKey}
              onLoad={(event) => {
                const image = event.currentTarget;
                if (image.naturalWidth <= 0 || image.naturalHeight <= 0) {
                  enterFailure("corrupt");
                  return;
                }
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
                onMediaReady?.(false);
              }}
              onError={() => {
                enterFailure("corrupt");
              }}
              ref={activeImgRef}
              src={src}
              style={containedMediaStyle}
            />
          </>
        )}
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
    let timer: number | undefined;
    const commit = () => {
      const next = previewViewportLongPx();
      setValue((current) => (current === next ? current : next));
    };
    const onResize = () => {
      if (timer !== undefined) {
        window.clearTimeout(timer);
      }
      timer = window.setTimeout(() => {
        timer = undefined;
        commit();
      }, 140);
    };
    commit();
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      if (timer !== undefined) {
        window.clearTimeout(timer);
      }
    };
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
