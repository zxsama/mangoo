import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode
} from "react";
import type { MediaRecord, SaveTextPreviewResponse, ThumbnailResponse } from "@mangoo/core-client";
import {
  matchShortcut,
  useShortcutBindings
} from "../shortcuts/shortcutBindings";
import { MediaPreview } from "./MediaPreview";
import {
  DEFAULT_PREVIEW_RENDER_FILTER,
  type PreviewRenderFilter
} from "./previewRenderSettings";
import { documentKind } from "../media-grid/fileFormat";
import { PreviewScrubberBar, type ScrubberSource } from "./PreviewScrubberBar";
import {
  isPointerInScrubberRevealZone,
  SCRUBBER_HIDE_DELAY_MS,
  SCRUBBER_VIDEO_CONTROLS_EXCLUSION_PX
} from "./previewScrubber";
import { MediaLoadingIndicator, MediaLoadingRing } from "../loading/MediaLoadingRing";
import { DampedMotionAxis, normalizeWheelDelta } from "../../core/dampedMotion";
import { AnimationFramesGlyph } from "../../design/layoutModeGlyphs";
import { VideoPlaybackControls } from "./VideoPlaybackControls";
import { FrameStepperPanel, type FrameStepperSource } from "./FrameStepperPanel";
import type { AnimatedImageController } from "./animatedFrames";
import {
  attemptVideoAutoplay,
  bufferedProgress,
  clampSeekTime,
  EMPTY_VIDEO_PLAYBACK_SNAPSHOT,
  isAutoplayPolicyError,
  normalizeVolume,
  readPreferredVideoAudio,
  writePreferredVideoAudio,
  type VideoPlaybackSnapshot
} from "./videoPlayback";
import { writeSessionVideoPosition } from "./videoSessionPosition";
import {
  classifyVideoPointerGesture,
  pointerDisplacement,
  pointerDistance
} from "./previewPointerGesture";
import {
  DEFAULT_DOUBLE_PAGE_COVER_SOLO,
  DEFAULT_DOUBLE_PAGE_DIRECTION,
  DEFAULT_PREVIEW_READING_MODE,
  type DoublePageDirection,
  type PreviewReadingMode
} from "./previewReadingMode";
import { MangaScrollStage } from "./MangaScrollStage";
import { DoublePageSpreadStage } from "./DoublePageSpreadStage";
import {
  effectiveTransformedSize,
  IDENTITY_PREVIEW_IMAGE_TRANSFORM,
  isPreviewImageTransformIdentity,
  type ImageRotationQuarter,
  type PreviewImageTransform
} from "./previewImageTransform";
import {
  capturePreviewViewAnchor,
  clampPanForStage,
  resolvePreviewViewTransform,
  type PreviewViewAnchor
} from "./previewViewAnchor";
import { cancelActivePreviewEnterAnimation } from "./previewEnterAnimation";
import {
  resolveDoubleClickZoomTarget,
  resolvePostMeasureDoubleClickUpgrade
} from "./previewDoubleClickZoom";
import {
  captureModeTransitionHero,
  startModeTransitionFlip,
  type ActiveModeTransitionController,
  type ModeTransitionHeroSnapshot
} from "./previewModeTransition";

const DocumentPreview = lazy(() => import("./DocumentPreview"));

interface CentralPreviewStageProps {
  selectedMedia: MediaRecord;
  onSaveTextPreview?: (
    fileId: number,
    text: string,
    expectedContentVersion: string
  ) => Promise<SaveTextPreviewResponse>;
  onSetCover?: (fileId: number, image: Blob) => Promise<boolean>;
  thumbnail?: ThumbnailResponse;
  videoFrameRate?: number | null;
  onClosePreview: () => void;
  onPreviewPrevious: () => void;
  onPreviewNext: () => void;
  onPreviewMediaSettled: (mediaId: number) => void;
  onMeasuredMediaDimensions?: (mediaId: number, size: { width: number; height: number }) => void;
  onActiveVideoElementChange?: (element: HTMLVideoElement | null) => void;
  initialViewState: { mode: PreviewViewMode; scale: number };
  onViewStateChange: (state: { mode: PreviewViewMode; scale: number }) => void;
  onCommandChange: (
    commands: { reset: () => void; toggleActualSize: () => void } | null
  ) => void;
  onScrubTo: (index: number) => void;
  onToggleScrubberPinned: () => void;
  onScrubberDraggingChange?: (dragging: boolean) => void;
  scrubberCurrent: number;
  scrubberEnabled?: boolean;
  scrubberSource: ScrubberSource;
  scrubberPinned: boolean;
  scrubberTotal: number;
  scrubberDragging?: boolean;
  renderFilter?: PreviewRenderFilter;
  readingMode?: PreviewReadingMode;
  doublePageDirection?: DoublePageDirection;
  doublePageCoverSolo?: boolean;
  preservePosition?: boolean;
  imageTransform?: PreviewImageTransform;
  suppressTransformAnimation?: boolean;
  videoFullscreen?: boolean;
  onToggleVideoFullscreen?: (targetMedia?: MediaRecord | null) => void;
  onExitVideoFullscreen?: () => void;
  onMediaFrameReady?: (mediaId: number, contentVersion: string | null) => void;
  onMediaContextMenu?: (event: {
    item: MediaRecord;
    x: number;
    y: number;
    shiftKey: boolean;
    fromPreview?: boolean;
  }) => void;
  renderPageOverlay?: (media: MediaRecord) => ReactNode;
}

type PreviewViewMode = "fit-long-edge" | "actual";

type VisualOrientation = {
  rotationDeg: number;
  flipScaleX: number;
  flipScaleY: number;
};

type VideoPress = {
  lastX: number;
  lastY: number;
  pointerId: number;
  startPanX: number;
  startPanY: number;
  startX: number;
  startY: number;
};

export function CentralPreviewStage({
  selectedMedia,
  onSaveTextPreview,
  onSetCover,
  thumbnail,
  videoFrameRate = null,
  onClosePreview,
  onPreviewMediaSettled,
  onMeasuredMediaDimensions,
  onActiveVideoElementChange,
  onPreviewPrevious,
  onPreviewNext,
  initialViewState,
  onViewStateChange,
  onCommandChange,
  onScrubTo,
  onToggleScrubberPinned,
  onScrubberDraggingChange,
  scrubberCurrent,
  scrubberEnabled = true,
  scrubberSource,
  scrubberPinned,
  scrubberTotal,
  scrubberDragging = false,
  renderFilter = DEFAULT_PREVIEW_RENDER_FILTER,
  readingMode = DEFAULT_PREVIEW_READING_MODE,
  doublePageDirection = DEFAULT_DOUBLE_PAGE_DIRECTION,
  doublePageCoverSolo = DEFAULT_DOUBLE_PAGE_COVER_SOLO,
  preservePosition = false,
  imageTransform = IDENTITY_PREVIEW_IMAGE_TRANSFORM,
  suppressTransformAnimation = false,
  videoFullscreen = false,
  onToggleVideoFullscreen,
  onExitVideoFullscreen,
  onMediaFrameReady,
  onMediaContextMenu,
  renderPageOverlay
}: CentralPreviewStageProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const stageContainerRef = useRef<HTMLDivElement | null>(null);
  const stageContainerRectRef = useRef<DOMRect | null>(null);
  const transformRef = useRef<HTMLDivElement | null>(null);
  const motionWrapperRef = useRef<HTMLDivElement | null>(null);
  const outgoingCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const outgoingAnimRef = useRef<Animation | null>(null);
  const incomingAnimRef = useRef<Animation | null>(null);
  const modeTransitionCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const modeTransitionAnimRef = useRef<Animation | null>(null);
  const activeModeTransitionRef = useRef<ActiveModeTransitionController | null>(null);
  const previousReadingModeRef = useRef<PreviewReadingMode>(readingMode);
  const pendingModeSnapshotRef = useRef<HTMLCanvasElement | null>(null);
  const pendingModeHeroSnapshotRef = useRef<ModeTransitionHeroSnapshot | null>(null);
  const previousScrubberIndexRef = useRef<number>(scrubberCurrent);
  const navDirectionRef = useRef<-1 | 0 | 1>(0);
  if (previousScrubberIndexRef.current !== scrubberCurrent) {
    if (previousScrubberIndexRef.current > 0 && scrubberCurrent > 0) {
      navDirectionRef.current = scrubberCurrent > previousScrubberIndexRef.current ? 1 : -1;
    } else {
      navDirectionRef.current = 0;
    }
    previousScrubberIndexRef.current = scrubberCurrent;
  }
  const pendingDoubleClickZoomRef = useRef<{
    mediaId: number;
    clientX: number;
    clientY: number;
    needsNaturalUpgrade: boolean;
  } | null>(null);
  const scrubberDraggingRef = useRef(scrubberDragging);
  scrubberDraggingRef.current = scrubberDragging;
  const scrubberCurrentRef = useRef(scrubberCurrent);
  scrubberCurrentRef.current = scrubberCurrent;
  const pendingScrubJumpRef = useRef<{ targetIndex: number; armedAt: number } | null>(null);
  const handleScrubJumpStart = useCallback((targetIndex: number) => {
    pendingScrubJumpRef.current = { targetIndex, armedAt: performance.now() };
  }, []);
  const handleScrubJumpCancel = useCallback(() => {
    pendingScrubJumpRef.current = null;
  }, []);
  const consumePendingScrubJump = useCallback((targetIndex: number) => {
    const pending = pendingScrubJumpRef.current;
    if (
      pending !== null &&
      performance.now() - pending.armedAt <= SCRUB_CLICK_JUMP_TTL_MS &&
      pending.targetIndex === targetIndex
    ) {
      pendingScrubJumpRef.current = null;
      return true;
    }
    return false;
  }, []);
  const imageTransformRef = useRef<PreviewImageTransform>(imageTransform);
  imageTransformRef.current = imageTransform;
  const preservePositionRef = useRef(preservePosition);
  preservePositionRef.current = preservePosition;
  const preservedViewAnchorRef = useRef<PreviewViewAnchor | null>(null);
  const lastStageSizeRef = useRef<{ width: number; height: number } | null>(null);
  const scaleRef = useRef(1);
  const [renderedOrientation, setRenderedOrientation] = useState<VisualOrientation>(() =>
    orientationFromTransform(imageTransform)
  );
  const orientationRef = useRef<VisualOrientation>(renderedOrientation);

  // Snapshot the outgoing reading mode's visible media surfaces and persist
  // active video timestamps before React commits the new mode so switching
  // single/manga/double-page cross-dissolves smoothly with zero blank frames.
  if (
    previousReadingModeRef.current !== readingMode &&
    pendingModeHeroSnapshotRef.current === null &&
    stageContainerRef.current !== null
  ) {
    saveActiveStageVideoPositions(stageContainerRef.current);
    const backdrop = captureStageModeSnapshot(
      stageContainerRef.current,
      previousReadingModeRef.current === "single" ? orientationRef.current : undefined,
      previousReadingModeRef.current === "single" ? scaleRef.current : undefined
    );
    pendingModeSnapshotRef.current = backdrop;
    pendingModeHeroSnapshotRef.current = captureModeTransitionHero(
      stageContainerRef.current,
      selectedMedia.id,
      backdrop
    );
  }
  const lastReportedViewStateRef = useRef<{ mode: PreviewViewMode; scaleLabel: string; time: number }>({
    mode: initialViewState.mode,
    scaleLabel: "",
    time: 0
  });
  const documentType = documentKind(selectedMedia);
  // Drives the scrubber's auto-reveal: true while the pointer is within the
  // reveal band across the bottom of the stage, with a short hide grace delay.
  const [pointerNearBottom, setPointerNearBottom] = useState(false);
  const scrubberHideTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (scrubberHideTimerRef.current !== null) {
      window.clearTimeout(scrubberHideTimerRef.current);
      scrubberHideTimerRef.current = null;
    }
  }, []);

  function updatePointerNearBottom(nearBottom: boolean, immediate = false) {
    if (nearBottom) {
      if (scrubberHideTimerRef.current !== null) {
        window.clearTimeout(scrubberHideTimerRef.current);
        scrubberHideTimerRef.current = null;
      }
      setPointerNearBottom((current) => (current ? current : true));
      return;
    }
    if (immediate) {
      if (scrubberHideTimerRef.current !== null) {
        window.clearTimeout(scrubberHideTimerRef.current);
        scrubberHideTimerRef.current = null;
      }
      setPointerNearBottom((current) => (current ? false : current));
      return;
    }
    if (scrubberHideTimerRef.current !== null) return;
    scrubberHideTimerRef.current = window.setTimeout(() => {
      scrubberHideTimerRef.current = null;
      setPointerNearBottom(false);
    }, SCRUBBER_HIDE_DELAY_MS);
  }
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    x: number;
    y: number;
    moved: boolean;
  } | null>(null);
  const videoPressRef = useRef<VideoPress | null>(null);
  const autoplayAttemptRef = useRef<{ element: HTMLVideoElement; mediaId: number } | null>(null);
  const wheelZoomAxisRef = useRef(
    new DampedMotionAxis({
      acceleration: 0.35,
      accelerationDelta: 420,
      durationMs: 180
    })
  );
  const wheelZoomFrameRef = useRef(0);
  const wheelZoomLastFrameTimeRef = useRef(0);
  const wheelZoomAnchorRef = useRef<{ x: number; y: number } | null>(null);
  const transformAnimFrameRef = useRef(0);
  const { bindings } = useShortcutBindings();
  const [scale, setScale] = useState(initialViewState.scale);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [fitSyncTick, setFitSyncTick] = useState(0);
  const [previewReadyTick, setPreviewReadyTick] = useState(0);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [hasCommittedPreviewFrame, setHasCommittedPreviewFrame] = useState(false);
  const [committedMedia, setCommittedMedia] = useState<MediaRecord>(() => selectedMedia);
  const [previewDragging, setPreviewDragging] = useState(false);
  const [videoLoop, setVideoLoop] = useState(true);
  const videoLoopRef = useRef(videoLoop);
  videoLoopRef.current = videoLoop;
  const [videoElement, setVideoElement] = useState<HTMLVideoElement | null>(null);
  const [videoPlaybackRate, setVideoPlaybackRate] = useState(1);
  const [detectedVideoFps, setDetectedVideoFps] = useState<number | null>(null);
  const [animatedController, setAnimatedController] = useState<AnimatedImageController | null>(null);
  const animatedControllerRef = useRef<AnimatedImageController | null>(null);
  animatedControllerRef.current = animatedController;
  const [frameStepperOpen, setFrameStepperOpen] = useState(false);
  const isScrubbingVideoRef = useRef(false);
  const pendingVideoSeekRef = useRef<{ time: number; until: number } | null>(null);
  const videoBufferingRef = useRef(false);
  const modeTransitionWaitingRef = useRef(false);
  const modeTransitionFallbackTimerRef = useRef<number | null>(null);
  const [videoPlayback, setVideoPlayback] = useState<VideoPlaybackSnapshot>({
    ...EMPTY_VIDEO_PLAYBACK_SNAPSHOT
  });
  const [fullscreenControlsHidden, setFullscreenControlsHidden] = useState(false);
  const fullscreenIdleTimerRef = useRef<number | null>(null);
  const [measuredNaturalSize, setMeasuredNaturalSize] = useState<{
    mediaId: number;
    naturalHeight: number;
    naturalWidth: number;
  } | null>(null);
  const fittedMediaIdRef = useRef<number | null>(null);
  const committedMediaIdRef = useRef<number | null>(null);
  const appliedTransformRef = useRef<PreviewImageTransform>(imageTransform);
  const previewFailedRef = useRef(false);
  const lastCommittedNaturalSizeRef = useRef<{
    mediaId: number;
    naturalHeight: number;
    naturalWidth: number;
  } | null>(null);
  const panRef = useRef(pan);
  const measuredNaturalSizeRef = useRef(measuredNaturalSize);
  const [viewMode, setViewMode] = useState<PreviewViewMode>(initialViewState.mode);
  const viewModeRef = useRef(viewMode);
  const selectedMediaKindRef = useRef(selectedMedia.kind);
  selectedMediaKindRef.current = selectedMedia.kind;
  const applyTransformDom = useCallback(
    (
      nextPan: { x: number; y: number },
      nextScale: number,
      nextOrientation: VisualOrientation = orientationRef.current
    ) => {
      panRef.current = nextPan;
      scaleRef.current = nextScale;
      orientationRef.current = nextOrientation;
      const node = transformRef.current;
      if (node) {
        const alignedPan =
          selectedMediaKindRef.current === "video"
            ? snapVideoActualSizePan(
                nextPan,
                nextScale,
                nextOrientation,
                stageRef.current,
                node
              )
            : nextPan;
        node.style.transform = formatPreviewStageTransform(alignedPan, nextScale, nextOrientation);
      }
    },
    []
  );
  const reportViewState = useCallback(
    (nextMode: PreviewViewMode, nextScale: number, force = false) => {
      const now = performance.now();
      const label = previewScaleBucket(nextScale);
      const last = lastReportedViewStateRef.current;
      if (!force && last.mode === nextMode && last.scaleLabel === label) {
        return;
      }
      if (!force && last.mode === nextMode && now - last.time < 64) {
        return;
      }
      lastReportedViewStateRef.current = { mode: nextMode, scaleLabel: label, time: now };
      onViewStateChange({ mode: nextMode, scale: nextScale });
    },
    [onViewStateChange]
  );
  const currentNaturalDimensions = useCallback(
    (sizeOverride?: { naturalHeight: number; naturalWidth: number }) => {
      const measuredSize =
        measuredNaturalSizeRef.current?.mediaId === selectedMedia.id
          ? measuredNaturalSizeRef.current
          : measuredNaturalSize?.mediaId === selectedMedia.id
            ? measuredNaturalSize
            : null;
      return {
        width: sizeOverride?.naturalWidth ?? measuredSize?.naturalWidth ?? selectedMedia.width ?? 0,
        height: sizeOverride?.naturalHeight ?? measuredSize?.naturalHeight ?? selectedMedia.height ?? 0
      };
    },
    [measuredNaturalSize, selectedMedia.height, selectedMedia.id, selectedMedia.width]
  );
  const currentEffectiveDimensions = useCallback(
    (
      sizeOverride?: { naturalHeight: number; naturalWidth: number },
      rotationOverride?: ImageRotationQuarter
    ) => {
      const { width, height } = currentNaturalDimensions(sizeOverride);
      return effectiveTransformedSize(
        width,
        height,
        rotationOverride ?? imageTransformRef.current.rotation
      );
    },
    [currentNaturalDimensions]
  );
  const fitLongEdgeScaleForMedia = useCallback(
    (
      sizeOverride?: { naturalHeight: number; naturalWidth: number },
      rotationOverride?: ImageRotationQuarter
    ) => {
      const stage = stageRef.current;
      const { width, height } = currentEffectiveDimensions(sizeOverride, rotationOverride);
      return fitScaleForDimensions(stage, width, height);
    },
    [currentEffectiveDimensions]
  );
  const minScaleForCurrentMedia = useCallback(
    (
      sizeOverride?: { naturalHeight: number; naturalWidth: number },
      rotationOverride?: ImageRotationQuarter
    ) => {
      const { width, height } = currentEffectiveDimensions(sizeOverride, rotationOverride);
      return minInteractiveScaleFor(
        fitLongEdgeScaleForMedia(sizeOverride, rotationOverride),
        width,
        height
      );
    },
    [currentEffectiveDimensions, fitLongEdgeScaleForMedia]
  );
  const clampPanToStage = useCallback(
    (
      candidatePan: { x: number; y: number },
      candidateScale: number,
      rotationOverride?: ImageRotationQuarter
    ) => {
      const stageSize = measureStageDimensions(stageRef.current);
      if (!stageSize) return candidatePan;
      const { width: effectiveW, height: effectiveH } = currentEffectiveDimensions(
        undefined,
        rotationOverride
      );
      if (effectiveW <= 0 || effectiveH <= 0) return candidatePan;
      return clampPanForStage(
        candidatePan,
        effectiveW * candidateScale,
        effectiveH * candidateScale,
        stageSize.width,
        stageSize.height
      );
    },
    [currentEffectiveDimensions]
  );
  const captureCurrentViewAnchor = useCallback(
    (
      candidatePan: { x: number; y: number },
      candidateScale: number,
      options?: {
        sizeOverride?: { naturalHeight: number; naturalWidth: number };
        rotationOverride?: ImageRotationQuarter;
      }
    ) => {
      const stageSize = measureStageDimensions(stageRef.current);
      if (!stageSize) return;
      const { width: effectiveW, height: effectiveH } = currentEffectiveDimensions(
        options?.sizeOverride,
        options?.rotationOverride
      );
      const fitScale = fitScaleForDimensions(stageRef.current, effectiveW, effectiveH);
      if (!fitScale) return;
      const anchor = capturePreviewViewAnchor({
        pan: candidatePan,
        scale: candidateScale,
        fitScale,
        effectiveWidth: effectiveW,
        effectiveHeight: effectiveH,
        stageWidth: stageSize.width,
        stageHeight: stageSize.height
      });
      if (anchor) {
        preservedViewAnchorRef.current = anchor;
      }
    },
    [currentEffectiveDimensions]
  );
  const resolveTransformFromAnchor = useCallback(
    (
      anchor: PreviewViewAnchor,
      sizeOverride?: { naturalHeight: number; naturalWidth: number },
      rotationOverride?: ImageRotationQuarter
    ) => {
      const stageSize = measureStageDimensions(stageRef.current);
      if (!stageSize) return null;
      const { width: effectiveW, height: effectiveH } = currentEffectiveDimensions(
        sizeOverride,
        rotationOverride
      );
      const fitScale = fitScaleForDimensions(stageRef.current, effectiveW, effectiveH);
      if (!fitScale) return null;
      return resolvePreviewViewTransform({
        anchor,
        effectiveWidth: effectiveW,
        effectiveHeight: effectiveH,
        fitScale,
        minScale: minInteractiveScaleFor(fitScale, effectiveW, effectiveH),
        maxScale: MAX_PREVIEW_SCALE,
        stageWidth: stageSize.width,
        stageHeight: stageSize.height
      });
    },
    [currentEffectiveDimensions]
  );
  const cancelTransformAnimation = useCallback(() => {
    if (transformAnimFrameRef.current) {
      window.cancelAnimationFrame(transformAnimFrameRef.current);
      transformAnimFrameRef.current = 0;
    }
  }, []);

  const animateTransformTo = useCallback(
    (
      targetPan: { x: number; y: number },
      targetScale: number,
      targetMode: PreviewViewMode,
      targetOrientation: VisualOrientation = orientationRef.current,
      options?: {
        immediate?: boolean;
        startRotationDeg?: number;
        rotationForAnchor?: ImageRotationQuarter;
      }
    ) => {
      cancelTransformAnimation();
      if (targetMode === "actual" || Math.hypot(targetPan.x, targetPan.y) > 1.5) {
        captureCurrentViewAnchor(targetPan, targetScale, {
          rotationOverride: options?.rotationForAnchor
        });
      } else {
        preservedViewAnchorRef.current = null;
      }
      const reducedMotion =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const startPan = panRef.current;
      const startScale = scaleRef.current;
      const startOrientation: VisualOrientation = {
        rotationDeg: options?.startRotationDeg ?? orientationRef.current.rotationDeg,
        flipScaleX: orientationRef.current.flipScaleX,
        flipScaleY: orientationRef.current.flipScaleY
      };
      if (
        options?.immediate ||
        reducedMotion ||
        (Math.abs(targetPan.x - startPan.x) < 0.5 &&
          Math.abs(targetPan.y - startPan.y) < 0.5 &&
          Math.abs(targetScale - startScale) < 0.002 &&
          Math.abs(targetOrientation.rotationDeg - startOrientation.rotationDeg) < 0.05 &&
          Math.abs(targetOrientation.flipScaleX - startOrientation.flipScaleX) < 0.002 &&
          Math.abs(targetOrientation.flipScaleY - startOrientation.flipScaleY) < 0.002)
      ) {
        applyTransformDom(targetPan, targetScale, targetOrientation);
        viewModeRef.current = targetMode;
        setPan(targetPan);
        setScale(targetScale);
        setViewMode(targetMode);
        setRenderedOrientation(targetOrientation);
        reportViewState(targetMode, targetScale, true);
        return;
      }
      const startTime = performance.now();
      const durationMs = 200;
      viewModeRef.current = targetMode;
      const tick = (now: number) => {
        const t = Math.min(1, (now - startTime) / durationMs);
        const eased = 1 - (1 - t) * (1 - t) * (1 - t);
        const currentPan = {
          x: startPan.x + (targetPan.x - startPan.x) * eased,
          y: startPan.y + (targetPan.y - startPan.y) * eased
        };
        const currentScale = startScale + (targetScale - startScale) * eased;
        const rawFlipX =
          startOrientation.flipScaleX +
          (targetOrientation.flipScaleX - startOrientation.flipScaleX) * eased;
        const rawFlipY =
          startOrientation.flipScaleY +
          (targetOrientation.flipScaleY - startOrientation.flipScaleY) * eased;
        const currentOrientation: VisualOrientation =
          t < 1
            ? {
                rotationDeg:
                  startOrientation.rotationDeg +
                  (targetOrientation.rotationDeg - startOrientation.rotationDeg) * eased,
                flipScaleX: avoidSingularScale(rawFlipX),
                flipScaleY: avoidSingularScale(rawFlipY)
              }
            : targetOrientation;
        applyTransformDom(currentPan, currentScale, currentOrientation);
        if (t < 1) {
          reportViewState(targetMode, currentScale, false);
          transformAnimFrameRef.current = window.requestAnimationFrame(tick);
        } else {
          transformAnimFrameRef.current = 0;
          setPan(targetPan);
          setScale(targetScale);
          setViewMode(targetMode);
          setRenderedOrientation(targetOrientation);
          reportViewState(targetMode, targetScale, true);
        }
      };
      transformAnimFrameRef.current = window.requestAnimationFrame(tick);
    },
    [applyTransformDom, cancelTransformAnimation, captureCurrentViewAnchor, reportViewState]
  );

  useLayoutEffect(() => {
    if (previewFailedRef.current) return;
    if (committedMediaIdRef.current !== selectedMedia.id) return;
    const prevTransform = appliedTransformRef.current;
    if (transformsEqual(prevTransform, imageTransform)) return;
    appliedTransformRef.current = imageTransform;

    const targetOrientation = orientationFromTransform(imageTransform);
    const immediate = suppressTransformAnimation;
    const nextFitScale = fitLongEdgeScaleForMedia(undefined, imageTransform.rotation);
    const prevFitScale = fitLongEdgeScaleForMedia(undefined, prevTransform.rotation);

    const targetMode: PreviewViewMode = viewModeRef.current;
    let targetScale = scaleRef.current;
    let targetPan = panRef.current;

    if (targetMode === "fit-long-edge") {
      targetScale = nextFitScale ?? scaleRef.current;
      const anchored =
        preservePositionRef.current && preservedViewAnchorRef.current
          ? resolveTransformFromAnchor(
              { ...preservedViewAnchorRef.current, zoomMultiple: 1 },
              undefined,
              imageTransform.rotation
            )
          : null;
      targetPan = anchored ? anchored.pan : { x: 0, y: 0 };
    } else if (immediate) {
      targetScale = clampScale(
        scaleRef.current,
        minScaleForCurrentMedia(undefined, imageTransform.rotation)
      );
      targetPan = clampPanToStage(panRef.current, targetScale, imageTransform.rotation);
    } else {
      const minScale = minScaleForCurrentMedia(undefined, imageTransform.rotation);
      if (prevFitScale && prevFitScale > 0 && nextFitScale && nextFitScale > 0) {
        const zoomRatio = scaleRef.current / prevFitScale;
        targetScale = clampScale(zoomRatio * nextFitScale, minScale);
      } else {
        targetScale = clampScale(scaleRef.current, minScale);
      }
      const ratio = targetScale / Math.max(0.0001, scaleRef.current);
      targetPan = clampPanToStage(
        { x: panRef.current.x * ratio, y: panRef.current.y * ratio },
        targetScale,
        imageTransform.rotation
      );
    }

    let startRotationDeg = orientationRef.current.rotationDeg;
    if (
      !immediate &&
      isPreviewImageTransformIdentity(imageTransform) &&
      imageTransform.visualRotationDeg === 0 &&
      Math.abs(startRotationDeg) > 180
    ) {
      startRotationDeg -= Math.round(startRotationDeg / 360) * 360;
    }

    animateTransformTo(targetPan, targetScale, targetMode, targetOrientation, {
      immediate,
      startRotationDeg,
      rotationForAnchor: imageTransform.rotation
    });
  }, [
    animateTransformTo,
    clampPanToStage,
    fitLongEdgeScaleForMedia,
    imageTransform,
    minScaleForCurrentMedia,
    resolveTransformFromAnchor,
    selectedMedia.id,
    suppressTransformAnimation
  ]);

  const resetTransform = useCallback(() => {
    const nextScale = fitLongEdgeScaleForMedia() ?? 1;
    animateTransformTo({ x: 0, y: 0 }, nextScale, "fit-long-edge");
    setFitSyncTick((value) => value + 1);
    dragRef.current = null;
    videoPressRef.current = null;
    setPreviewDragging(false);
  }, [animateTransformTo, fitLongEdgeScaleForMedia]);

  useLayoutEffect(() => {
    if (!document.activeElement?.closest(".preview-scrubber")) {
      stageRef.current?.focus({ preventScroll: true });
    }
    dragRef.current = null;
    videoPressRef.current = null;
    setPreviewDragging(false);
  }, [selectedMedia.id]);

  useEffect(() => {
    measuredNaturalSizeRef.current = measuredNaturalSize;
  }, [measuredNaturalSize]);

  useEffect(() => {
    viewModeRef.current = viewMode;
  }, [viewMode]);

  useEffect(() => {
    scaleRef.current = scale;
  }, [scale]);

  useEffect(() => {
    panRef.current = pan;
  }, [pan]);

  useEffect(() => {
    const pendingJump = pendingScrubJumpRef.current;
    if (
      pendingJump !== null &&
      (performance.now() - pendingJump.armedAt > SCRUB_CLICK_JUMP_TTL_MS ||
        (scrubberCurrentRef.current > 0 && scrubberCurrentRef.current - 1 !== pendingJump.targetIndex))
    ) {
      pendingScrubJumpRef.current = null;
    }
    if (fittedMediaIdRef.current !== selectedMedia.id) {
      fittedMediaIdRef.current = null;
    }
    if (committedMediaIdRef.current !== selectedMedia.id) {
      previewFailedRef.current = false;
    }
    autoplayAttemptRef.current = null;
    videoBufferingRef.current = false;
    setDetectedVideoFps(null);
    setVideoPlaybackRate(1);
    setMeasuredNaturalSize((current) =>
      current?.mediaId === selectedMedia.id ? current : null
    );
    measuredNaturalSizeRef.current =
      measuredNaturalSizeRef.current?.mediaId === selectedMedia.id
        ? measuredNaturalSizeRef.current
        : null;
  }, [selectedMedia.id]);

  useLayoutEffect(() => {
    if (
      hasCommittedPreviewFrame ||
      fittedMediaIdRef.current !== null ||
      previewFailedRef.current ||
      viewModeRef.current !== "fit-long-edge"
    ) {
      return;
    }
    if (
      !selectedMedia.width ||
      !selectedMedia.height ||
      selectedMedia.width <= 0 ||
      selectedMedia.height <= 0
    ) {
      return;
    }
    const effective = effectiveTransformedSize(
      selectedMedia.width,
      selectedMedia.height,
      imageTransform.rotation
    );
    const preFitScale = fitScaleForDimensions(stageRef.current, effective.width, effective.height);
    if (preFitScale === null || Math.abs(preFitScale - scaleRef.current) < 0.0001) {
      return;
    }
    applyTransformDom({ x: 0, y: 0 }, preFitScale);
    setScale(preFitScale);
    setPan({ x: 0, y: 0 });
  }, [
    applyTransformDom,
    hasCommittedPreviewFrame,
    imageTransform.rotation,
    selectedMedia.height,
    selectedMedia.id,
    selectedMedia.width
  ]);

  useEffect(() => {
    if (!videoElement || Number(videoElement.dataset.previewMediaId) !== committedMedia.id) {
      setVideoPlayback({ ...EMPTY_VIDEO_PLAYBACK_SNAPSHOT, loop: videoLoopRef.current });
    }
  }, [committedMedia.id, videoElement]);

  useEffect(() => {
    const container = stageContainerRef.current;
    if (!container) return undefined;
    const measure = () => {
      stageContainerRectRef.current = container.getBoundingClientRect();
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(container);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [documentType]);

  const onActiveVideoElementChangeRef = useRef(onActiveVideoElementChange);
  onActiveVideoElementChangeRef.current = onActiveVideoElementChange;
  const handleVideoElementChange = useCallback((element: HTMLVideoElement | null) => {
    if (element) {
      element.loop = videoLoopRef.current;
    }
    setVideoElement(element);
    onActiveVideoElementChangeRef.current?.(element);
  }, []);
  useEffect(() => () => {
    onActiveVideoElementChangeRef.current?.(null);
  }, []);

  const syncVideoPlayback = useCallback((element: HTMLVideoElement) => {
    setVideoPlayback((current) => {
      const pendingSeek = pendingVideoSeekRef.current;
      const now = performance.now();
      const lockTime =
        isScrubbingVideoRef.current ||
        (pendingSeek !== null && now < pendingSeek.until);
      const nextTime =
        lockTime && pendingSeek !== null
          ? pendingSeek.time
          : Number.isFinite(element.currentTime)
            ? Math.max(0, element.currentTime)
            : 0;
      if (pendingSeek !== null && !isScrubbingVideoRef.current && now >= pendingSeek.until) {
        pendingVideoSeekRef.current = null;
      }
      const nextDuration = Number.isFinite(element.duration) ? Math.max(0, element.duration) : 0;
      const nextBufferedFraction = bufferedProgress(element.buffered, nextTime, nextDuration);
      const nextBuffering = videoBufferingRef.current;
      const nextLoop = element.loop;
      const nextMuted = element.muted;
      const nextPlaying = !element.paused && !element.ended;
      const nextVolume = normalizeVolume(element.volume);
      if (
        current.duration === nextDuration &&
        current.loop === nextLoop &&
        current.muted === nextMuted &&
        current.playing === nextPlaying &&
        current.volume === nextVolume &&
        Boolean(current.buffering) === nextBuffering &&
        Math.abs(current.currentTime - nextTime) < 0.001 &&
        Math.abs((current.bufferedFraction ?? 0) - nextBufferedFraction) < 0.002
      ) {
        return current;
      }
      return {
        autoplayBlocked: current.autoplayBlocked,
        bufferedFraction: nextBufferedFraction,
        buffering: nextBuffering,
        currentTime: nextTime,
        duration: nextDuration,
        loop: nextLoop,
        muted: nextMuted,
        playing: nextPlaying,
        volume: nextVolume
      };
    });
  }, []);

  const toggleVideoLoop = useCallback(() => {
    setVideoLoop((current) => {
      const next = !current;
      if (videoElement) {
        videoElement.loop = next;
        syncVideoPlayback(videoElement);
      } else {
        setVideoPlayback((snapshot) => ({ ...snapshot, loop: next }));
      }
      return next;
    });
  }, [syncVideoPlayback, videoElement]);

  useEffect(() => {
    if (!videoElement) {
      videoBufferingRef.current = false;
      return undefined;
    }
    videoBufferingRef.current = videoElement.readyState < 2 && !videoElement.ended;
    const sync = () => syncVideoPlayback(videoElement);
    const onBufferingStart = () => {
      videoBufferingRef.current = true;
      syncVideoPlayback(videoElement);
    };
    const onBufferingClear = () => {
      videoBufferingRef.current = false;
      syncVideoPlayback(videoElement);
    };
    const onTimeUpdate = () => {
      if (videoBufferingRef.current && videoElement.readyState >= 3) {
        videoBufferingRef.current = false;
      }
      syncVideoPlayback(videoElement);
    };
    const onSeeked = () => {
      if (!isScrubbingVideoRef.current) {
        pendingVideoSeekRef.current = null;
      }
      videoBufferingRef.current = false;
      syncVideoPlayback(videoElement);
    };
    const onRateChange = () => {
      const rate = Number.isFinite(videoElement.playbackRate) && videoElement.playbackRate > 0
        ? videoElement.playbackRate
        : 1;
      setVideoPlaybackRate(rate);
    };
    const syncEvents = [
      "durationchange",
      "loadedmetadata",
      "pause",
      "play",
      "progress",
      "volumechange"
    ] as const;
    const bufferingStartEvents = ["loadstart", "seeking", "waiting"] as const;
    const bufferingClearEvents = [
      "canplay",
      "canplaythrough",
      "ended",
      "error",
      "loadeddata",
      "playing"
    ] as const;
    syncEvents.forEach((eventName) => videoElement.addEventListener(eventName, sync));
    bufferingStartEvents.forEach((eventName) =>
      videoElement.addEventListener(eventName, onBufferingStart)
    );
    bufferingClearEvents.forEach((eventName) =>
      videoElement.addEventListener(eventName, onBufferingClear)
    );
    videoElement.addEventListener("timeupdate", onTimeUpdate);
    videoElement.addEventListener("seeked", onSeeked);
    videoElement.addEventListener("ratechange", onRateChange);
    sync();
    onRateChange();
    return () => {
      syncEvents.forEach((eventName) => videoElement.removeEventListener(eventName, sync));
      bufferingStartEvents.forEach((eventName) =>
        videoElement.removeEventListener(eventName, onBufferingStart)
      );
      bufferingClearEvents.forEach((eventName) =>
        videoElement.removeEventListener(eventName, onBufferingClear)
      );
      videoElement.removeEventListener("timeupdate", onTimeUpdate);
      videoElement.removeEventListener("seeked", onSeeked);
      videoElement.removeEventListener("ratechange", onRateChange);
    };
  }, [syncVideoPlayback, videoElement]);

  // Measure real frame rate via requestVideoFrameCallback when metadata lacks frameRate.
  useEffect(() => {
    if (
      !videoElement ||
      (typeof videoFrameRate === "number" && Number.isFinite(videoFrameRate) && videoFrameRate > 0)
    ) {
      return undefined;
    }
    type RvfcMeta = { mediaTime: number };
    type RvfcVideo = HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: (now: number, meta: RvfcMeta) => void) => number;
      cancelVideoFrameCallback?: (id: number) => void;
    };
    const rvfcVideo = videoElement as RvfcVideo;
    if (typeof rvfcVideo.requestVideoFrameCallback !== "function") {
      return undefined;
    }
    let disposed = false;
    let handle: number | null = null;
    let lastMediaTime: number | null = null;
    const deltas: number[] = [];

    const onFrame = (_now: number, meta: RvfcMeta) => {
      handle = null;
      if (disposed) return;
      if (lastMediaTime !== null) {
        const dt = meta.mediaTime - lastMediaTime;
        if (dt > 0.004 && dt < 0.2) {
          deltas.push(dt);
        }
      }
      lastMediaTime = meta.mediaTime;
      if (deltas.length >= 4) {
        const sorted = [...deltas].sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)];
        const rawFps = 1 / median;
        const standards = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 120];
        const snapped = standards.find((candidate) => Math.abs(candidate - rawFps) / candidate < 0.025);
        setDetectedVideoFps(snapped ?? Math.round(rawFps * 100) / 100);
        return;
      }
      handle = rvfcVideo.requestVideoFrameCallback!(onFrame);
    };

    handle = rvfcVideo.requestVideoFrameCallback(onFrame);
    return () => {
      disposed = true;
      if (handle !== null && typeof rvfcVideo.cancelVideoFrameCallback === "function") {
        try {
          rvfcVideo.cancelVideoFrameCallback(handle);
        } catch {
          // Ignore stale callback handle.
        }
      }
    };
  }, [videoElement, videoFrameRate]);

  useEffect(() => {
    if (!videoElement || selectedMedia.kind !== "video") return;
    if (Number(videoElement.dataset.previewMediaId) !== selectedMedia.id) return;
    if (
      autoplayAttemptRef.current?.element === videoElement &&
      autoplayAttemptRef.current.mediaId === selectedMedia.id
    ) {
      return;
    }
    autoplayAttemptRef.current = { element: videoElement, mediaId: selectedMedia.id };
    let cancelled = false;
    let detachUnlock: (() => void) | null = null;
    const preferredAudio = readPreferredVideoAudio();
    void attemptVideoAutoplay(videoElement, {
      preferredMuted: preferredAudio.muted,
      preferredVolume: preferredAudio.volume
    }).then((result) => {
      if (cancelled || autoplayAttemptRef.current?.element !== videoElement) return;
      syncVideoPlayback(videoElement);
      setVideoPlayback((current) => ({
        ...current,
        autoplayBlocked: result === "blocked"
      }));
      if (result === "playing-muted" && !preferredAudio.muted) {
        const unlockOnGesture = () => {
          detachUnlock?.();
          detachUnlock = null;
          if (cancelled || !videoElement.isConnected) return;
          const latestPreferred = readPreferredVideoAudio();
          if (latestPreferred.muted) return;
          videoElement.volume = latestPreferred.volume;
          videoElement.muted = false;
          if (videoElement.paused && !videoElement.ended) {
            void videoElement.play().catch(() => undefined);
          }
          syncVideoPlayback(videoElement);
        };
        window.addEventListener("pointerdown", unlockOnGesture, { capture: true, once: true });
        window.addEventListener("keydown", unlockOnGesture, { capture: true, once: true });
        detachUnlock = () => {
          window.removeEventListener("pointerdown", unlockOnGesture, true);
          window.removeEventListener("keydown", unlockOnGesture, true);
        };
      }
    });
    return () => {
      cancelled = true;
      detachUnlock?.();
    };
  }, [selectedMedia.id, selectedMedia.kind, syncVideoPlayback, videoElement]);

  const toggleVideoPlayback = useCallback(async () => {
    if (!videoElement) return;
    if (!videoElement.paused && !videoElement.ended) {
      videoElement.pause();
      return;
    }
    const preferredAudio = readPreferredVideoAudio();
    if (!preferredAudio.muted && videoElement.muted) {
      videoElement.volume = preferredAudio.volume;
      videoElement.muted = false;
    }
    try {
      await videoElement.play();
      syncVideoPlayback(videoElement);
      setVideoPlayback((current) => ({ ...current, autoplayBlocked: false }));
    } catch (error) {
      if (isAutoplayPolicyError(error) && !videoElement.muted) {
        try {
          videoElement.muted = true;
          await videoElement.play();
          syncVideoPlayback(videoElement);
          setVideoPlayback((current) => ({ ...current, autoplayBlocked: false }));
          return;
        } catch (mutedError) {
          setVideoPlayback((current) => ({
            ...current,
            autoplayBlocked: isAutoplayPolicyError(mutedError)
          }));
          return;
        }
      }
      setVideoPlayback((current) => ({
        ...current,
        autoplayBlocked: isAutoplayPolicyError(error)
      }));
    }
  }, [syncVideoPlayback, videoElement]);

  const handleVideoSeekStart = useCallback(() => {
    isScrubbingVideoRef.current = true;
  }, []);

  const seekVideo = useCallback((time: number, options?: { commit?: boolean }) => {
    if (!videoElement) return;
    const clamped = clampSeekTime(time, videoElement.duration);
    pendingVideoSeekRef.current = {
      time: clamped,
      until: performance.now() + (options?.commit ? 300 : 1200)
    };
    setVideoPlayback((current) => ({ ...current, currentTime: clamped }));
    if (typeof videoElement.fastSeek === "function" && options?.commit === false) {
      try {
        videoElement.fastSeek(clamped);
        return;
      } catch {
        // Fallback to precise currentTime assignment.
      }
    }
    videoElement.currentTime = clamped;
  }, [videoElement]);

  const handleVideoSeekEnd = useCallback((time: number) => {
    isScrubbingVideoRef.current = false;
    if (!videoElement) {
      pendingVideoSeekRef.current = null;
      return;
    }
    const clamped = clampSeekTime(time, videoElement.duration);
    pendingVideoSeekRef.current = { time: clamped, until: performance.now() + 300 };
    videoElement.currentTime = clamped;
    setVideoPlayback((current) => ({ ...current, currentTime: clamped }));
  }, [videoElement]);

  const toggleVideoMuted = useCallback(() => {
    if (!videoElement) return;
    const nextMuted = !videoElement.muted;
    videoElement.muted = nextMuted;
    if (!nextMuted && videoElement.volume === 0) {
      const preferred = readPreferredVideoAudio();
      videoElement.volume = preferred.volume > 0 ? preferred.volume : 1;
    }
    writePreferredVideoAudio({ muted: nextMuted, volume: normalizeVolume(videoElement.volume) });
    syncVideoPlayback(videoElement);
  }, [syncVideoPlayback, videoElement]);

  const changeVideoVolume = useCallback((volume: number) => {
    if (!videoElement) return;
    const nextVolume = normalizeVolume(volume);
    videoElement.volume = nextVolume;
    videoElement.muted = nextVolume === 0;
    writePreferredVideoAudio({ muted: nextVolume === 0, volume: nextVolume > 0 ? nextVolume : readPreferredVideoAudio().volume });
    syncVideoPlayback(videoElement);
  }, [syncVideoPlayback, videoElement]);

  const knownVideoFps =
    typeof videoFrameRate === "number" && Number.isFinite(videoFrameRate) && videoFrameRate > 0 && videoFrameRate <= 240
      ? videoFrameRate
      : detectedVideoFps;
  const effectiveVideoFps = knownVideoFps ?? 30;
  const videoFpsEstimated = knownVideoFps === null;

  const seekVideoFrame = useCallback(
    (frameIndex: number) => {
      if (!videoElement) return;
      const duration = Number.isFinite(videoElement.duration) && videoElement.duration > 0 ? videoElement.duration : 0;
      if (duration <= 0) return;
      if (!videoElement.paused) {
        videoElement.pause();
      }
      const totalFrames = Math.max(1, Math.round(duration * effectiveVideoFps));
      const clampedFrame = Math.max(0, Math.min(totalFrames - 1, Math.round(frameIndex)));
      const targetTime =
        clampedFrame <= 0
          ? 0
          : Math.min(Math.max(0, duration - 0.001), (clampedFrame + 0.05) / effectiveVideoFps);
      pendingVideoSeekRef.current = { time: targetTime, until: performance.now() + 300 };
      videoElement.currentTime = targetTime;
      setVideoPlayback((current) => ({ ...current, currentTime: targetTime, playing: false }));
      window.dispatchEvent(new CustomEvent("mangoo:preview-backdrop-dirty"));
    },
    [effectiveVideoFps, videoElement]
  );

  const stepVideoFrame = useCallback(
    (delta: number) => {
      if (!videoElement) return;
      const duration = Number.isFinite(videoElement.duration) && videoElement.duration > 0 ? videoElement.duration : 0;
      if (duration <= 0) return;
      if (!videoElement.paused) {
        videoElement.pause();
      }
      const totalFrames = Math.max(1, Math.round(duration * effectiveVideoFps));
      const now = performance.now();
      const baseTime =
        pendingVideoSeekRef.current !== null && now < pendingVideoSeekRef.current.until
          ? pendingVideoSeekRef.current.time
          : Number.isFinite(videoElement.currentTime)
            ? videoElement.currentTime
            : 0;
      const currentFrame = Math.max(0, Math.min(totalFrames - 1, Math.round(baseTime * effectiveVideoFps)));
      const nextFrame = videoLoopRef.current
        ? (((currentFrame + delta) % totalFrames) + totalFrames) % totalFrames
        : Math.max(0, Math.min(totalFrames - 1, currentFrame + delta));
      seekVideoFrame(nextFrame);
    },
    [effectiveVideoFps, seekVideoFrame, videoElement]
  );

  const changeVideoPlaybackRate = useCallback(
    (nextRate: number) => {
      if (!videoElement || !Number.isFinite(nextRate) || nextRate <= 0) return;
      videoElement.playbackRate = nextRate;
      setVideoPlaybackRate(nextRate);
    },
    [videoElement]
  );

  const stepActiveFrame = useCallback(
    (delta: number) => {
      if (videoElement && selectedMediaKindRef.current === "video") {
        stepVideoFrame(delta);
        return;
      }
      const animated = animatedControllerRef.current;
      if (animated) {
        animated.step(delta);
      }
    },
    [stepVideoFrame, videoElement]
  );

  useEffect(() => {
    let cancelled = false;
    let frame = 0;
    let attempts = 0;

    function requestSync() {
      if (frame) {
        window.cancelAnimationFrame(frame);
      }
      frame = window.requestAnimationFrame(syncFitLongEdge);
    }

    function syncFitLongEdge() {
      if (cancelled || viewModeRef.current !== "fit-long-edge" || previewFailedRef.current) return;
      if (transformAnimFrameRef.current !== 0) return;
      // Keep the previous frame's scale while the next image is buffered. If
      // metadata from the next media item is used here, the visible old image
      // is resized before the atomic preview swap and briefly appears warped.
      if (fittedMediaIdRef.current !== selectedMedia.id) return;
      frame = 0;
      const nextScale = fitLongEdgeScaleForMedia();
      if (nextScale !== null) {
        if (preservePositionRef.current && preservedViewAnchorRef.current) {
          const anchored = resolveTransformFromAnchor({
            ...preservedViewAnchorRef.current,
            zoomMultiple: 1
          });
          const anchoredPan = anchored ? anchored.pan : { x: 0, y: 0 };
          applyTransformDom(anchoredPan, nextScale);
          setScale(nextScale);
          setPan(anchoredPan);
          return;
        }
        applyTransformDom({ x: 0, y: 0 }, nextScale);
        let fitPanX = 0;
        let fitPanY = 0;
        const stage = stageRef.current;
        const node = transformRef.current;
        if (stage && node) {
          const sRect = stage.getBoundingClientRect();
          const nRect = node.getBoundingClientRect();
          if (nRect.width > 0 && nRect.height > 0) {
            const errX = (sRect.left + sRect.width / 2) - (nRect.left + nRect.width / 2);
            const errY = (sRect.top + sRect.height / 2) - (nRect.top + nRect.height / 2);
            if (Math.abs(errX) > 0.05 && Math.abs(errX) <= 1.5) fitPanX = errX;
            if (Math.abs(errY) > 0.05 && Math.abs(errY) <= 1.5) fitPanY = errY;
          }
        }
        const fitPan = { x: fitPanX, y: fitPanY };
        if (fitPanX !== 0 || fitPanY !== 0) {
          applyTransformDom(fitPan, nextScale);
        }
        setScale(nextScale);
        setPan(fitPan);
        return;
      }
      attempts += 1;
      if (attempts < 90) {
        requestSync();
      }
    }

    function clampActualPanToStage() {
      if (
        cancelled ||
        viewModeRef.current !== "actual" ||
        previewFailedRef.current ||
        fittedMediaIdRef.current !== selectedMedia.id
      ) {
        return;
      }
      const currentPan = panRef.current;
      const clampedPan = clampPanToStage(currentPan, scaleRef.current);
      if (
        Math.abs(clampedPan.x - currentPan.x) >= 0.5 ||
        Math.abs(clampedPan.y - currentPan.y) >= 0.5
      ) {
        applyTransformDom(clampedPan, scaleRef.current);
        setPan(clampedPan);
      } else if (
        selectedMediaKindRef.current === "video" &&
        Math.abs(scaleRef.current - 1) < 0.0005
      ) {
        applyTransformDom(currentPan, scaleRef.current);
      }
    }

    function handleStageResize() {
      const stageSize = measureStageDimensions(stageRef.current);
      if (!stageSize) return;
      const previousSize = lastStageSizeRef.current;
      lastStageSizeRef.current = stageSize;
      // Ignore the initial ResizeObserver observation emitted on media switches
      // when the stage dimensions did not actually change.
      if (
        previousSize !== null &&
        Math.abs(previousSize.width - stageSize.width) < 0.5 &&
        Math.abs(previousSize.height - stageSize.height) < 0.5
      ) {
        return;
      }
      cancelTransformAnimation();
      if (viewModeRef.current === "fit-long-edge") {
        // Apply fit scale synchronously inside ResizeObserver so sidebar toggles,
        // splitter drags, and window resizes never show a 1-frame stale scale.
        syncFitLongEdge();
      } else {
        clampActualPanToStage();
      }
    }

    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(handleStageResize);

    if (stageRef.current && resizeObserver) {
      if (lastStageSizeRef.current === null) {
        lastStageSizeRef.current = measureStageDimensions(stageRef.current);
      }
      resizeObserver.observe(stageRef.current);
    }
    window.addEventListener("resize", handleStageResize);
    requestSync();

    return () => {
      cancelled = true;
      resizeObserver?.disconnect();
      window.removeEventListener("resize", handleStageResize);
      window.cancelAnimationFrame(frame);
    };
  }, [applyTransformDom, cancelTransformAnimation, clampPanToStage, fitLongEdgeScaleForMedia, fitSyncTick, previewReadyTick, readingMode, resolveTransformFromAnchor, selectedMedia.id, viewMode]);

  const clearFrameTransition = useCallback(() => {
    pendingScrubJumpRef.current = null;
    outgoingAnimRef.current?.cancel();
    outgoingAnimRef.current = null;
    incomingAnimRef.current?.cancel();
    incomingAnimRef.current = null;
    const motionNode = motionWrapperRef.current;
    if (motionNode) {
      motionNode.style.opacity = "";
      motionNode.style.transform = "";
    }
    const transformNode = transformRef.current;
    if (transformNode) {
      transformNode.style.opacity = "";
    }
    const outgoing = outgoingCanvasRef.current;
    if (outgoing) {
      delete outgoing.dataset.transitionLayer;
      outgoing.style.opacity = "0";
      outgoing.style.width = "";
      outgoing.style.height = "";
      if (outgoing.width > 0 && outgoing.height > 0) {
        outgoing.getContext("2d")?.clearRect(0, 0, outgoing.width, outgoing.height);
      }
    }
  }, []);

  const handleBeforeFrameReplace = useCallback(
    (source: HTMLCanvasElement | HTMLVideoElement | HTMLImageElement | null) => {
      const stage = stageRef.current;
      const outgoing = outgoingCanvasRef.current;
      if (
        !source ||
        !stage ||
        !outgoing ||
        typeof outgoing.animate !== "function" ||
        (typeof window !== "undefined" &&
          typeof window.matchMedia === "function" &&
          window.matchMedia("(prefers-reduced-motion: reduce)").matches)
      ) {
        pendingScrubJumpRef.current = null;
        return;
      }
      if (source instanceof HTMLCanvasElement && (source.width <= 0 || source.height <= 0)) {
        return;
      }
      if (source instanceof HTMLVideoElement && (source.videoWidth <= 0 || source.videoHeight <= 0)) {
        return;
      }
      if (
        source instanceof HTMLImageElement &&
        (!source.complete || source.naturalWidth <= 0 || source.naturalHeight <= 0)
      ) {
        return;
      }
      const stageRect = stage.getBoundingClientRect();
      const sourceRect = source.getBoundingClientRect();
      if (
        stageRect.width <= 0 ||
        stageRect.height <= 0 ||
        sourceRect.width <= 0 ||
        sourceRect.height <= 0
      ) {
        return;
      }
      const dpr = typeof window === "undefined" ? 1 : Math.min(2, window.devicePixelRatio || 1);
      const backingWidth = Math.max(1, Math.round(stageRect.width * dpr));
      const backingHeight = Math.max(1, Math.round(stageRect.height * dpr));
      if (outgoing.width !== backingWidth || outgoing.height !== backingHeight) {
        outgoing.width = backingWidth;
        outgoing.height = backingHeight;
      }
      // Lock the snapshot to the stage's captured CSS pixel dimensions so mounting or
      // unmounting bottom video controls during the swap never shifts the fading frame.
      outgoing.style.width = `${stageRect.width}px`;
      outgoing.style.height = `${stageRect.height}px`;
      const ctx = outgoing.getContext("2d");
      if (!ctx) return;
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, stageRect.width, stageRect.height);
      try {
        drawOrientedSourceToContext(
          ctx,
          source,
          sourceRect,
          stageRect,
          orientationRef.current,
          scaleRef.current
        );
      } catch {
        ctx.restore();
        return;
      }
      ctx.restore();

      const pendingJump = pendingScrubJumpRef.current;
      const isClickJump =
        pendingJump !== null &&
        performance.now() - pendingJump.armedAt <= SCRUB_CLICK_JUMP_TTL_MS &&
        pendingJump.targetIndex === scrubberCurrentRef.current - 1;
      pendingScrubJumpRef.current = null;

      outgoingAnimRef.current?.cancel();
      outgoingAnimRef.current = null;
      incomingAnimRef.current?.cancel();
      incomingAnimRef.current = null;
      const transformNode = transformRef.current;
      if (transformNode) {
        transformNode.style.opacity = "";
      }

      if (isClickJump && transformNode && typeof transformNode.animate === "function") {
        // Place the outgoing snapshot underneath while the incoming image fades in smoothly
        // as one uniform plane on top, so different-sized images never pop in along outer edges.
        outgoing.dataset.transitionLayer = "under";
        outgoing.style.opacity = "1";
        const outAnim = outgoing.animate(
          [{ opacity: 1 }, { opacity: 0 }],
          {
            delay: 65,
            duration: 175,
            easing: "cubic-bezier(0.37, 0, 0.63, 1)",
            fill: "both"
          }
        );
        outgoingAnimRef.current = outAnim;
        outAnim.onfinish = () => {
          if (outgoingAnimRef.current !== outAnim) return;
          outgoingAnimRef.current = null;
          outAnim.cancel();
          delete outgoing.dataset.transitionLayer;
          outgoing.style.opacity = "0";
          outgoing.style.width = "";
          outgoing.style.height = "";
          if (outgoing.width > 0 && outgoing.height > 0) {
            outgoing.getContext("2d")?.clearRect(0, 0, outgoing.width, outgoing.height);
          }
        };

        const inAnim = transformNode.animate(
          [{ opacity: 0 }, { opacity: 1 }],
          {
            duration: 180,
            easing: "cubic-bezier(0.37, 0, 0.63, 1)",
            fill: "forwards"
          }
        );
        incomingAnimRef.current = inAnim;
        inAnim.onfinish = () => {
          if (incomingAnimRef.current !== inAnim) return;
          incomingAnimRef.current = null;
          inAnim.cancel();
          transformNode.style.opacity = "";
        };
        return;
      }

      // Directional non-linear positional motion on prev/next switches,
      // falling back to a stationary non-linear fade when direction is neutral.
      delete outgoing.dataset.transitionLayer;
      const dir = navDirectionRef.current;
      const duration = scrubberDraggingRef.current ? 95 : dir !== 0 ? 200 : 120;
      const easing = "cubic-bezier(0.22, 1, 0.36, 1)";
      const exitOffsetPx = dir !== 0 ? -dir * 28 : 0;
      outgoing.style.opacity = "1";
      const outAnim = outgoing.animate(
        dir !== 0
          ? [
              { opacity: 1, transform: "translate3d(0px, 0px, 0) scale(1)" },
              {
                opacity: 0,
                transform: `translate3d(${exitOffsetPx}px, 0px, 0) scale(0.985)`
              }
            ]
          : [{ opacity: 1 }, { opacity: 0 }],
        { duration, easing, fill: "forwards" }
      );
      outgoingAnimRef.current = outAnim;
      outAnim.onfinish = () => {
        if (outgoingAnimRef.current !== outAnim) return;
        outgoingAnimRef.current = null;
        outAnim.cancel();
        outgoing.style.opacity = "0";
        outgoing.style.width = "";
        outgoing.style.height = "";
        if (outgoing.width > 0 && outgoing.height > 0) {
          outgoing.getContext("2d")?.clearRect(0, 0, outgoing.width, outgoing.height);
        }
      };

      const motionNode = motionWrapperRef.current;
      if (dir !== 0 && motionNode && typeof motionNode.animate === "function") {
        const enterOffsetPx = dir * 24;
        const inDuration = scrubberDraggingRef.current ? 95 : 220;
        const inAnim = motionNode.animate(
          [
            {
              opacity: 0.72,
              transform: `translate3d(${enterOffsetPx}px, 0px, 0)`
            },
            {
              opacity: 1,
              transform: "translate3d(0px, 0px, 0)"
            }
          ],
          { duration: inDuration, easing, fill: "forwards" }
        );
        incomingAnimRef.current = inAnim;
        inAnim.onfinish = () => {
          if (incomingAnimRef.current !== inAnim) return;
          incomingAnimRef.current = null;
          inAnim.cancel();
          motionNode.style.opacity = "";
          motionNode.style.transform = "";
        };
      }
    },
    []
  );

  useEffect(() => () => clearFrameTransition(), [clearFrameTransition]);

  const cancelActiveModeTransition = useCallback(() => {
    activeModeTransitionRef.current?.cancel();
    activeModeTransitionRef.current = null;
    modeTransitionWaitingRef.current = false;
    if (modeTransitionFallbackTimerRef.current !== null) {
      window.clearTimeout(modeTransitionFallbackTimerRef.current);
      modeTransitionFallbackTimerRef.current = null;
    }
    modeTransitionAnimRef.current?.cancel();
    modeTransitionAnimRef.current = null;
    const overlay = modeTransitionCanvasRef.current;
    if (overlay) {
      overlay.style.opacity = "0";
      if (overlay.width > 0 && overlay.height > 0) {
        overlay.getContext("2d")?.clearRect(0, 0, overlay.width, overlay.height);
      }
    }
  }, []);

  const triggerModeTransitionFadeOut = useCallback(() => {
    if (activeModeTransitionRef.current) {
      activeModeTransitionRef.current.notifyReady();
    }
    if (!modeTransitionWaitingRef.current) return;
    modeTransitionWaitingRef.current = false;
    if (modeTransitionFallbackTimerRef.current !== null) {
      window.clearTimeout(modeTransitionFallbackTimerRef.current);
      modeTransitionFallbackTimerRef.current = null;
    }
    const overlay = modeTransitionCanvasRef.current;
    if (!overlay) return;
    modeTransitionAnimRef.current?.cancel();
    modeTransitionAnimRef.current = null;
    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion || typeof overlay.animate !== "function") {
      overlay.style.opacity = "0";
      if (overlay.width > 0 && overlay.height > 0) {
        overlay.getContext("2d")?.clearRect(0, 0, overlay.width, overlay.height);
      }
      return;
    }
    const anim = overlay.animate(
      [
        { opacity: 1, transform: "scale(1)" },
        { opacity: 0, transform: "scale(0.99)" }
      ],
      {
        duration: 240,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        fill: "forwards"
      }
    );
    modeTransitionAnimRef.current = anim;
    anim.onfinish = () => {
      if (modeTransitionAnimRef.current !== anim) return;
      modeTransitionAnimRef.current = null;
      anim.cancel();
      overlay.style.opacity = "0";
      if (overlay.width > 0 && overlay.height > 0) {
        overlay.getContext("2d")?.clearRect(0, 0, overlay.width, overlay.height);
      }
    };
  }, []);

  const handleMediaReady = useCallback((failed = false) => {
    previewFailedRef.current = failed;
    if (failed) {
      clearFrameTransition();
      pendingDoubleClickZoomRef.current = null;
    }
    const hasPendingZoom =
      !failed && pendingDoubleClickZoomRef.current?.mediaId === selectedMedia.id;
    const mediaCommittedChanged = committedMediaIdRef.current !== selectedMedia.id;
    if (
      !hasPendingZoom &&
      (failed || fittedMediaIdRef.current !== selectedMedia.id || mediaCommittedChanged)
    ) {
      fittedMediaIdRef.current = selectedMedia.id;
      committedMediaIdRef.current = selectedMedia.id;
      const targetOrientation = failed
        ? IDENTITY_VISUAL_ORIENTATION
        : orientationFromTransform(imageTransformRef.current);
      appliedTransformRef.current = failed
        ? IDENTITY_PREVIEW_IMAGE_TRANSFORM
        : imageTransformRef.current;
      const initialFitScale = failed ? 1 : (fitLongEdgeScaleForMedia() ?? 1);
      applyTransformDom({ x: 0, y: 0 }, initialFitScale, targetOrientation);
      setScale(initialFitScale);
      setPan({ x: 0, y: 0 });
      setRenderedOrientation(targetOrientation);
      if (!preservePositionRef.current) {
        preservedViewAnchorRef.current = null;
        viewModeRef.current = "fit-long-edge";
        setViewMode("fit-long-edge");
      }
    }
    setHasCommittedPreviewFrame(true);
    setCommittedMedia(selectedMedia);
    setPreviewReadyTick((value) => value + 1);
    onPreviewMediaSettled(selectedMedia.id);
    if (!failed) {
      onMediaFrameReady?.(selectedMedia.id, selectedMedia.contentVersion ?? null);
    }
    triggerModeTransitionFadeOut();
  }, [
    applyTransformDom,
    clearFrameTransition,
    fitLongEdgeScaleForMedia,
    onMediaFrameReady,
    onPreviewMediaSettled,
    selectedMedia,
    triggerModeTransitionFadeOut
  ]);
  const handleMediaLoadingChange = useCallback((loading: boolean) => {
    setPreviewLoading(loading);
  }, []);
  const handleNaturalSize = useCallback(
    (size: { naturalHeight: number; naturalWidth: number }) => {
      previewFailedRef.current = false;
      if (size.naturalWidth > 0 && size.naturalHeight > 0) {
        onMeasuredMediaDimensions?.(selectedMedia.id, {
          width: size.naturalWidth,
          height: size.naturalHeight
        });
      }
      const measuredSize = { mediaId: selectedMedia.id, ...size };
      const previousForSameMedia =
        lastCommittedNaturalSizeRef.current?.mediaId === selectedMedia.id
          ? lastCommittedNaturalSizeRef.current
          : null;
      const previousNaturalSize = previousForSameMedia
        ? null
        : lastCommittedNaturalSizeRef.current;
      lastCommittedNaturalSizeRef.current = measuredSize;
      measuredNaturalSizeRef.current = measuredSize;
      setMeasuredNaturalSize(measuredSize);
      const shouldResetTransform = fittedMediaIdRef.current !== selectedMedia.id;
      const mediaCommittedChanged = committedMediaIdRef.current !== selectedMedia.id;
      committedMediaIdRef.current = selectedMedia.id;
      const activeTransform = imageTransformRef.current;
      const effective = effectiveTransformedSize(
        size.naturalWidth,
        size.naturalHeight,
        activeTransform.rotation
      );
      const pendingZoom =
        pendingDoubleClickZoomRef.current?.mediaId === selectedMedia.id
          ? pendingDoubleClickZoomRef.current
          : null;
      if (pendingZoom) {
        cancelTransformAnimation();
        pendingDoubleClickZoomRef.current = null;
        fittedMediaIdRef.current = selectedMedia.id;
        const targetOrientation = orientationFromTransform(activeTransform);
        appliedTransformRef.current = activeTransform;
        const fitScale =
          fitScaleForDimensions(stageRef.current, effective.width, effective.height) ?? 1;
        const upgraded = resolvePostMeasureDoubleClickUpgrade({
          fitScale,
          naturalWidth: effective.width,
          naturalHeight: effective.height
        });
        const nextScale = clampScale(
          upgraded.scale,
          minInteractiveScaleFor(fitScale, effective.width, effective.height)
        );
        const stage = stageRef.current;
        let nextPan = { x: 0, y: 0 };
        if (stage) {
          const rect = stage.getBoundingClientRect();
          const localX = pendingZoom.clientX - rect.left - rect.width / 2;
          const localY = pendingZoom.clientY - rect.top - rect.height / 2;
          const ratio = nextScale / Math.max(0.0001, fitScale);
          nextPan = clampPanForStage(
            { x: localX * (1 - ratio), y: localY * (1 - ratio) },
            effective.width * nextScale,
            effective.height * nextScale,
            rect.width,
            rect.height
          );
        }
        viewModeRef.current = "actual";
        applyTransformDom(nextPan, nextScale, targetOrientation);
        setViewMode("actual");
        setScale(nextScale);
        setPan(nextPan);
        setRenderedOrientation(targetOrientation);
        reportViewState("actual", nextScale, true);
        setFitSyncTick((value) => value + 1);
        return;
      }
      if (shouldResetTransform) {
        cancelTransformAnimation();
        fittedMediaIdRef.current = selectedMedia.id;
        const targetOrientation = orientationFromTransform(activeTransform);
        appliedTransformRef.current = activeTransform;
        const shouldPreserve =
          preservePositionRef.current &&
          (viewModeRef.current === "actual" || preservedViewAnchorRef.current !== null);
        if (shouldPreserve) {
          let anchor = preservedViewAnchorRef.current;
          if (!anchor && previousNaturalSize) {
            const stageSize = measureStageDimensions(stageRef.current);
            const prevFit = fitScaleForDimensions(
              stageRef.current,
              previousNaturalSize.naturalWidth,
              previousNaturalSize.naturalHeight
            );
            if (stageSize && prevFit) {
              anchor = capturePreviewViewAnchor({
                pan: panRef.current,
                scale: scaleRef.current,
                fitScale: prevFit,
                effectiveWidth: previousNaturalSize.naturalWidth,
                effectiveHeight: previousNaturalSize.naturalHeight,
                stageWidth: stageSize.width,
                stageHeight: stageSize.height
              });
              if (anchor) {
                preservedViewAnchorRef.current = anchor;
              }
            }
          }
          if (anchor) {
            const effectiveAnchor =
              viewModeRef.current === "fit-long-edge"
                ? { ...anchor, zoomMultiple: 1 }
                : anchor;
            const resolved = resolveTransformFromAnchor(
              effectiveAnchor,
              size,
              activeTransform.rotation
            );
            const nextScale =
              viewModeRef.current === "fit-long-edge"
                ? (fitScaleForDimensions(stageRef.current, effective.width, effective.height) ??
                    resolved?.scale ??
                    1)
                : (resolved?.scale ?? scaleRef.current);
            const nextPan = resolved?.pan ?? panRef.current;
            applyTransformDom(nextPan, nextScale, targetOrientation);
            setScale(nextScale);
            setPan(nextPan);
            setRenderedOrientation(targetOrientation);
            reportViewState(viewModeRef.current, nextScale, true);
          } else if (mediaCommittedChanged) {
            applyTransformDom(panRef.current, scaleRef.current, targetOrientation);
            setRenderedOrientation(targetOrientation);
          }
        } else {
          preservedViewAnchorRef.current = null;
          const nextScale =
            fitScaleForDimensions(stageRef.current, effective.width, effective.height) ?? 1;
          viewModeRef.current = "fit-long-edge";
          applyTransformDom({ x: 0, y: 0 }, nextScale, targetOrientation);
          setViewMode("fit-long-edge");
          setScale(nextScale);
          setPan({ x: 0, y: 0 });
          setRenderedOrientation(targetOrientation);
          reportViewState("fit-long-edge", nextScale, true);
        }
        setFitSyncTick((value) => value + 1);
      } else {
        const dimensionsChanged =
          previousForSameMedia !== null &&
          (previousForSameMedia.naturalWidth !== size.naturalWidth ||
            previousForSameMedia.naturalHeight !== size.naturalHeight);
        if (viewModeRef.current === "fit-long-edge") {
          const nextScale =
            fitScaleForDimensions(stageRef.current, effective.width, effective.height) ?? 1;
          const anchored =
            preservePositionRef.current && preservedViewAnchorRef.current
              ? resolveTransformFromAnchor(
                  { ...preservedViewAnchorRef.current, zoomMultiple: 1 },
                  size,
                  activeTransform.rotation
                )
              : null;
          const nextPan = anchored ? anchored.pan : { x: 0, y: 0 };
          applyTransformDom(nextPan, nextScale);
          setScale(nextScale);
          setPan(nextPan);
          setFitSyncTick((value) => value + 1);
        } else if (dimensionsChanged) {
          if (preservePositionRef.current && preservedViewAnchorRef.current) {
            const resolved = resolveTransformFromAnchor(
              preservedViewAnchorRef.current,
              size,
              activeTransform.rotation
            );
            if (resolved) {
              applyTransformDom(resolved.pan, resolved.scale);
              setScale(resolved.scale);
              setPan(resolved.pan);
              reportViewState("actual", resolved.scale, true);
            }
          } else if (previousForSameMedia) {
            const stageSize = measureStageDimensions(stageRef.current);
            const prevEff = effectiveTransformedSize(
              previousForSameMedia.naturalWidth,
              previousForSameMedia.naturalHeight,
              activeTransform.rotation
            );
            const prevFit = fitScaleForDimensions(stageRef.current, prevEff.width, prevEff.height);
            const nextFit = fitScaleForDimensions(
              stageRef.current,
              effective.width,
              effective.height
            );
            if (stageSize && prevFit && prevFit > 0 && nextFit && nextFit > 0) {
              const nextScale = clampScale(
                scaleRef.current * (nextFit / prevFit),
                minInteractiveScaleFor(nextFit, effective.width, effective.height)
              );
              const nextPan = clampPanForStage(
                panRef.current,
                effective.width * nextScale,
                effective.height * nextScale,
                stageSize.width,
                stageSize.height
              );
              applyTransformDom(nextPan, nextScale);
              setScale(nextScale);
              setPan(nextPan);
              reportViewState("actual", nextScale, true);
            }
          }
        }
      }
    },
    [
      applyTransformDom,
      cancelTransformAnimation,
      onMeasuredMediaDimensions,
      reportViewState,
      resolveTransformFromAnchor,
      selectedMedia.id
    ]
  );

  // "Has the user actually zoomed past fit?"
  //
  // Passing the raw transform scale was wrong: it starts at 1 before the
  // fit-long-edge scale is computed for a new image, so for one tick a 10240px
  // image reads as displayed at 10240px and the canvas fired a full-resolution
  // upgrade it never needed. Comparing against the CURRENT fit scale is the
  // question actually being asked, and it is false during that transient.
  const zoomedBeyondFit =
    viewMode === "actual" &&
    scale > (fitLongEdgeScaleForMedia(undefined, imageTransform.rotation) ?? 1) * 1.05;

  const zoomAtPoint = useCallback(
    (
      clientX: number,
      clientY: number,
      nextScale: number,
      nextMode: PreviewViewMode = viewModeRef.current,
      commitState = true
    ) => {
      const stage = stageRef.current;
      if (!stage) return;
      const rect = stage.getBoundingClientRect();
      const currentScale = scaleRef.current;
      const currentPan = panRef.current;
      const local = {
        x: clientX - rect.left - rect.width / 2,
        y: clientY - rect.top - rect.height / 2
      };
      const clampedScale =
        nextMode === "fit-long-edge"
          ? clampFitScale(nextScale)
          : clampScale(nextScale, minScaleForCurrentMedia());
      const imagePoint = {
        x: (local.x - currentPan.x) / currentScale,
        y: (local.y - currentPan.y) / currentScale
      };
      const nextPan = {
        x: local.x - imagePoint.x * clampedScale,
        y: local.y - imagePoint.y * clampedScale
      };
      applyTransformDom(nextPan, clampedScale);
      viewModeRef.current = nextMode;
      if (nextMode === "actual" || Math.hypot(nextPan.x, nextPan.y) > 1.5) {
        captureCurrentViewAnchor(nextPan, clampedScale);
      } else {
        preservedViewAnchorRef.current = null;
      }
      if (commitState) {
        setPan(nextPan);
        setScale(clampedScale);
        setViewMode(nextMode);
        reportViewState(nextMode, clampedScale, true);
      } else {
        reportViewState(nextMode, clampedScale, false);
      }
    },
    [applyTransformDom, captureCurrentViewAnchor, minScaleForCurrentMedia, reportViewState]
  );

  const toggleActualSizeAt = useCallback(
    (clientX: number, clientY: number) => {
      const stage = stageRef.current;
      if (!stage) return;
      cancelActivePreviewEnterAnimation();
      cancelActiveModeTransition();
      cancelTransformAnimation();
      const fitScale = fitLongEdgeScaleForMedia();
      const measuredForCurrent =
        measuredNaturalSizeRef.current?.mediaId === selectedMedia.id
          ? measuredNaturalSizeRef.current
          : null;
      const naturalWidth = measuredForCurrent?.naturalWidth ?? selectedMedia.width ?? null;
      const naturalHeight = measuredForCurrent?.naturalHeight ?? selectedMedia.height ?? null;
      const target = resolveDoubleClickZoomTarget({
        currentMode: viewModeRef.current,
        currentScale: scaleRef.current,
        fitScale,
        naturalWidth,
        naturalHeight
      });
      if (target.mode === "fit-long-edge") {
        pendingDoubleClickZoomRef.current = null;
        animateTransformTo({ x: 0, y: 0 }, target.scale, "fit-long-edge");
        return;
      }
      pendingDoubleClickZoomRef.current = {
        mediaId: selectedMedia.id,
        clientX,
        clientY,
        needsNaturalUpgrade: target.needsNaturalUpgrade
      };
      const rect = stage.getBoundingClientRect();
      const currentScale = Math.max(0.0001, scaleRef.current);
      const currentPan = panRef.current;
      const targetScale = clampScale(target.scale, minScaleForCurrentMedia());
      const local = {
        x: clientX - rect.left - rect.width / 2,
        y: clientY - rect.top - rect.height / 2
      };
      const imagePoint = {
        x: (local.x - currentPan.x) / currentScale,
        y: (local.y - currentPan.y) / currentScale
      };
      animateTransformTo(
        {
          x: local.x - imagePoint.x * targetScale,
          y: local.y - imagePoint.y * targetScale
        },
        targetScale,
        "actual"
      );
    },
    [
      animateTransformTo,
      cancelActiveModeTransition,
      cancelTransformAnimation,
      fitLongEdgeScaleForMedia,
      minScaleForCurrentMedia,
      selectedMedia.height,
      selectedMedia.id,
      selectedMedia.width
    ]
  );

  const toggleActualSizeAtCenter = useCallback(() => {
    const point = stageCenterPoint();
    if (!point) return;
    toggleActualSizeAt(point.x, point.y);
  }, [toggleActualSizeAt]);

  useEffect(() => {
    const isDoublePage =
      !documentType &&
      (selectedMedia.kind === "image" || selectedMedia.kind === "video") &&
      readingMode === "double-page";
    if (readingMode === "manga" || isDoublePage || documentType) return undefined;
    onCommandChange({
      reset: resetTransform,
      toggleActualSize: toggleActualSizeAtCenter
    });
    return () => onCommandChange(null);
  }, [documentType, onCommandChange, readingMode, resetTransform, selectedMedia.kind, toggleActualSizeAtCenter]);

  useEffect(() => {
    reportViewState(viewMode, scale, true);
  }, [reportViewState, scale, viewMode]);

  const stepDampedWheelZoom = useCallback((frameTime: number) => {
    wheelZoomFrameRef.current = 0;
    const elapsedMs =
      wheelZoomLastFrameTimeRef.current > 0
        ? Math.max(1, frameTime - wheelZoomLastFrameTimeRef.current)
        : 1000 / 120;
    wheelZoomLastFrameTimeRef.current = frameTime;
    const step = wheelZoomAxisRef.current.step(elapsedMs);
    const anchor = wheelZoomAnchorRef.current ?? stageCenterPoint();
    const stillActive = wheelZoomAxisRef.current.active;
    if (step !== 0 && anchor) {
      const nextScale = scaleRef.current * Math.exp(-step * 0.0012);
      zoomAtPoint(anchor.x, anchor.y, nextScale, "actual", !stillActive);
    } else if (!stillActive) {
      setPan(panRef.current);
      setScale(scaleRef.current);
      setViewMode(viewModeRef.current);
      reportViewState(viewModeRef.current, scaleRef.current, true);
    }
    if (stillActive) {
      wheelZoomFrameRef.current = window.requestAnimationFrame(stepDampedWheelZoom);
    } else {
      wheelZoomLastFrameTimeRef.current = 0;
    }
  }, [reportViewState, zoomAtPoint]);

  const onPreviewWheel = useCallback(
    (event: globalThis.WheelEvent) => {
      event.preventDefault();
      const dominantDelta =
        Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;

      if (event.ctrlKey) {
        if (previewFailedRef.current) return;
        cancelActiveModeTransition();
        cancelTransformAnimation();
        wheelZoomAnchorRef.current = { x: event.clientX, y: event.clientY };
        wheelZoomAxisRef.current.push(
          normalizeWheelDelta(dominantDelta, event.deltaMode, 18, 800)
        );
        if (!wheelZoomFrameRef.current) {
          wheelZoomLastFrameTimeRef.current = performance.now();
          wheelZoomFrameRef.current = window.requestAnimationFrame(stepDampedWheelZoom);
        }
        return;
      }

      if (dominantDelta > 0) {
        pendingScrubJumpRef.current = null;
        onPreviewNext();
      } else if (dominantDelta < 0) {
        pendingScrubJumpRef.current = null;
        onPreviewPrevious();
      }
    },
    [
      cancelActiveModeTransition,
      cancelTransformAnimation,
      onPreviewNext,
      onPreviewPrevious,
      stepDampedWheelZoom
    ]
  );

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return undefined;
    stage.addEventListener("wheel", onPreviewWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onPreviewWheel);
  }, [onPreviewWheel, documentType, readingMode]);

  useEffect(() => {
    return () => {
      cancelTransformAnimation();
      if (wheelZoomFrameRef.current) {
        window.cancelAnimationFrame(wheelZoomFrameRef.current);
      }
      wheelZoomFrameRef.current = 0;
      wheelZoomLastFrameTimeRef.current = 0;
      wheelZoomAxisRef.current.stop();
    };
  }, [cancelTransformAnimation, selectedMedia.id]);

  useEffect(() => {
    function handlePreviewZoom(event: Event) {
      const direction = previewZoomDirection(event);
      if (!direction) return;
      const stage = stageRef.current;
      if (!stage) return;
      if (direction === "reset") {
        resetTransform();
        return;
      }
      if (direction === "actual") {
        toggleActualSizeAtCenter();
        return;
      }
      const nextScale = clampScale(
        scaleRef.current * (direction === "in" ? 1.18 : 0.85),
        minScaleForCurrentMedia()
      );
      const scaleRatio = nextScale / Math.max(0.0001, scaleRef.current);
      animateTransformTo(
        { x: panRef.current.x * scaleRatio, y: panRef.current.y * scaleRatio },
        nextScale,
        "actual"
      );
    }

    function handleScrubberToggle() {
      onToggleScrubberPinned();
    }

    function handleVideoAction(event: Event) {
      if (!(event instanceof CustomEvent)) return;
      const detail = event.detail as { action?: unknown };
      if (detail.action === "toggle-playback") {
        if (videoElement && selectedMediaKindRef.current === "video") {
          void toggleVideoPlayback();
        } else {
          animatedControllerRef.current?.playPause();
        }
      } else if (detail.action === "toggle-mute") {
        toggleVideoMuted();
      } else if (detail.action === "toggle-fullscreen") {
        onToggleVideoFullscreen?.(selectedMedia);
      } else if (detail.action === "toggle-loop") {
        if (videoElement && selectedMediaKindRef.current === "video") {
          toggleVideoLoop();
        } else {
          const animated = animatedControllerRef.current;
          if (animated) {
            animated.setLoop(!animated.getState().loop);
          }
        }
      }
    }

    function handleFrameAction(event: Event) {
      if (!(event instanceof CustomEvent)) return;
      const detail = event.detail as { delta?: unknown };
      if (typeof detail.delta === "number" && detail.delta !== 0) {
        stepActiveFrame(detail.delta);
      }
    }

    window.addEventListener("mangoo:preview-zoom", handlePreviewZoom);
    window.addEventListener("mangoo:preview-scrubber-toggle", handleScrubberToggle);
    window.addEventListener("mangoo:preview-video-action", handleVideoAction);
    window.addEventListener("mangoo:preview-frame-action", handleFrameAction);
    return () => {
      window.removeEventListener("mangoo:preview-zoom", handlePreviewZoom);
      window.removeEventListener("mangoo:preview-scrubber-toggle", handleScrubberToggle);
      window.removeEventListener("mangoo:preview-video-action", handleVideoAction);
      window.removeEventListener("mangoo:preview-frame-action", handleFrameAction);
    };
  }, [
    animateTransformTo,
    minScaleForCurrentMedia,
    onToggleScrubberPinned,
    onToggleVideoFullscreen,
    resetTransform,
    selectedMedia,
    stepActiveFrame,
    toggleActualSizeAtCenter,
    toggleVideoLoop,
    toggleVideoMuted,
    toggleVideoPlayback,
    videoElement
  ]);

  function actualSizeScale() {
    return 1;
  }

  function stageCenterPoint() {
    const stage = stageRef.current;
    if (!stage) return null;
    const rect = stage.getBoundingClientRect();
    return {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2
    };
  }

  function handleDoubleClick(event: MouseEvent<HTMLDivElement>) {
    event.preventDefault();
    if (previewFailedRef.current || isVideoSurface(event.target, event.currentTarget)) return;
    toggleActualSizeAt(event.clientX, event.clientY);
  }

  function handlePointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !event.isPrimary) return;
    cancelActiveModeTransition();
    if (isVideoSurface(event.target, event.currentTarget)) {
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      videoPressRef.current = {
        lastX: event.clientX,
        lastY: event.clientY,
        pointerId: event.pointerId,
        startPanX: panRef.current.x,
        startPanY: panRef.current.y,
        startX: event.clientX,
        startY: event.clientY
      };
      return;
    }
    if (shouldSkipPreviewPan(event.target, event.currentTarget)) return;
    cancelTransformAnimation();
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      x: event.clientX,
      y: event.clientY,
      moved: false
    };
  }

  function syncAnchorAfterPan(nextPan: { x: number; y: number }) {
    if (viewModeRef.current === "actual" || Math.hypot(nextPan.x, nextPan.y) > 1.5) {
      captureCurrentViewAnchor(nextPan, scaleRef.current);
    } else {
      preservedViewAnchorRef.current = null;
    }
  }

  function handlePointerMove(event: PointerEvent<HTMLDivElement>) {
    const videoPress = videoPressRef.current;
    if (videoPress?.pointerId === event.pointerId) {
      const delta = pointerDisplacement(
        videoPress.startX,
        videoPress.startY,
        event.clientX,
        event.clientY
      );
      videoPress.lastX = event.clientX;
      videoPress.lastY = event.clientY;
      if (delta.x === 0 && delta.y === 0) return;
      if (!previewDragging) setPreviewDragging(true);
      const nextPan = {
        x: videoPress.startPanX + delta.x,
        y: videoPress.startPanY + delta.y
      };
      applyTransformDom(nextPan, scaleRef.current);
      syncAnchorAfterPan(nextPan);
      return;
    }
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (!drag.moved) {
      if (pointerDistance(drag.startX, drag.startY, event.clientX, event.clientY) < 4) {
        return;
      }
      drag.moved = true;
      drag.x = event.clientX;
      drag.y = event.clientY;
      setPreviewDragging(true);
      return;
    }
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    drag.x = event.clientX;
    drag.y = event.clientY;
    const nextPan = { x: panRef.current.x + dx, y: panRef.current.y + dy };
    applyTransformDom(nextPan, scaleRef.current);
    syncAnchorAfterPan(nextPan);
  }

  function handlePointerUp(event: PointerEvent<HTMLDivElement>) {
    const videoPress = videoPressRef.current;
    if (videoPress?.pointerId === event.pointerId) {
      const distance = pointerDistance(
        videoPress.startX,
        videoPress.startY,
        event.clientX,
        event.clientY
      );
      const gesture = classifyVideoPointerGesture({
        distancePx: distance
      });
      const finalDelta = pointerDisplacement(
        videoPress.startX,
        videoPress.startY,
        event.clientX,
        event.clientY
      );
      const nextPan =
        gesture === "tap"
          ? { x: videoPress.startPanX, y: videoPress.startPanY }
          : {
              x: videoPress.startPanX + finalDelta.x,
              y: videoPress.startPanY + finalDelta.y
            };
      applyTransformDom(nextPan, scaleRef.current);
      setPan(nextPan);
      syncAnchorAfterPan(nextPan);
      videoPressRef.current = null;
      setPreviewDragging(false);
      releasePointerCapture(event.currentTarget, event.pointerId);
      if (gesture === "tap") {
        void toggleVideoPlayback();
      }
      return;
    }
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (drag.moved) {
      setPan(panRef.current);
      syncAnchorAfterPan(panRef.current);
    }
    setPreviewDragging(false);
    releasePointerCapture(event.currentTarget, event.pointerId);
  }

  function handlePointerCancel(event: PointerEvent<HTMLDivElement>) {
    const videoPress = videoPressRef.current;
    if (videoPress?.pointerId === event.pointerId) {
      const distance = pointerDistance(
        videoPress.startX,
        videoPress.startY,
        videoPress.lastX,
        videoPress.lastY
      );
      if (classifyVideoPointerGesture({ distancePx: distance }) === "tap") {
        const restored = { x: videoPress.startPanX, y: videoPress.startPanY };
        applyTransformDom(restored, scaleRef.current);
        setPan(restored);
        syncAnchorAfterPan(restored);
      } else {
        setPan(panRef.current);
        syncAnchorAfterPan(panRef.current);
      }
      videoPressRef.current = null;
    }
    if (dragRef.current?.pointerId === event.pointerId) {
      dragRef.current = null;
      setPan(panRef.current);
      syncAnchorAfterPan(panRef.current);
    }
    setPreviewDragging(false);
    releasePointerCapture(event.currentTarget, event.pointerId);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const editableTarget =
      event.target instanceof HTMLElement &&
      (event.target.isContentEditable ||
        event.target.tagName === "INPUT" ||
        event.target.tagName === "TEXTAREA" ||
        event.target.tagName === "SELECT");
    if (
      matchShortcut(event, bindings, "closeOrReturn") ||
      (!editableTarget && matchShortcut(event, bindings, "closeOrReturnSecondary"))
    ) {
      event.preventDefault();
      if (videoFullscreen && onExitVideoFullscreen) {
        onExitVideoFullscreen();
      } else {
        onClosePreview();
      }
    } else if (matchShortcut(event, bindings, "previewPrevious")) {
      event.preventDefault();
      pendingScrubJumpRef.current = null;
      onPreviewPrevious();
    } else if (matchShortcut(event, bindings, "previewNext")) {
      event.preventDefault();
      pendingScrubJumpRef.current = null;
      onPreviewNext();
    } else if (matchShortcut(event, bindings, "zoomIn")) {
      event.preventDefault();
      const nextScale = clampScale(scaleRef.current * 1.18, minScaleForCurrentMedia());
      const ratio = nextScale / Math.max(0.0001, scaleRef.current);
      animateTransformTo({ x: panRef.current.x * ratio, y: panRef.current.y * ratio }, nextScale, "actual");
    } else if (matchShortcut(event, bindings, "zoomOut")) {
      event.preventDefault();
      const nextScale = clampScale(scaleRef.current * 0.85, minScaleForCurrentMedia());
      const ratio = nextScale / Math.max(0.0001, scaleRef.current);
      animateTransformTo({ x: panRef.current.x * ratio, y: panRef.current.y * ratio }, nextScale, "actual");
    }
  }

  const displayedMedia = committedMedia.id === selectedMedia.id ? selectedMedia : committedMedia;
  const displayedIsVideo = !documentType && displayedMedia.kind === "video";
  const selectedIndex = scrubberCurrent > 0 ? scrubberCurrent - 1 : -1;
  const useMangaStage = readingMode === "manga";
  const useDoublePageStage =
    !documentType &&
    (selectedMedia.kind === "image" || selectedMedia.kind === "video") &&
    readingMode === "double-page";
  const showSingleVideoControls = !useMangaStage && !useDoublePageStage && displayedIsVideo;

  const scheduleFullscreenControlsHide = useCallback(() => {
    if (fullscreenIdleTimerRef.current !== null) {
      window.clearTimeout(fullscreenIdleTimerRef.current);
      fullscreenIdleTimerRef.current = null;
    }
    setFullscreenControlsHidden(false);
    if (!videoFullscreen || !showSingleVideoControls || !videoPlayback.playing || frameStepperOpen) {
      return;
    }
    fullscreenIdleTimerRef.current = window.setTimeout(() => {
      fullscreenIdleTimerRef.current = null;
      setFullscreenControlsHidden(true);
    }, 2500);
  }, [frameStepperOpen, showSingleVideoControls, videoFullscreen, videoPlayback.playing]);

  useEffect(() => {
    scheduleFullscreenControlsHide();
    return () => {
      if (fullscreenIdleTimerRef.current !== null) {
        window.clearTimeout(fullscreenIdleTimerRef.current);
        fullscreenIdleTimerRef.current = null;
      }
    };
  }, [scheduleFullscreenControlsHide]);
  const activeAnimatedController =
    !useMangaStage &&
    !useDoublePageStage &&
    !documentType &&
    !displayedIsVideo &&
    animatedController !== null &&
    animatedController.mediaId === displayedMedia.id
      ? animatedController
      : null;
  const frameStepperSource: FrameStepperSource | null = showSingleVideoControls
    ? {
        kind: "video",
        currentTime: videoPlayback.currentTime,
        duration: videoPlayback.duration,
        fps: effectiveVideoFps,
        fpsEstimated: videoFpsEstimated,
        playing: videoPlayback.playing,
        loop: videoPlayback.loop,
        speed: videoPlaybackRate,
        disabled: !videoElement,
        onPlayPause: () => void toggleVideoPlayback(),
        onStep: stepVideoFrame,
        onSeekFrame: seekVideoFrame,
        onSpeed: changeVideoPlaybackRate,
        onToggleLoop: toggleVideoLoop
      }
    : activeAnimatedController
      ? { kind: "animated", controller: activeAnimatedController }
      : null;

  useEffect(() => {
    if (useMangaStage || useDoublePageStage || documentType) {
      setCommittedMedia(selectedMedia);
      setAnimatedController(null);
    }
  }, [documentType, selectedMedia, useDoublePageStage, useMangaStage]);

  const previousShowSingleVideoControlsRef = useRef(showSingleVideoControls);
  useLayoutEffect(() => {
    const controlsChanged = previousShowSingleVideoControlsRef.current !== showSingleVideoControls;
    previousShowSingleVideoControlsRef.current = showSingleVideoControls;
    if (previewFailedRef.current) return;
    if (transformAnimFrameRef.current !== 0) return;
    if (fittedMediaIdRef.current !== selectedMedia.id) return;
    if (viewModeRef.current === "fit-long-edge") {
      const nextScale = fitLongEdgeScaleForMedia();
      if (nextScale === null) return;
      const anchored =
        preservePositionRef.current && preservedViewAnchorRef.current
          ? resolveTransformFromAnchor({ ...preservedViewAnchorRef.current, zoomMultiple: 1 })
          : null;
      const nextPan = anchored ? anchored.pan : { x: 0, y: 0 };
      applyTransformDom(nextPan, nextScale);
      setScale(nextScale);
      setPan(nextPan);
    } else if (controlsChanged && preservePositionRef.current && preservedViewAnchorRef.current) {
      // Video playback controls adjust the stage height right after a video/image swap;
      // re-resolve from the preserved anchor so returning from a video restores exact scale/pan.
      const resolved = resolveTransformFromAnchor(preservedViewAnchorRef.current);
      if (resolved) {
        applyTransformDom(resolved.pan, resolved.scale);
        setScale(resolved.scale);
        setPan(resolved.pan);
        reportViewState("actual", resolved.scale, true);
      }
    }
  }, [
    applyTransformDom,
    fitLongEdgeScaleForMedia,
    reportViewState,
    resolveTransformFromAnchor,
    selectedMedia.id,
    showSingleVideoControls
  ]);

  useLayoutEffect(() => {
    const previousMode = previousReadingModeRef.current;
    previousReadingModeRef.current = readingMode;
    const heroSnapshot = pendingModeHeroSnapshotRef.current;
    pendingModeHeroSnapshotRef.current = null;
    pendingModeSnapshotRef.current = null;
    if (previousMode === readingMode) return;
    cancelActiveModeTransition();
    if (readingMode === "single") {
      viewModeRef.current = "fit-long-edge";
      setViewMode("fit-long-edge");
      preservedViewAnchorRef.current = null;
      pendingDoubleClickZoomRef.current = null;
      fittedMediaIdRef.current = null;
      setHasCommittedPreviewFrame(false);
      setFitSyncTick((value) => value + 1);
    }
    const stageContainer = stageContainerRef.current;
    if (!heroSnapshot || !stageContainer) return;
    const fallbackTimeoutMs = selectedMediaKindRef.current === "video" ? 1100 : 360;
    activeModeTransitionRef.current = startModeTransitionFlip(
      stageContainer,
      heroSnapshot,
      selectedMedia.id,
      {
        fallbackTimeoutMs,
        onComplete: () => {
          activeModeTransitionRef.current = null;
        }
      }
    );
  }, [cancelActiveModeTransition, readingMode, selectedMedia.id]);

  useEffect(() => () => {
    cancelActiveModeTransition();
  }, [cancelActiveModeTransition]);

  function handleSingleContextMenu(event: MouseEvent<HTMLDivElement>) {
    if (!onMediaContextMenu) return;
    if (shouldSkipPreviewContextMenu(event.target, event.currentTarget)) return;
    event.preventDefault();
    event.stopPropagation();
    onMediaContextMenu({
      item: selectedMedia,
      x: event.clientX,
      y: event.clientY,
      shiftKey: event.shiftKey,
      fromPreview: true
    });
  }

  const renderedTransformPan =
    selectedMedia.kind === "video"
      ? snapVideoActualSizePan(
          pan,
          scale,
          renderedOrientation,
          stageRef.current,
          transformRef.current
        )
      : pan;

  return (
    <section className="central-preview" aria-label={`Preview for ${selectedMedia.name}`}>
      <div
        className="central-preview-stage"
        data-preview-ready-tick={previewReadyTick}
        data-preview-video={showSingleVideoControls ? "true" : undefined}
        data-video-fullscreen={videoFullscreen ? "true" : undefined}
        data-video-fullscreen-idle={videoFullscreen && fullscreenControlsHidden ? "true" : undefined}
        ref={stageContainerRef}
        onPointerLeave={() => updatePointerNearBottom(false)}
        onPointerMove={event => {
          if (videoFullscreen) {
            scheduleFullscreenControlsHide();
          }
          if (previewDragging || videoPressRef.current !== null || dragRef.current !== null) {
            updatePointerNearBottom(false, true);
            return;
          }
          const rect = stageContainerRectRef.current ?? event.currentTarget.getBoundingClientRect();
          const overVideoControls =
            showSingleVideoControls &&
            event.target instanceof Element &&
            Boolean(event.target.closest(".video-playback-controls"));
          const inVideoBarBand =
            showSingleVideoControls && rect.bottom - event.clientY < SCRUBBER_VIDEO_CONTROLS_EXCLUSION_PX;
          const nearBottom = isPointerInScrubberRevealZone({
            clientX: event.clientX,
            clientY: event.clientY,
            stageLeft: rect.left,
            stageWidth: rect.width,
            stageBottom: rect.bottom,
            isVideo: showSingleVideoControls,
            overVideoControls
          });
          updatePointerNearBottom(nearBottom, overVideoControls || inVideoBarBand);
        }}>
        {useMangaStage ? (
          <div className="preview-stage-mode-host" key="mode:manga">
            <MangaScrollStage
              onClosePreview={onClosePreview}
              onCommandChange={onCommandChange}
              onFirstFrameReady={triggerModeTransitionFadeOut}
              onMeasuredMediaDimensions={onMeasuredMediaDimensions}
              onMediaContextMenu={onMediaContextMenu}
              onPreviewMediaSettled={onPreviewMediaSettled}
              onScrubTo={onScrubTo}
              onToggleVideoFullscreen={onToggleVideoFullscreen}
              onViewStateChange={onViewStateChange}
              preservePosition={preservePosition}
              renderFilter={renderFilter}
              renderPageOverlay={renderPageOverlay}
              scrubberDragging={scrubberDragging}
              scrubberSource={scrubberSource}
              selectedIndex={selectedIndex}
              selectedMedia={selectedMedia}
              totalCount={scrubberTotal}
              videoFullscreen={videoFullscreen}
            />
          </div>
        ) : documentType ? (
          <div
            className="central-preview-document-host preview-stage-mode-host"
            key="mode:document"
            onContextMenu={handleSingleContextMenu}
          >
            <Suspense fallback={<MediaLoadingRing />}>
              <DocumentPreview
                file={selectedMedia}
                onClose={onClosePreview}
                onReady={handleMediaReady}
                onSaveTextPreview={onSaveTextPreview}
                onSetCover={onSetCover}
              />
            </Suspense>
          </div>
        ) : useDoublePageStage ? (
          <div className="preview-stage-mode-host" key="mode:double-page">
            <DoublePageSpreadStage
              consumePendingScrubJump={consumePendingScrubJump}
              coverSolo={doublePageCoverSolo}
              preservePosition={preservePosition}
              onClosePreview={onClosePreview}
              onCommandChange={onCommandChange}
              onFirstFrameReady={triggerModeTransitionFadeOut}
              onMeasuredMediaDimensions={onMeasuredMediaDimensions}
              onMediaContextMenu={onMediaContextMenu}
              onPreviewMediaSettled={onPreviewMediaSettled}
              onScrubTo={onScrubTo}
              onToggleVideoFullscreen={onToggleVideoFullscreen}
              onViewStateChange={onViewStateChange}
              readingDirection={doublePageDirection}
              renderFilter={renderFilter}
              renderPageOverlay={renderPageOverlay}
              scrubberDragging={scrubberDragging}
              scrubberSource={scrubberSource}
              selectedIndex={Math.max(0, selectedIndex)}
              selectedMedia={selectedMedia}
              totalCount={scrubberTotal}
              videoFullscreen={videoFullscreen}
            />
          </div>
        ) : (
        <div
          aria-label={`Preview media for ${selectedMedia.name}`}
          className="central-preview-viewport preview-stage-mode-host"
          key="mode:single"
          data-preview-dragging={previewDragging ? "true" : undefined}
          data-preview-mode={viewMode}
          onContextMenu={handleSingleContextMenu}
          onDoubleClick={handleDoubleClick}
          onKeyDown={handleKeyDown}
          onLostPointerCapture={handlePointerCancel}
          onPointerCancel={handlePointerCancel}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          ref={stageRef}
          role="img"
          tabIndex={0}
        >
          <canvas
            aria-hidden="true"
            className="central-preview-outgoing-frame"
            ref={outgoingCanvasRef}
          />
          <div
            className="central-preview-transform"
            data-image-flip-h={imageTransform.flipHorizontal ? "true" : undefined}
            data-image-flip-v={imageTransform.flipVertical ? "true" : undefined}
            data-image-rotation={imageTransform.rotation !== 0 ? String(imageTransform.rotation) : undefined}
            data-preview-frame-ready={hasCommittedPreviewFrame ? "true" : "false"}
            ref={transformRef}
            style={{ transform: formatPreviewStageTransform(renderedTransformPan, scale, renderedOrientation) }}
          >
            <div className="central-preview-motion-wrapper" ref={motionWrapperRef}>
              <MediaPreview
                displayScale={scale}
                loop={videoLoop}
                media={selectedMedia}
                source="original"
                thumbnail={thumbnail}
                onAnimatedControllerChange={setAnimatedController}
                onBeforeFrameReplace={handleBeforeFrameReplace}
                onLoadingChange={handleMediaLoadingChange}
                onMediaReady={handleMediaReady}
                onNaturalSize={handleNaturalSize}
                onVideoElementChange={handleVideoElementChange}
                renderFilter={renderFilter}
                zoomedBeyondFit={zoomedBeyondFit}
                stableFrame
              />
              {renderPageOverlay && selectedMedia.kind === "image" ? (
                <div className="preview-page-overlay-layer">{renderPageOverlay(selectedMedia)}</div>
              ) : null}
            </div>
          </div>
          <MediaLoadingIndicator
            active={previewLoading}
            className="central-preview-loading-indicator"
            label="Loading preview"
          >
            <MediaLoadingRing />
          </MediaLoadingIndicator>
        </div>
        )}
        <canvas
          aria-hidden="true"
          className="central-preview-mode-transition"
          ref={modeTransitionCanvasRef}
        />
        {showSingleVideoControls ? (
          <VideoPlaybackControls
            disabled={!videoElement}
            frameStepperOpen={frameStepperOpen}
            fullscreen={videoFullscreen}
            media={displayedMedia}
            onSeek={seekVideo}
            onSeekEnd={handleVideoSeekEnd}
            onSeekStart={handleVideoSeekStart}
            onToggleFrameStepper={() => setFrameStepperOpen((prev) => !prev)}
            onToggleFullscreen={
              onToggleVideoFullscreen
                ? () => onToggleVideoFullscreen(displayedMedia)
                : undefined
            }
            onToggleLoop={toggleVideoLoop}
            onToggleMuted={toggleVideoMuted}
            onTogglePlayback={() => void toggleVideoPlayback()}
            onVolumeChange={changeVideoVolume}
            state={videoPlayback}
          />
        ) : null}
        {activeAnimatedController ? (
          <div className="preview-animated-frame-trigger-wrap" data-skip-preview-pan="true">
            <button
              aria-label={frameStepperOpen ? "关闭逐帧调整" : "打开逐帧调整"}
              aria-pressed={frameStepperOpen}
              className="preview-animated-frame-trigger"
              data-active={frameStepperOpen ? "true" : undefined}
              data-shortcut-action="previewPreviousFrame previewNextFrame"
              onClick={() => setFrameStepperOpen((prev) => !prev)}
              title="逐帧调整"
              type="button"
            >
              <AnimationFramesGlyph aria-hidden="true" size={14} />
              <span>逐帧</span>
            </button>
          </div>
        ) : null}
        <FrameStepperPanel
          bottomClearancePx={showSingleVideoControls ? 76 : 58}
          onClose={() => setFrameStepperOpen(false)}
          open={frameStepperOpen}
          source={frameStepperSource}
          stageRef={stageContainerRef}
        />
        {scrubberEnabled && !videoFullscreen ? (
          <PreviewScrubberBar
            current={scrubberCurrent}
            isVideo={displayedIsVideo}
            source={scrubberSource}
            onDraggingChange={onScrubberDraggingChange}
            onScrubJumpCancel={handleScrubJumpCancel}
            onScrubJumpStart={handleScrubJumpStart}
            onScrubTo={onScrubTo}
            onTogglePinned={onToggleScrubberPinned}
            pinned={scrubberPinned}
            pointerNearBottom={pointerNearBottom}
            previewOpen
            total={scrubberTotal}
          />
        ) : null}
      </div>
    </section>
  );
}

const MAX_PREVIEW_SCALE = 8;
const SCRUB_CLICK_JUMP_TTL_MS = 3000;
const MIN_INTERACTIVE_SCALE_FLOOR = 0.002;
const MIN_INTERACTIVE_SCALE_CAP = 0.05;
const MIN_PREVIEW_VISUAL_EDGE_PX = 48;

const IDENTITY_VISUAL_ORIENTATION: VisualOrientation = {
  rotationDeg: 0,
  flipScaleX: 1,
  flipScaleY: 1
};

function orientationFromTransform(transform: PreviewImageTransform): VisualOrientation {
  return {
    rotationDeg: transform.visualRotationDeg,
    flipScaleX: transform.flipHorizontal ? -1 : 1,
    flipScaleY: transform.flipVertical ? -1 : 1
  };
}

function transformsEqual(a: PreviewImageTransform, b: PreviewImageTransform): boolean {
  return (
    a.rotation === b.rotation &&
    a.flipHorizontal === b.flipHorizontal &&
    a.flipVertical === b.flipVertical &&
    a.visualRotationDeg === b.visualRotationDeg
  );
}

function avoidSingularScale(value: number): number {
  if (Math.abs(value) < 0.001) {
    return value < 0 ? -0.001 : 0.001;
  }
  return value;
}

function snapVideoActualSizePan(
  pan: { x: number; y: number },
  scale: number,
  orientation: VisualOrientation,
  stage: HTMLDivElement | null,
  transformNode: HTMLDivElement | null
): { x: number; y: number } {
  if (
    !stage ||
    !transformNode ||
    Math.abs(scale - 1) > 0.0005 ||
    Math.abs(orientation.rotationDeg % 90) > 0.01
  ) {
    return pan;
  }
  const stageRect = stage.getBoundingClientRect();
  const boxW = transformNode.offsetWidth;
  const boxH = transformNode.offsetHeight;
  if (stageRect.width <= 0 || stageRect.height <= 0 || boxW <= 0 || boxH <= 0) {
    return pan;
  }
  const quarterTurn = Math.abs(Math.round(orientation.rotationDeg)) % 180 === 90;
  const effectiveW = quarterTurn ? boxH : boxW;
  const effectiveH = quarterTurn ? boxW : boxH;
  const dpr = typeof window === "undefined" ? 1 : Math.max(1, window.devicePixelRatio || 1);
  const rawLeft = stageRect.left + stageRect.width * 0.5 + pan.x - effectiveW * 0.5;
  const rawTop = stageRect.top + stageRect.height * 0.5 + pan.y - effectiveH * 0.5;
  const snappedLeft = Math.round(rawLeft * dpr) / dpr;
  const snappedTop = Math.round(rawTop * dpr) / dpr;
  return {
    x: pan.x + (snappedLeft - rawLeft),
    y: pan.y + (snappedTop - rawTop)
  };
}

function formatPreviewStageTransform(
  pan: { x: number; y: number },
  scale: number,
  orientation: VisualOrientation
): string {
  if (
    orientation.rotationDeg === 0 &&
    orientation.flipScaleX === 1 &&
    orientation.flipScaleY === 1
  ) {
    if (Math.abs(scale - 1) < 0.0005) {
      return `translate(${pan.x}px, ${pan.y}px) translate(-50%, -50%)`;
    }
    return `translate(${pan.x}px, ${pan.y}px) scale(${scale}) translate(-50%, -50%)`;
  }
  return `translate(${pan.x}px, ${pan.y}px) scale(${scale}) scale(${orientation.flipScaleX}, ${orientation.flipScaleY}) rotate(${orientation.rotationDeg}deg) translate(-50%, -50%)`;
}

function drawOrientedSourceToContext(
  ctx: CanvasRenderingContext2D,
  source: HTMLCanvasElement | HTMLVideoElement | HTMLImageElement,
  sourceRect: DOMRect,
  stageRect: DOMRect,
  orientation: VisualOrientation,
  stageScale: number
): void {
  const normalizedDeg = ((orientation.rotationDeg % 360) + 360) % 360;
  if (
    Math.abs(normalizedDeg) < 0.001 &&
    orientation.flipScaleX === 1 &&
    orientation.flipScaleY === 1
  ) {
    ctx.drawImage(
      source,
      sourceRect.left - stageRect.left,
      sourceRect.top - stageRect.top,
      sourceRect.width,
      sourceRect.height
    );
    return;
  }
  const cx = sourceRect.left - stageRect.left + sourceRect.width / 2;
  const cy = sourceRect.top - stageRect.top + sourceRect.height / 2;
  const roundedDeg = ((Math.round(orientation.rotationDeg) % 360) + 360) % 360;
  const quarterTurn = roundedDeg === 90 || roundedDeg === 270;
  const unscaledW = source.offsetWidth;
  const unscaledH = source.offsetHeight;
  const drawW =
    unscaledW > 0 && stageScale > 0
      ? unscaledW * stageScale
      : quarterTurn
        ? sourceRect.height
        : sourceRect.width;
  const drawH =
    unscaledH > 0 && stageScale > 0
      ? unscaledH * stageScale
      : quarterTurn
        ? sourceRect.width
        : sourceRect.height;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(orientation.flipScaleX, orientation.flipScaleY);
  ctx.rotate((orientation.rotationDeg * Math.PI) / 180);
  ctx.drawImage(source, -drawW / 2, -drawH / 2, drawW, drawH);
  ctx.restore();
}

function minInteractiveScaleFor(
  fitScale: number | null,
  naturalWidth: number,
  naturalHeight: number
) {
  const longEdge = Math.max(naturalWidth, naturalHeight);
  const byFit = fitScale && fitScale > 0 ? fitScale * 0.15 : MIN_INTERACTIVE_SCALE_CAP;
  const byPixels = longEdge > 0 ? MIN_PREVIEW_VISUAL_EDGE_PX / longEdge : MIN_INTERACTIVE_SCALE_CAP;
  return Math.max(
    MIN_INTERACTIVE_SCALE_FLOOR,
    Math.min(MIN_INTERACTIVE_SCALE_CAP, byFit, byPixels)
  );
}

function previewScaleBucket(scale: number) {
  const percent = scale * 100;
  return percent > 0 && percent < 1
    ? `${Math.max(0.1, Math.round(percent * 10) / 10).toFixed(1)}%`
    : `${Math.round(percent)}%`;
}

function measureStageDimensions(
  stage: HTMLDivElement | null
): { width: number; height: number } | null {
  if (!stage) return null;
  const clientW = stage.clientWidth;
  const clientH = stage.clientHeight;
  const stageRect = stage.getBoundingClientRect();
  const width =
    clientW > 0 && Math.abs(stageRect.width - clientW) <= 1 && stageRect.width > 0
      ? stageRect.width
      : clientW > 0
        ? clientW
        : stageRect.width;
  const height =
    clientH > 0 && Math.abs(stageRect.height - clientH) <= 1 && stageRect.height > 0
      ? stageRect.height
      : clientH > 0
        ? clientH
        : stageRect.height;
  if (width <= 0 || height <= 0) {
    return null;
  }
  return { width, height };
}

function fitScaleForDimensions(
  stage: HTMLDivElement | null,
  width: number,
  height: number
) {
  if (width <= 0 || height <= 0) {
    return null;
  }
  const stageSize = measureStageDimensions(stage);
  if (!stageSize) {
    return null;
  }
  return clampFitScale(Math.min(stageSize.width / width, stageSize.height / height));
}

function clampScale(value: number, minScale = MIN_INTERACTIVE_SCALE_CAP) {
  return Math.min(MAX_PREVIEW_SCALE, Math.max(minScale, value));
}

function clampFitScale(value: number) {
  return Math.min(MAX_PREVIEW_SCALE, Math.max(0, value));
}

const PREVIEW_PAN_SKIP_SELECTOR = [
  "audio",
  "button",
  "input",
  "select",
  "textarea",
  "[controls]",
  "[contenteditable]",
  "a",
  "[data-skip-preview-pan]"
].join(",");

function isVideoSurface(eventTarget: EventTarget | null, currentTarget: HTMLElement) {
  if (!(eventTarget instanceof Element)) return false;
  const video = eventTarget.closest(".preview-video, .preview-video-canvas");
  return video !== null && currentTarget.contains(video);
}

function releasePointerCapture(target: HTMLElement, pointerId: number) {
  if (target.hasPointerCapture(pointerId)) {
    target.releasePointerCapture(pointerId);
  }
}

const PREVIEW_CONTEXT_MENU_SKIP_SELECTOR = [
  ".preview-scrubber",
  ".video-playback-controls",
  "button",
  "input",
  "select",
  "textarea",
  "[role='menu']",
  "[role='dialog']",
  "[data-skip-preview-context-menu]"
].join(",");

function shouldSkipPreviewContextMenu(eventTarget: EventTarget | null, currentTarget: HTMLElement) {
  if (!(eventTarget instanceof Element)) return false;
  const skipTarget = eventTarget.closest(PREVIEW_CONTEXT_MENU_SKIP_SELECTOR);
  return skipTarget !== null && currentTarget.contains(skipTarget);
}

function shouldSkipPreviewPan(eventTarget: EventTarget | null, currentTarget: HTMLElement) {
  if (!(eventTarget instanceof Element)) return false;
  const skipTarget = eventTarget.closest(PREVIEW_PAN_SKIP_SELECTOR);
  return skipTarget !== null && currentTarget.contains(skipTarget);
}

function saveActiveStageVideoPositions(stageContainer: HTMLDivElement): void {
  const videos = stageContainer.querySelectorAll<HTMLVideoElement>(
    "video[data-preview-media-id]"
  );
  for (const video of videos) {
    if (
      video.classList.contains("preview-video-standby") ||
      video.closest(".double-page-layer--incoming, .preview-lane-standby")
    ) {
      continue;
    }
    if (video.readyState < 1 || !Number.isFinite(video.currentTime)) continue;
    const mediaId = Number(video.dataset.previewMediaId);
    if (!Number.isInteger(mediaId) || mediaId <= 0) continue;
    writeSessionVideoPosition(
      mediaId,
      video.dataset.videoVersionKey || null,
      video.currentTime,
      video.duration
    );
  }
}

function captureStageModeSnapshot(
  stageContainer: HTMLDivElement,
  singleOrientation?: VisualOrientation,
  singleScale?: number
): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  ) {
    return null;
  }
  const stageRect = stageContainer.getBoundingClientRect();
  if (stageRect.width < 16 || stageRect.height < 16) return null;
  const dpr = typeof window === "undefined" ? 1 : Math.min(2, window.devicePixelRatio || 1);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(stageRect.width * dpr));
  canvas.height = Math.max(1, Math.round(stageRect.height * dpr));
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const sources = stageContainer.querySelectorAll<HTMLCanvasElement | HTMLImageElement | HTMLVideoElement>(
    [
      "canvas.preview-canvas:not([data-frame-ready='false'])",
      "img.preview-image:not(.preview-image-pending)",
      "img.manga-scroll-video-poster",
      "img.double-page-video-poster",
      "video.preview-video:not(.preview-video-standby):not(.preview-video-decoder)"
    ].join(", ")
  );
  let drewAny = false;
  for (const source of sources) {
    if (source.closest(".double-page-layer--incoming, .preview-lane-standby")) continue;
    const rect = source.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) continue;
    if (
      rect.right <= stageRect.left ||
      rect.left >= stageRect.right ||
      rect.bottom <= stageRect.top ||
      rect.top >= stageRect.bottom
    ) {
      continue;
    }
    if (source instanceof HTMLCanvasElement && (source.width <= 0 || source.height <= 0)) continue;
    if (source instanceof HTMLVideoElement && (source.videoWidth <= 0 || source.videoHeight <= 0)) continue;
    if (
      source instanceof HTMLImageElement &&
      (!source.complete || source.naturalWidth <= 0 || source.naturalHeight <= 0)
    ) {
      continue;
    }
    try {
      if (singleOrientation && source.closest(".central-preview-transform")) {
        drawOrientedSourceToContext(
          ctx,
          source,
          rect,
          stageRect,
          singleOrientation,
          singleScale ?? 1
        );
      } else {
        ctx.drawImage(
          source,
          rect.left - stageRect.left,
          rect.top - stageRect.top,
          rect.width,
          rect.height
        );
      }
      drewAny = true;
    } catch {
      // Ignore tainted or unready surfaces.
    }
  }
  return drewAny ? canvas : null;
}

function previewZoomDirection(event: Event): "in" | "out" | "reset" | "actual" | null {
  if (!(event instanceof CustomEvent)) return null;
  const detail = event.detail as { direction?: unknown };
  return detail.direction === "in" ||
    detail.direction === "out" ||
    detail.direction === "reset" ||
    detail.direction === "actual"
    ? detail.direction
    : null;
}
