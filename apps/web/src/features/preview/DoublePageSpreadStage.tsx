import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject
} from "react";
import type { MediaRecord } from "@mangoo/core-client";

import { DampedMotionAxis, normalizeWheelDelta } from "../../core/dampedMotion";
import { prefersReducedMotion } from "../../core/motion";
import { matchCloseOrReturnShortcut, matchShortcut, useShortcutBindings } from "../shortcuts/shortcutBindings";
import { MediaPreview } from "./MediaPreview";
import { StageVideoSurface } from "./StageVideoSurface";
import { cancelActivePreviewEnterAnimation } from "./previewEnterAnimation";
import {
  resolveDoubleClickZoomTarget,
  resolvePostMeasureDoubleClickUpgrade
} from "./previewDoubleClickZoom";
import {
  mediaThumbnailContentSignature,
  previewPlaceholderDataUrl,
  readCachedThumbnailObjectUrl,
  thumbnailObjectUrlCacheKey
} from "../../core/mediaResources";
import { prefetchPreviewBitmap } from "./previewBitmapSource";
import {
  computeDoublePageSpreadLayout,
  resolveDoublePageSpread,
  stepDoublePageIndex,
  type DoublePageDirection
} from "./previewReadingMode";
import { selectPreviewRenderLane } from "./previewRenderLane";
import {
  DEFAULT_PREVIEW_RENDER_FILTER,
  type PreviewRenderFilter
} from "./previewRenderSettings";
import type { ScrubberSource } from "./PreviewScrubberBar";
import { pointerDistance } from "./previewPointerGesture";
import {
  captureSpreadViewAnchor,
  clampPanForStage,
  resolveSpreadViewTransform,
  type PreviewViewAnchor
} from "./previewViewAnchor";

type PreviewViewMode = "fit-long-edge" | "actual";
type FlipExitStyle = "exit-fade" | "exit-fade-fast" | "exit-jump";
type SpreadSlideDirection = "next" | "prev";

interface SpreadLayerSnapshot {
  key: string;
  anchorIndex: number;
  visualOrderIndices: number[];
  mediaBySlotIndex: Map<number, MediaRecord>;
  direction: DoublePageDirection;
}

interface DualSlotState {
  currentSlot: 0 | 1;
  layers: [SpreadLayerSnapshot | null, SpreadLayerSnapshot | null];
  outgoingPhase: "idle" | "waiting" | "exiting";
  exitStyle: FlipExitStyle | null;
  slideDirection: SpreadSlideDirection | null;
  transitionId: number;
}

interface DoublePageSpreadStageProps {
  selectedMedia: MediaRecord;
  selectedIndex: number;
  totalCount: number;
  scrubberSource: ScrubberSource;
  scrubberDragging?: boolean;
  consumePendingScrubJump?: (targetIndex: number) => boolean;
  readingDirection: DoublePageDirection;
  coverSolo: boolean;
  preservePosition?: boolean;
  renderFilter?: PreviewRenderFilter;
  videoFullscreen?: boolean;
  onToggleVideoFullscreen?: (targetMedia?: MediaRecord | null) => void;
  onClosePreview: () => void;
  onFirstFrameReady?: () => void;
  onScrubTo: (index: number) => void;
  onPreviewMediaSettled: (mediaId: number) => void;
  onMeasuredMediaDimensions?: (mediaId: number, size: { width: number; height: number }) => void;
  onViewStateChange: (state: { mode: PreviewViewMode; scale: number }) => void;
  onCommandChange: (
    commands: { reset: () => void; toggleActualSize: () => void } | null
  ) => void;
  onMediaContextMenu?: (event: {
    item: MediaRecord;
    x: number;
    y: number;
    shiftKey: boolean;
    fromPreview?: boolean;
  }) => void;
  renderPageOverlay?: (media: MediaRecord) => ReactNode;
}

const SPREAD_GAP_PX = 8;
const MIN_SPREAD_ZOOM = 0.25;
const INCOMING_READY_FAILSAFE_MS = 1200;
const OUTGOING_EXIT_FAILSAFE_MS = 180;
const OUTGOING_JUMP_EXIT_FAILSAFE_MS = 300;

function defaultNaturalSizeForMedia(media: MediaRecord | undefined): {
  naturalWidth: number;
  naturalHeight: number;
} {
  if (media?.kind === "video") {
    return { naturalWidth: 1280, naturalHeight: 720 };
  }
  return { naturalWidth: 900, naturalHeight: 1280 };
}

function buildSpreadKey(
  anchorIndex: number,
  visualOrderIndices: readonly number[],
  direction: DoublePageDirection
): string {
  return `${anchorIndex}:${visualOrderIndices.join(",")}:${direction}`;
}

function buildSpreadSnapshot(
  spread: { anchorIndex: number; visualOrderIndices: number[] },
  slots: ReadonlyMap<number, MediaRecord>,
  direction: DoublePageDirection
): SpreadLayerSnapshot {
  const mediaBySlotIndex = new Map<number, MediaRecord>();
  for (const idx of spread.visualOrderIndices) {
    const record = slots.get(idx);
    if (record) {
      mediaBySlotIndex.set(idx, record);
    }
  }
  return {
    key: buildSpreadKey(spread.anchorIndex, spread.visualOrderIndices, direction),
    anchorIndex: spread.anchorIndex,
    visualOrderIndices: [...spread.visualOrderIndices],
    mediaBySlotIndex,
    direction
  };
}

function sameSnapshotMedia(
  previous: SpreadLayerSnapshot,
  next: SpreadLayerSnapshot
): boolean {
  if (
    previous.key !== next.key ||
    previous.visualOrderIndices.length !== next.visualOrderIndices.length ||
    previous.mediaBySlotIndex.size !== next.mediaBySlotIndex.size
  ) {
    return false;
  }
  for (const idx of next.visualOrderIndices) {
    if (previous.mediaBySlotIndex.get(idx) !== next.mediaBySlotIndex.get(idx)) {
      return false;
    }
  }
  return true;
}

export function DoublePageSpreadStage({
  selectedMedia,
  selectedIndex,
  totalCount,
  scrubberSource,
  scrubberDragging = false,
  consumePendingScrubJump,
  readingDirection,
  coverSolo,
  preservePosition = true,
  renderFilter = DEFAULT_PREVIEW_RENDER_FILTER,
  videoFullscreen = false,
  onToggleVideoFullscreen,
  onClosePreview,
  onFirstFrameReady,
  onScrubTo,
  onPreviewMediaSettled,
  onMeasuredMediaDimensions,
  onViewStateChange,
  onCommandChange,
  onMediaContextMenu,
  renderPageOverlay
}: DoublePageSpreadStageProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const transformRef = useRef<HTMLDivElement | null>(null);
  const { bindings } = useShortcutBindings();

  const [measuredSizes, setMeasuredSizes] = useState<
    Map<number, { naturalWidth: number; naturalHeight: number }>
  >(() => new Map());
  const [stageSize, setStageSize] = useState({ width: 1000, height: 700 });
  const [viewMode, setViewMode] = useState<PreviewViewMode>("fit-long-edge");
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);

  const spread = useMemo(
    () =>
      resolveDoublePageSpread({
        slots: scrubberSource.mediaSlots,
        totalCount,
        selectedIndex,
        coverSolo,
        direction: readingDirection,
        measuredSizes
      }),
    [coverSolo, measuredSizes, readingDirection, scrubberSource.mediaSlots, selectedIndex, totalCount]
  );

  const [dualSlots, setDualSlots] = useState<DualSlotState>(() => ({
    currentSlot: 0,
    layers: [buildSpreadSnapshot(spread, scrubberSource.mediaSlots, readingDirection), null],
    outgoingPhase: "idle",
    exitStyle: null,
    slideDirection: null,
    transitionId: 0
  }));
  const pendingDoubleClickZoomRef = useRef<{
    mediaId: number;
    clientX: number;
    clientY: number;
    needsNaturalUpgrade: boolean;
  } | null>(null);

  const dualSlotsRef = useRef(dualSlots);
  dualSlotsRef.current = dualSlots;
  const activeTransitionIdRef = useRef(0);
  const readyPagesRef = useRef<Set<number>>(new Set());
  const expectedReadyCountRef = useRef(0);
  const initialReadyPagesRef = useRef<Set<number>>(new Set());
  const firstFrameReportedRef = useRef(false);
  const onFirstFrameReadyRef = useRef(onFirstFrameReady);
  onFirstFrameReadyRef.current = onFirstFrameReady;
  const consumePendingScrubJumpRef = useRef(consumePendingScrubJump);
  consumePendingScrubJumpRef.current = consumePendingScrubJump;
  const commitExitRafRef = useRef(0);
  const waitTimeoutRef = useRef<number | null>(null);
  const exitTimeoutRef = useRef<number | null>(null);

  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const panRef = useRef(pan);
  panRef.current = pan;
  const viewModeRef = useRef(viewMode);
  viewModeRef.current = viewMode;
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
  } | null>(null);
  const wheelZoomAxisRef = useRef(
    new DampedMotionAxis({
      acceleration: 0.35,
      accelerationDelta: 420,
      durationMs: 180
    })
  );
  const wheelZoomFrameRef = useRef(0);
  const wheelZoomLastTimeRef = useRef(0);
  const wheelZoomAnchorRef = useRef<{ x: number; y: number } | null>(null);
  const transformAnimFrameRef = useRef(0);

  const clearTransitionTimers = useCallback(() => {
    if (commitExitRafRef.current) {
      window.cancelAnimationFrame(commitExitRafRef.current);
      commitExitRafRef.current = 0;
    }
    if (waitTimeoutRef.current !== null) {
      window.clearTimeout(waitTimeoutRef.current);
      waitTimeoutRef.current = null;
    }
    if (exitTimeoutRef.current !== null) {
      window.clearTimeout(exitTimeoutRef.current);
      exitTimeoutRef.current = null;
    }
  }, []);

  const finishOutgoingExit = useCallback((transitionId: number) => {
    if (exitTimeoutRef.current !== null) {
      window.clearTimeout(exitTimeoutRef.current);
      exitTimeoutRef.current = null;
    }
    setDualSlots((current) => {
      if (current.transitionId !== transitionId || current.outgoingPhase === "idle") {
        return current;
      }
      const nextLayers: [SpreadLayerSnapshot | null, SpreadLayerSnapshot | null] = [
        ...current.layers
      ];
      const outgoingSlot: 0 | 1 = current.currentSlot === 0 ? 1 : 0;
      nextLayers[outgoingSlot] = null;
      return {
        ...current,
        layers: nextLayers,
        outgoingPhase: "idle",
        exitStyle: null,
        slideDirection: null
      };
    });
  }, []);

  const beginOutgoingExit = useCallback(
    (transitionId: number) => {
      if (waitTimeoutRef.current !== null) {
        window.clearTimeout(waitTimeoutRef.current);
        waitTimeoutRef.current = null;
      }
      if (prefersReducedMotion()) {
        finishOutgoingExit(transitionId);
        return;
      }
      setDualSlots((current) =>
        current.transitionId === transitionId && current.outgoingPhase === "waiting"
          ? { ...current, outgoingPhase: "exiting" }
          : current
      );
    },
    [finishOutgoingExit]
  );

  // Maintain persistent dual slots so the outgoing spread stays opaque on top
  // until all incoming pages underneath finish painting, then exits smoothly.
  useLayoutEffect(() => {
    const nextSnapshot = buildSpreadSnapshot(spread, scrubberSource.mediaSlots, readingDirection);
    const current = dualSlotsRef.current;
    const currentLayer = current.layers[current.currentSlot];

    if (!currentLayer) {
      clearTransitionTimers();
      const nextLayers: [SpreadLayerSnapshot | null, SpreadLayerSnapshot | null] = [null, null];
      nextLayers[current.currentSlot] = nextSnapshot;
      setDualSlots({
        ...current,
        layers: nextLayers,
        outgoingPhase: "idle",
        exitStyle: null,
        slideDirection: null
      });
      return;
    }

    if (currentLayer.key === nextSnapshot.key) {
      if (!sameSnapshotMedia(currentLayer, nextSnapshot)) {
        const nextLayers: [SpreadLayerSnapshot | null, SpreadLayerSnapshot | null] = [
          ...current.layers
        ];
        nextLayers[current.currentSlot] = nextSnapshot;
        setDualSlots({ ...current, layers: nextLayers });
      }
      return;
    }

    const shouldSkipAnimation =
      currentLayer.anchorIndex < 0 || nextSnapshot.anchorIndex < 0;

    if (shouldSkipAnimation) {
      clearTransitionTimers();
      const nextLayers: [SpreadLayerSnapshot | null, SpreadLayerSnapshot | null] = [null, null];
      nextLayers[current.currentSlot] = nextSnapshot;
      activeTransitionIdRef.current = current.transitionId + 1;
      readyPagesRef.current = new Set();
      expectedReadyCountRef.current = 0;
      setDualSlots({
        currentSlot: current.currentSlot,
        layers: nextLayers,
        outgoingPhase: "idle",
        exitStyle: null,
        slideDirection: null,
        transitionId: current.transitionId + 1
      });
      return;
    }

    clearTransitionTimers();
    const nextTransitionId = current.transitionId + 1;
    activeTransitionIdRef.current = nextTransitionId;
    readyPagesRef.current = new Set();
    expectedReadyCountRef.current = nextSnapshot.visualOrderIndices.length;
    const isClickJump = consumePendingScrubJumpRef.current?.(selectedIndex) ?? false;
    const exitStyle: FlipExitStyle = isClickJump
      ? "exit-jump"
      : scrubberDragging
        ? "exit-fade-fast"
        : "exit-fade";
    const forward = nextSnapshot.anchorIndex > currentLayer.anchorIndex;
    const slideDirection: SpreadSlideDirection | null =
      isClickJump || nextSnapshot.anchorIndex === currentLayer.anchorIndex
        ? null
        : readingDirection === "rtl"
          ? forward
            ? "prev"
            : "next"
          : forward
            ? "next"
            : "prev";

    if (current.outgoingPhase === "waiting") {
      // Previous flip had not finished loading; keep the solid outgoing sheet
      // on top and replace the hidden incoming slot with the latest target.
      const nextLayers: [SpreadLayerSnapshot | null, SpreadLayerSnapshot | null] = [
        ...current.layers
      ];
      nextLayers[current.currentSlot] = nextSnapshot;
      setDualSlots({
        currentSlot: current.currentSlot,
        layers: nextLayers,
        outgoingPhase: "waiting",
        exitStyle,
        slideDirection,
        transitionId: nextTransitionId
      });
      return;
    }

    const nextSlot: 0 | 1 = current.currentSlot === 0 ? 1 : 0;
    const nextLayers: [SpreadLayerSnapshot | null, SpreadLayerSnapshot | null] = [
      ...current.layers
    ];
    nextLayers[nextSlot] = nextSnapshot;
    setDualSlots({
      currentSlot: nextSlot,
      layers: nextLayers,
      outgoingPhase: "waiting",
      exitStyle,
      slideDirection,
      transitionId: nextTransitionId
    });
  }, [clearTransitionTimers, readingDirection, scrubberDragging, scrubberSource.mediaSlots, spread]);

  useEffect(() => {
    const { outgoingPhase, transitionId } = dualSlots;
    if (outgoingPhase === "waiting") {
      waitTimeoutRef.current = window.setTimeout(() => {
        waitTimeoutRef.current = null;
        beginOutgoingExit(transitionId);
      }, INCOMING_READY_FAILSAFE_MS);
      return () => {
        if (waitTimeoutRef.current !== null) {
          window.clearTimeout(waitTimeoutRef.current);
          waitTimeoutRef.current = null;
        }
      };
    }
    if (outgoingPhase === "exiting") {
      const failSafeMs =
        dualSlots.exitStyle === "exit-jump"
          ? OUTGOING_JUMP_EXIT_FAILSAFE_MS
          : OUTGOING_EXIT_FAILSAFE_MS;
      exitTimeoutRef.current = window.setTimeout(() => {
        exitTimeoutRef.current = null;
        finishOutgoingExit(transitionId);
      }, failSafeMs);
      return () => {
        if (exitTimeoutRef.current !== null) {
          window.clearTimeout(exitTimeoutRef.current);
          exitTimeoutRef.current = null;
        }
      };
    }
    return undefined;
  }, [beginOutgoingExit, dualSlots.exitStyle, dualSlots.outgoingPhase, dualSlots.transitionId, finishOutgoingExit]);

  const notifyFirstFrameReady = useCallback(() => {
    if (firstFrameReportedRef.current) return;
    firstFrameReportedRef.current = true;
    onFirstFrameReadyRef.current?.();
  }, []);

  const handleInitialPageReady = useCallback(
    (slotIndex: number) => {
      if (firstFrameReportedRef.current) return;
      initialReadyPagesRef.current.add(slotIndex);
      const currentLayer = dualSlotsRef.current.layers[dualSlotsRef.current.currentSlot];
      const expectedCount = Math.max(1, currentLayer?.visualOrderIndices.length ?? 1);
      if (initialReadyPagesRef.current.size >= expectedCount) {
        notifyFirstFrameReady();
      }
    },
    [notifyFirstFrameReady]
  );

  useEffect(() => {
    if (firstFrameReportedRef.current) return undefined;
    if (totalCount === 0) {
      notifyFirstFrameReady();
      return undefined;
    }
    const failsafeTimer = window.setTimeout(() => {
      notifyFirstFrameReady();
    }, INCOMING_READY_FAILSAFE_MS);
    return () => window.clearTimeout(failsafeTimer);
  }, [notifyFirstFrameReady, totalCount]);

  useEffect(() => () => clearTransitionTimers(), [clearTransitionTimers]);

  const handleIncomingPageReady = useCallback(
    (transitionId: number, slotIndex: number) => {
      if (transitionId !== activeTransitionIdRef.current) {
        return;
      }
      if (dualSlotsRef.current.outgoingPhase !== "waiting") {
        return;
      }
      readyPagesRef.current.add(slotIndex);
      if (readyPagesRef.current.size < expectedReadyCountRef.current) {
        return;
      }
      if (commitExitRafRef.current) {
        window.cancelAnimationFrame(commitExitRafRef.current);
      }
      commitExitRafRef.current = window.requestAnimationFrame(() => {
        commitExitRafRef.current = 0;
        beginOutgoingExit(transitionId);
      });
    },
    [beginOutgoingExit]
  );

  useEffect(() => {
    onPreviewMediaSettled(selectedMedia.id);
  }, [onPreviewMediaSettled, selectedMedia.id]);

  // Measure viewport dimensions before first paint using untransformed layout size.
  useLayoutEffect(() => {
    const node = stageRef.current;
    if (!node) return undefined;
    const measure = () => {
      const width = node.clientWidth || node.getBoundingClientRect().width;
      const height = node.clientHeight || node.getBoundingClientRect().height;
      if (width > 0 && height > 0) {
        setStageSize((current) =>
          Math.abs(current.width - width) < 1 && Math.abs(current.height - height) < 1
            ? current
            : { width, height }
        );
      }
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(node);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  // Ensure window slots around spread are loaded & prefetch adjacent spreads.
  useEffect(() => {
    if (totalCount <= 0 || selectedIndex < 0) return;
    const start = Math.max(0, selectedIndex - 6);
    const end = Math.min(totalCount - 1, selectedIndex + 10);
    let missing = false;
    for (let i = start; i <= end; i += 1) {
      if (!scrubberSource.mediaSlots.has(i)) {
        missing = true;
        break;
      }
    }
    if (missing) {
      scrubberSource.requestMediaWindow(start, end);
    }
  }, [scrubberSource, selectedIndex, totalCount]);

  useEffect(() => {
    if (scrubberDragging || spread.indices.length === 0) return;
    const controller = new AbortController();
    const dpr = typeof window === "undefined" ? 1 : Math.min(2, window.devicePixelRatio || 1);
    const viewportLongPx = Math.max(
      1024,
      Math.ceil(Math.max(stageSize.width * 0.65, stageSize.height) * dpr)
    );
    const first = spread.indices[0];
    const last = spread.indices[spread.indices.length - 1];
    const prefetchIndices = [last + 1, last + 2, last + 3, last + 4, first - 1, first - 2];
    for (const idx of prefetchIndices) {
      if (idx < 0 || idx >= totalCount) continue;
      const media = scrubberSource.mediaSlots.get(idx);
      if (!media || media.kind !== "image") continue;
      if (
        selectPreviewRenderLane({
          source: "original",
          kind: media.kind,
          ext: media.ext,
          presentation: media.presentation
        }) === "canvas"
      ) {
        prefetchPreviewBitmap(media, { signal: controller.signal, viewportLongPx });
      }
    }
    return () => controller.abort();
  }, [
    scrubberDragging,
    scrubberSource.mediaSlots,
    spread.indices,
    stageSize.height,
    stageSize.width,
    totalCount
  ]);

  const activeLayer = dualSlots.layers[dualSlots.currentSlot];
  const activeSpreadLayout = useMemo(() => {
    const indices = activeLayer?.visualOrderIndices ?? spread.visualOrderIndices;
    const pages = indices.map((slotIndex) => {
      const media =
        scrubberSource.mediaSlots.get(slotIndex) ?? activeLayer?.mediaBySlotIndex.get(slotIndex);
      const measured = media ? measuredSizes.get(media.id) : undefined;
      const fallback = defaultNaturalSizeForMedia(media);
      return {
        naturalWidth: Math.max(1, measured?.naturalWidth ?? media?.width ?? fallback.naturalWidth),
        naturalHeight: Math.max(1, measured?.naturalHeight ?? media?.height ?? fallback.naturalHeight)
      };
    });
    return computeDoublePageSpreadLayout({
      pages,
      stageWidth: stageSize.width,
      stageHeight: stageSize.height,
      gapPx: SPREAD_GAP_PX
    });
  }, [
    activeLayer,
    measuredSizes,
    scrubberSource.mediaSlots,
    spread.visualOrderIndices,
    stageSize.height,
    stageSize.width
  ]);

  const effectiveFitScale = activeSpreadLayout.effectiveFitScale;
  const effectiveFitScaleRef = useRef(effectiveFitScale);
  effectiveFitScaleRef.current = effectiveFitScale;
  const spreadLayoutRef = useRef(activeSpreadLayout);
  spreadLayoutRef.current = activeSpreadLayout;
  const stageSizeRef = useRef(stageSize);
  stageSizeRef.current = stageSize;
  const preservePositionRef = useRef(preservePosition);
  preservePositionRef.current = preservePosition;
  const preservedAnchorRef = useRef<PreviewViewAnchor | null>(null);
  const previousSpreadAnchorIndexRef = useRef(spread.anchorIndex);

  const captureCurrentSpreadAnchor = useCallback(
    (nextPan: { x: number; y: number }, nextZoom: number) => {
      const layout = spreadLayoutRef.current;
      const stage = stageSizeRef.current;
      const anchor = captureSpreadViewAnchor({
        pan: nextPan,
        zoom: nextZoom,
        spreadWidth: layout.spreadWidth,
        spreadHeight: layout.spreadHeight,
        stageWidth: stage.width,
        stageHeight: stage.height
      });
      if (anchor) {
        preservedAnchorRef.current = anchor;
      }
    },
    []
  );

  const applyTransformDom = useCallback(
    (nextPan: { x: number; y: number }, nextZoom: number) => {
      panRef.current = nextPan;
      zoomRef.current = nextZoom;
      const node = transformRef.current;
      if (node) {
        node.style.transform = `translate(${nextPan.x}px, ${nextPan.y}px) scale(${nextZoom})`;
      }
    },
    []
  );

  // Sync spread switches (preserving or resetting position per preference) and
  // gently guard zoomed pan when spread layout or stage dimensions change.
  useLayoutEffect(() => {
    const spreadChanged = previousSpreadAnchorIndexRef.current !== spread.anchorIndex;
    previousSpreadAnchorIndexRef.current = spread.anchorIndex;

    if (spreadChanged && !preservePositionRef.current) {
      if (transformAnimFrameRef.current) {
        window.cancelAnimationFrame(transformAnimFrameRef.current);
        transformAnimFrameRef.current = 0;
      }
      pendingDoubleClickZoomRef.current = null;
      preservedAnchorRef.current = null;
      viewModeRef.current = "fit-long-edge";
      applyTransformDom({ x: 0, y: 0 }, 1);
      setViewMode("fit-long-edge");
      setPan({ x: 0, y: 0 });
      setZoom(1);
      return;
    }

    if (stageSize.width <= 0 || stageSize.height <= 0) return;

    const anchor = preservedAnchorRef.current;
    if (preservePositionRef.current && anchor) {
      const maxZoom = Math.max(6, 4 / Math.max(0.05, activeSpreadLayout.effectiveFitScale));
      const effectiveAnchor =
        viewModeRef.current === "fit-long-edge"
          ? { ...anchor, zoomMultiple: 1 }
          : anchor;
      const resolved = resolveSpreadViewTransform({
        anchor: effectiveAnchor,
        spreadWidth: activeSpreadLayout.spreadWidth,
        spreadHeight: activeSpreadLayout.spreadHeight,
        stageWidth: stageSize.width,
        stageHeight: stageSize.height,
        minZoom: MIN_SPREAD_ZOOM,
        maxZoom
      });
      const nextZoom = viewModeRef.current === "fit-long-edge" ? 1 : resolved.zoom;
      if (
        Math.abs(resolved.pan.x - panRef.current.x) >= 0.5 ||
        Math.abs(resolved.pan.y - panRef.current.y) >= 0.5 ||
        Math.abs(nextZoom - zoomRef.current) >= 0.001
      ) {
        applyTransformDom(resolved.pan, nextZoom);
        setPan(resolved.pan);
        setZoom(nextZoom);
      }
      return;
    }

    if (viewModeRef.current === "fit-long-edge") {
      applyTransformDom({ x: 0, y: 0 }, 1);
      setPan({ x: 0, y: 0 });
      setZoom(1);
      return;
    }

    const renderedW = activeSpreadLayout.spreadWidth * zoomRef.current;
    const renderedH = activeSpreadLayout.spreadHeight * zoomRef.current;
    const currentPan = panRef.current;
    const clampedPan = clampPanForStage(
      currentPan,
      renderedW,
      renderedH,
      stageSize.width,
      stageSize.height
    );
    if (
      Math.abs(clampedPan.x - currentPan.x) >= 0.5 ||
      Math.abs(clampedPan.y - currentPan.y) >= 0.5
    ) {
      applyTransformDom(clampedPan, zoomRef.current);
      setPan(clampedPan);
    }
  }, [
    activeSpreadLayout.effectiveFitScale,
    activeSpreadLayout.spreadHeight,
    activeSpreadLayout.spreadWidth,
    applyTransformDom,
    spread.anchorIndex,
    stageSize.height,
    stageSize.width
  ]);

  useEffect(() => {
    onViewStateChange({ mode: viewMode, scale: effectiveFitScale * zoom });
  }, [effectiveFitScale, onViewStateChange, viewMode, zoom]);

  const stopTransformAnimation = useCallback(() => {
    if (transformAnimFrameRef.current) {
      window.cancelAnimationFrame(transformAnimFrameRef.current);
      transformAnimFrameRef.current = 0;
    }
  }, []);

  const animateTransformTo = useCallback(
    (
      targetPan: { x: number; y: number },
      targetZoom: number,
      nextMode: PreviewViewMode,
      durationMs = 190
    ) => {
      stopTransformAnimation();
      wheelZoomAxisRef.current.stop();
      if (wheelZoomFrameRef.current) {
        window.cancelAnimationFrame(wheelZoomFrameRef.current);
        wheelZoomFrameRef.current = 0;
        wheelZoomLastTimeRef.current = 0;
      }
      viewModeRef.current = nextMode;
      if (nextMode === "actual" || Math.hypot(targetPan.x, targetPan.y) > 1.5) {
        captureCurrentSpreadAnchor(targetPan, targetZoom);
      } else {
        preservedAnchorRef.current = null;
      }
      const startPan = { ...panRef.current };
      const startZoom = zoomRef.current;
      if (
        prefersReducedMotion() ||
        durationMs <= 0 ||
        (Math.abs(targetZoom - startZoom) < 0.0005 &&
          Math.abs(targetPan.x - startPan.x) < 0.5 &&
          Math.abs(targetPan.y - startPan.y) < 0.5)
      ) {
        applyTransformDom(targetPan, targetZoom);
        setPan(targetPan);
        setZoom(targetZoom);
        setViewMode(nextMode);
        return;
      }
      const startTime = performance.now();
      const step = (now: number) => {
        const t = Math.min(1, (now - startTime) / durationMs);
        const eased = 1 - Math.pow(1 - t, 3);
        const currentZoom = startZoom + (targetZoom - startZoom) * eased;
        const currentPan = {
          x: startPan.x + (targetPan.x - startPan.x) * eased,
          y: startPan.y + (targetPan.y - startPan.y) * eased
        };
        applyTransformDom(currentPan, currentZoom);
        if (t < 1) {
          transformAnimFrameRef.current = window.requestAnimationFrame(step);
        } else {
          transformAnimFrameRef.current = 0;
          setPan(targetPan);
          setZoom(targetZoom);
          setViewMode(nextMode);
        }
      };
      transformAnimFrameRef.current = window.requestAnimationFrame(step);
    },
    [applyTransformDom, captureCurrentSpreadAnchor, stopTransformAnimation]
  );

  const zoomAtPoint = useCallback(
    (
      clientX: number,
      clientY: number,
      nextZoom: number,
      nextMode: PreviewViewMode,
      commitState = true,
      animate = false
    ) => {
      const stage = stageRef.current;
      if (!stage) return;
      const rect = stage.getBoundingClientRect();
      const maxZoom = Math.max(6, 4 / Math.max(0.05, effectiveFitScaleRef.current));
      const clampedZoom = Math.min(maxZoom, Math.max(MIN_SPREAD_ZOOM, nextZoom));
      const local = {
        x: clientX - rect.left - rect.width / 2,
        y: clientY - rect.top - rect.height / 2
      };
      const currentZoom = zoomRef.current;
      const currentPan = panRef.current;
      const imagePoint = {
        x: (local.x - currentPan.x) / currentZoom,
        y: (local.y - currentPan.y) / currentZoom
      };
      const nextPan = {
        x: local.x - imagePoint.x * clampedZoom,
        y: local.y - imagePoint.y * clampedZoom
      };
      if (animate) {
        animateTransformTo(nextPan, clampedZoom, nextMode);
        return;
      }
      stopTransformAnimation();
      applyTransformDom(nextPan, clampedZoom);
      viewModeRef.current = nextMode;
      if (nextMode === "actual" || Math.hypot(nextPan.x, nextPan.y) > 1.5) {
        captureCurrentSpreadAnchor(nextPan, clampedZoom);
      } else {
        preservedAnchorRef.current = null;
      }
      if (commitState) {
        setPan(nextPan);
        setZoom(clampedZoom);
        setViewMode(nextMode);
      }
    },
    [animateTransformTo, applyTransformDom, captureCurrentSpreadAnchor, stopTransformAnimation]
  );

  const stageCenterPoint = useCallback(() => {
    const stage = stageRef.current;
    if (!stage) return null;
    const rect = stage.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  }, []);

  const resetTransform = useCallback(() => {
    animateTransformTo({ x: 0, y: 0 }, 1, "fit-long-edge");
  }, [animateTransformTo]);

  const toggleActualSizeAt = useCallback(
    (clientX: number, clientY: number) => {
      cancelActivePreviewEnterAnimation();
      stopTransformAnimation();
      if (dualSlotsRef.current.outgoingPhase === "waiting") {
        beginOutgoingExit(dualSlotsRef.current.transitionId);
      }
      const fitScale = Math.max(0.05, effectiveFitScaleRef.current);
      const measured = measuredSizes.get(selectedMedia.id);
      const naturalWidth = measured?.naturalWidth ?? selectedMedia.width ?? null;
      const naturalHeight = measured?.naturalHeight ?? selectedMedia.height ?? null;
      const target = resolveDoubleClickZoomTarget({
        currentMode: viewModeRef.current,
        currentScale: fitScale * zoomRef.current,
        fitScale,
        naturalWidth,
        naturalHeight
      });
      if (target.mode === "fit-long-edge") {
        pendingDoubleClickZoomRef.current = null;
        animateTransformTo({ x: 0, y: 0 }, 1, "fit-long-edge");
        return;
      }
      pendingDoubleClickZoomRef.current = {
        mediaId: selectedMedia.id,
        clientX,
        clientY,
        needsNaturalUpgrade: target.needsNaturalUpgrade
      };
      const targetZoom = target.scale / fitScale;
      zoomAtPoint(clientX, clientY, targetZoom, "actual", true, true);
    },
    [
      animateTransformTo,
      beginOutgoingExit,
      measuredSizes,
      selectedMedia.height,
      selectedMedia.id,
      selectedMedia.width,
      stopTransformAnimation,
      zoomAtPoint
    ]
  );

  const toggleActualSizeAtCenter = useCallback(() => {
    const center = stageCenterPoint();
    if (!center) return;
    toggleActualSizeAt(center.x, center.y);
  }, [stageCenterPoint, toggleActualSizeAt]);

  useEffect(() => {
    onCommandChange({
      reset: resetTransform,
      toggleActualSize: toggleActualSizeAtCenter
    });
    return () => onCommandChange(null);
  }, [onCommandChange, resetTransform, toggleActualSizeAtCenter]);

  const stepSpread = useCallback(
    (direction: "previous" | "next") => {
      const targetIndex = stepDoublePageIndex({
        slots: scrubberSource.mediaSlots,
        totalCount,
        selectedIndex,
        direction,
        coverSolo,
        readingDirection,
        measuredSizes
      });
      if (targetIndex !== null) {
        onScrubTo(targetIndex);
      }
    },
    [
      coverSolo,
      measuredSizes,
      onScrubTo,
      readingDirection,
      scrubberSource.mediaSlots,
      selectedIndex,
      totalCount
    ]
  );

  const stepDampedWheelZoom = useCallback(
    (frameTime: number) => {
      wheelZoomFrameRef.current = 0;
      const elapsedMs =
        wheelZoomLastTimeRef.current > 0
          ? Math.max(1, Math.min(50, frameTime - wheelZoomLastTimeRef.current))
          : 1000 / 120;
      wheelZoomLastTimeRef.current = frameTime;
      const step = wheelZoomAxisRef.current.step(elapsedMs);
      const anchor = wheelZoomAnchorRef.current ?? stageCenterPoint();
      const stillActive = wheelZoomAxisRef.current.active;
      if (step !== 0 && anchor) {
        const nextZoom = zoomRef.current * Math.exp(-step * 0.0012);
        zoomAtPoint(anchor.x, anchor.y, nextZoom, "actual", !stillActive);
      } else if (!stillActive) {
        setPan(panRef.current);
        setZoom(zoomRef.current);
        setViewMode(viewModeRef.current);
      }
      if (stillActive) {
        wheelZoomFrameRef.current = window.requestAnimationFrame(stepDampedWheelZoom);
      } else {
        wheelZoomLastTimeRef.current = 0;
      }
    },
    [stageCenterPoint, zoomAtPoint]
  );

  const handleWheel = useCallback(
    (event: globalThis.WheelEvent) => {
      event.preventDefault();
      const dominantDelta =
        Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      if (event.ctrlKey) {
        stopTransformAnimation();
        wheelZoomAnchorRef.current = { x: event.clientX, y: event.clientY };
        wheelZoomAxisRef.current.push(
          normalizeWheelDelta(dominantDelta, event.deltaMode, 18, 800)
        );
        if (!wheelZoomFrameRef.current) {
          wheelZoomLastTimeRef.current = performance.now();
          wheelZoomFrameRef.current = window.requestAnimationFrame(stepDampedWheelZoom);
        }
        return;
      }
      if (dominantDelta > 0) stepSpread("next");
      else if (dominantDelta < 0) stepSpread("previous");
    },
    [stepDampedWheelZoom, stepSpread, stopTransformAnimation]
  );

  useEffect(() => {
    const node = stageRef.current;
    if (!node) return undefined;
    node.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      node.removeEventListener("wheel", handleWheel);
      if (wheelZoomFrameRef.current) {
        window.cancelAnimationFrame(wheelZoomFrameRef.current);
        wheelZoomFrameRef.current = 0;
      }
      stopTransformAnimation();
      wheelZoomAxisRef.current.stop();
    };
  }, [handleWheel, stopTransformAnimation]);

  useEffect(() => {
    function handlePreviewZoom(event: Event) {
      if (!(event instanceof CustomEvent)) return;
      const detail = event.detail as { direction?: unknown };
      if (detail.direction === "reset") {
        resetTransform();
        return;
      }
      if (detail.direction === "actual") {
        toggleActualSizeAtCenter();
        return;
      }
      const center = stageCenterPoint();
      if (!center) return;
      if (detail.direction === "in") {
        zoomAtPoint(center.x, center.y, zoomRef.current * 1.18, "actual", true, true);
      } else if (detail.direction === "out") {
        zoomAtPoint(center.x, center.y, zoomRef.current * 0.85, "actual", true, true);
      }
    }
    window.addEventListener("mangoo:preview-zoom", handlePreviewZoom);
    return () => window.removeEventListener("mangoo:preview-zoom", handlePreviewZoom);
  }, [resetTransform, stageCenterPoint, toggleActualSizeAtCenter, zoomAtPoint]);

  const handlePointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    if (
      event.target instanceof Element &&
      event.target.closest("video,audio,button,a,input,select,textarea,[data-skip-preview-pan]")
    ) {
      return;
    }
    stopTransformAnimation();
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      moved: false
    };
  }, [stopTransformAnimation]);

  const handlePointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      if (!drag.moved) {
        if (pointerDistance(drag.startX, drag.startY, event.clientX, event.clientY) < 4) {
          return;
        }
        drag.moved = true;
        drag.lastX = event.clientX;
        drag.lastY = event.clientY;
        setDragging(true);
        return;
      }
      const dx = event.clientX - drag.lastX;
      const dy = event.clientY - drag.lastY;
      drag.lastX = event.clientX;
      drag.lastY = event.clientY;
      const nextPan = { x: panRef.current.x + dx, y: panRef.current.y + dy };
      applyTransformDom(nextPan, zoomRef.current);
      if (viewModeRef.current === "actual" || Math.hypot(nextPan.x, nextPan.y) > 1.5) {
        captureCurrentSpreadAnchor(nextPan, zoomRef.current);
      } else {
        preservedAnchorRef.current = null;
      }
    },
    [applyTransformDom, captureCurrentSpreadAnchor]
  );

  const finishDrag = useCallback(
    (event: PointerEvent<HTMLDivElement>, allowEdgeTap: boolean) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      dragRef.current = null;
      setDragging(false);
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      if (drag.moved) {
        setPan(panRef.current);
        if (viewModeRef.current === "actual" || Math.hypot(panRef.current.x, panRef.current.y) > 1.5) {
          captureCurrentSpreadAnchor(panRef.current, zoomRef.current);
        } else {
          preservedAnchorRef.current = null;
        }
        return;
      }
      // Edge click-to-turn when fit-to-screen and not zoomed/panned.
      if (allowEdgeTap && viewModeRef.current === "fit-long-edge" && event.detail === 1) {
        const rect = event.currentTarget.getBoundingClientRect();
        const relativeX = (event.clientX - rect.left) / Math.max(1, rect.width);
        if (relativeX <= 0.22) {
          stepSpread(readingDirection === "rtl" ? "next" : "previous");
        } else if (relativeX >= 0.78) {
          stepSpread(readingDirection === "rtl" ? "previous" : "next");
        }
      }
    },
    [captureCurrentSpreadAnchor, readingDirection, stepSpread]
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const editableTarget =
        event.target instanceof HTMLElement &&
        (event.target.isContentEditable ||
          event.target.tagName === "INPUT" ||
          event.target.tagName === "TEXTAREA" ||
          event.target.tagName === "SELECT");
      if (matchCloseOrReturnShortcut(event, bindings, { allowSecondary: !editableTarget })) {
        event.preventDefault();
        onClosePreview();
      } else if (matchShortcut(event, bindings, "previewPrevious")) {
        event.preventDefault();
        stepSpread("previous");
      } else if (matchShortcut(event, bindings, "previewNext")) {
        event.preventDefault();
        stepSpread("next");
      } else if (matchShortcut(event, bindings, "zoomIn")) {
        const center = stageCenterPoint();
        if (!center) return;
        event.preventDefault();
        zoomAtPoint(center.x, center.y, zoomRef.current * 1.18, "actual", true, true);
      } else if (matchShortcut(event, bindings, "zoomOut")) {
        const center = stageCenterPoint();
        if (!center) return;
        event.preventDefault();
        zoomAtPoint(center.x, center.y, zoomRef.current * 0.85, "actual", true, true);
      }
    },
    [bindings, onClosePreview, stageCenterPoint, stepSpread, zoomAtPoint]
  );

  const handleMeasurePage = useCallback(
    (mediaId: number, size: { naturalWidth: number; naturalHeight: number }) => {
      if (size.naturalWidth <= 0 || size.naturalHeight <= 0) return;
      onMeasuredMediaDimensions?.(mediaId, {
        width: size.naturalWidth,
        height: size.naturalHeight
      });
      setMeasuredSizes((current) => {
        const existing = current.get(mediaId);
        if (
          existing &&
          existing.naturalWidth === size.naturalWidth &&
          existing.naturalHeight === size.naturalHeight
        ) {
          return current;
        }
        const next = new Map(current);
        next.set(mediaId, size);
        return next;
      });
      const pending = pendingDoubleClickZoomRef.current;
      if (pending && pending.mediaId === mediaId && pending.needsNaturalUpgrade && viewModeRef.current === "actual") {
        pendingDoubleClickZoomRef.current = null;
        const fitScale = Math.max(0.05, effectiveFitScaleRef.current);
        const upgraded = resolvePostMeasureDoubleClickUpgrade({
          fitScale,
          naturalWidth: size.naturalWidth,
          naturalHeight: size.naturalHeight
        });
        zoomAtPoint(pending.clientX, pending.clientY, upgraded.scale / fitScale, "actual", true, true);
      }
    },
    [onMeasuredMediaDimensions, zoomAtPoint]
  );

  const handlePageContextMenu = useCallback(
    (media: MediaRecord, event: MouseEvent<HTMLElement>) => {
      if (!onMediaContextMenu) return;
      if (
        event.target instanceof Element &&
        event.target.closest("button,a,input,select,textarea,[data-skip-preview-context-menu]")
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onMediaContextMenu({
        item: media,
        x: event.clientX,
        y: event.clientY,
        shiftKey: event.shiftKey,
        fromPreview: true
      });
    },
    [onMediaContextMenu]
  );

  const zoomedBeyondFit = viewMode === "actual" && zoom > 1.05;

  return (
    <div
      aria-label={`Double-page spread preview for ${selectedMedia.name}`}
      className="central-preview-viewport double-page-viewport"
      data-preview-dragging={dragging ? "true" : undefined}
      data-preview-mode={viewMode}
      data-preview-reading-mode="double-page"
      onContextMenu={(event) => handlePageContextMenu(selectedMedia, event)}
      onDoubleClick={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest("video,audio,button,input,select,textarea,[data-skip-preview-pan]")
        ) {
          return;
        }
        event.preventDefault();
        toggleActualSizeAt(event.clientX, event.clientY);
      }}
      onKeyDown={handleKeyDown}
      onLostPointerCapture={(event) => finishDrag(event, false)}
      onPointerCancel={(event) => finishDrag(event, false)}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(event) => finishDrag(event, true)}
      ref={stageRef}
      role="img"
      tabIndex={0}
    >
      <div
        className="double-page-transform"
        data-preview-frame-ready="true"
        ref={transformRef}
        style={{
          transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`
        }}
      >
        {([0, 1] as const).map((slotId) => {
          const layer = dualSlots.layers[slotId];
          if (!layer) {
            return null;
          }
          const isCurrent = slotId === dualSlots.currentSlot;
          const isWaitingIncoming = isCurrent && dualSlots.outgoingPhase === "waiting";
          const isEnteringJump =
            isCurrent &&
            dualSlots.outgoingPhase === "exiting" &&
            dualSlots.exitStyle === "exit-jump";
          const isEnteringSlide =
            isCurrent &&
            dualSlots.outgoingPhase === "exiting" &&
            dualSlots.exitStyle !== "exit-jump" &&
            dualSlots.slideDirection !== null;
          const isOutgoingWaiting = !isCurrent && dualSlots.outgoingPhase === "waiting";
          const isOutgoingExiting = !isCurrent && dualSlots.outgoingPhase === "exiting";
          const layerClassName = isOutgoingExiting
            ? `double-page-layer double-page-layer--${dualSlots.exitStyle ?? "exit-fade"}`
            : isOutgoingWaiting
              ? "double-page-layer double-page-layer--outgoing-wait"
              : isWaitingIncoming
                ? "double-page-layer double-page-layer--incoming"
                : isEnteringJump
                  ? "double-page-layer double-page-layer--enter-jump"
                  : isEnteringSlide
                    ? "double-page-layer double-page-layer--enter-slide"
                    : "double-page-layer double-page-layer--active";

          return (
            <div
              aria-hidden={!isCurrent || undefined}
              className={layerClassName}
              data-double-page-role={
                isCurrent ? (isWaitingIncoming ? "incoming" : "active") : "outgoing"
              }
              data-slide-dir={
                (isOutgoingExiting || isEnteringSlide) && dualSlots.slideDirection
                  ? dualSlots.slideDirection
                  : undefined
              }
              key={slotId}
              onAnimationEnd={
                isOutgoingExiting
                  ? (event) => {
                      if (event.target === event.currentTarget) {
                        finishOutgoingExit(dualSlots.transitionId);
                      }
                    }
                  : undefined
              }
            >
              <DoublePageSpreadLayer
                active={isCurrent}
                fullscreen={videoFullscreen}
                layer={layer}
                liveMediaSlots={isCurrent ? scrubberSource.mediaSlots : undefined}
                measuredSizes={measuredSizes}
                onMeasurePage={handleMeasurePage}
                onPageContextMenu={handlePageContextMenu}
                onPageReady={
                  isWaitingIncoming
                    ? (slotIndex) => {
                        handleIncomingPageReady(dualSlots.transitionId, slotIndex);
                        handleInitialPageReady(slotIndex);
                      }
                    : isCurrent
                      ? handleInitialPageReady
                      : undefined
                }
                onToggleVideoFullscreen={onToggleVideoFullscreen}
                playbackActive={isCurrent && !isWaitingIncoming}
                renderFilter={renderFilter}
                renderPageOverlay={renderPageOverlay}
                selectedMediaId={selectedMedia.id}
                stageHeight={stageSize.height}
                stageWidth={stageSize.width}
                thumbnailsByMediaId={scrubberSource.thumbnailStatesByMediaId}
                viewportRef={stageRef}
                zoom={zoom}
                zoomedBeyondFit={zoomedBeyondFit}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

function DoublePageSpreadLayer({
  layer,
  active,
  fullscreen,
  playbackActive,
  selectedMediaId,
  viewportRef,
  liveMediaSlots,
  measuredSizes,
  stageWidth,
  stageHeight,
  zoom,
  zoomedBeyondFit,
  renderFilter,
  thumbnailsByMediaId,
  onMeasurePage,
  onPageContextMenu,
  onPageReady,
  onToggleVideoFullscreen,
  renderPageOverlay
}: {
  layer: SpreadLayerSnapshot;
  active: boolean;
  fullscreen: boolean;
  playbackActive: boolean;
  selectedMediaId: number;
  viewportRef: RefObject<HTMLDivElement | null>;
  liveMediaSlots?: ReadonlyMap<number, MediaRecord>;
  measuredSizes: ReadonlyMap<number, { naturalWidth: number; naturalHeight: number }>;
  stageWidth: number;
  stageHeight: number;
  zoom: number;
  zoomedBeyondFit: boolean;
  renderFilter: PreviewRenderFilter;
  thumbnailsByMediaId: ScrubberSource["thumbnailStatesByMediaId"];
  onMeasurePage: (mediaId: number, size: { naturalWidth: number; naturalHeight: number }) => void;
  onPageContextMenu: (media: MediaRecord, event: MouseEvent<HTMLElement>) => void;
  onPageReady?: (slotIndex: number) => void;
  onToggleVideoFullscreen?: (targetMedia?: MediaRecord | null) => void;
  renderPageOverlay?: (media: MediaRecord) => ReactNode;
}) {
  const resolvedPages = useMemo(() => {
    const items = layer.visualOrderIndices.map((slotIndex) => {
      const media = liveMediaSlots?.get(slotIndex) ?? layer.mediaBySlotIndex.get(slotIndex);
      const measured = media ? measuredSizes.get(media.id) : undefined;
      const fallback = defaultNaturalSizeForMedia(media);
      return {
        slotIndex,
        media,
        naturalWidth: Math.max(1, measured?.naturalWidth ?? media?.width ?? fallback.naturalWidth),
        naturalHeight: Math.max(1, measured?.naturalHeight ?? media?.height ?? fallback.naturalHeight)
      };
    });
    const layout = computeDoublePageSpreadLayout({
      pages: items,
      stageWidth,
      stageHeight,
      gapPx: SPREAD_GAP_PX
    });
    return { items, layout };
  }, [layer, liveMediaSlots, measuredSizes, stageHeight, stageWidth]);

  return (
    <div
      className="double-page-spread"
      data-equal-height={resolvedPages.layout.equalHeight ? "true" : "false"}
      data-reading-direction={layer.direction}
      data-spread-count={resolvedPages.items.length}
      style={{
        gap: resolvedPages.items.length > 1 ? `${SPREAD_GAP_PX}px` : "0px"
      }}
    >
      {resolvedPages.items.map((page, index) => {
        const box = resolvedPages.layout.pages[index];
        if (!box) return null;
        const pageDisplayScale = box.fitScale * zoom;
        const pageKey = `${layer.key}:${page.slotIndex}:${page.media?.id ?? "slot"}`;
        const videoItemsInSpread = resolvedPages.items.filter((item) => item.media?.kind === "video");
        const isAudioFocused =
          active &&
          page.media?.kind === "video" &&
          (videoItemsInSpread.length <= 1 || page.media.id === selectedMediaId);
        return (
          <div
            className="double-page-slot"
            data-preview-media-id={active ? page.media?.id : undefined}
            key={pageKey}
            onContextMenu={
              active && page.media
                ? (event) => onPageContextMenu(page.media!, event)
                : undefined
            }
            style={{
              height: `${Math.round(box.fitHeight)}px`,
              width: `${Math.round(box.fitWidth)}px`
            }}
          >
            {page.media ? (
              page.media.kind === "video" ? (
                <StageVideoSurface
                  active={active}
                  audioFocused={isAudioFocused}
                  classPrefix="double-page"
                  fullscreen={fullscreen}
                  media={page.media}
                  onFailed={onPageReady ? () => onPageReady(page.slotIndex) : undefined}
                  onFirstPaint={onPageReady ? () => onPageReady(page.slotIndex) : undefined}
                  onMeasure={(size) => onMeasurePage(page.media!.id, size)}
                  onToggleFullscreen={onToggleVideoFullscreen}
                  playbackActive={playbackActive}
                  showControls={active}
                  viewportRef={viewportRef}
                />
              ) : (
                <>
                  {(() => {
                    const slotThumb = thumbnailsByMediaId[page.media.id];
                    const slotThumbUrl =
                      readCachedThumbnailObjectUrl(
                        thumbnailObjectUrlCacheKey(
                          page.media.id,
                          mediaThumbnailContentSignature(page.media),
                          slotThumb?.state === "ready" ? slotThumb.updatedAt : null
                        )
                      ) ?? previewPlaceholderDataUrl(page.media);
                    return slotThumbUrl ? (
                      <img
                        alt=""
                        aria-hidden="true"
                        className="double-page-slot-underlay"
                        draggable={false}
                        src={slotThumbUrl}
                      />
                    ) : null;
                  })()}
                  <div
                    className="double-page-scale-layer"
                    style={{
                      height: `${box.naturalHeight}px`,
                      transform: `scale(${box.fitScale})`,
                      width: `${box.naturalWidth}px`
                    }}
                  >
                    <MediaPreview
                      displayScale={pageDisplayScale}
                      media={page.media}
                      onMediaReady={onPageReady ? () => onPageReady(page.slotIndex) : undefined}
                      onNaturalSize={(size) => onMeasurePage(page.media!.id, size)}
                      preserveNaturalFrame
                      renderFilter={renderFilter}
                      source="original"
                      stableFrame={false}
                      thumbnail={thumbnailsByMediaId[page.media.id]}
                      zoomedBeyondFit={zoomedBeyondFit}
                    />
                  </div>
                  {renderPageOverlay ? (
                    <div className="preview-page-overlay-layer">
                      {renderPageOverlay(page.media)}
                    </div>
                  ) : null}
                </>
              )
            ) : (
              <div className="double-page-slot-skeleton" aria-hidden="true" />
            )}
          </div>
        );
      })}
    </div>
  );
}
