import {
  memo,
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
import {
  mediaThumbnailContentSignature,
  previewPlaceholderDataUrl,
  readCachedThumbnailObjectUrl,
  thumbnailObjectUrlCacheKey
} from "../../core/mediaResources";
import { matchCloseOrReturnShortcut, matchShortcut, useShortcutBindings } from "../shortcuts/shortcutBindings";
import { MediaLoadingRing } from "../loading/MediaLoadingRing";
import { FileFormatArtwork } from "../media-grid/FileFormatArtwork";
import { fileTypeLabel, formatByteSize } from "../media-grid/fileFormat";
import { MediaPreview } from "./MediaPreview";
import { StageVideoSurface } from "./StageVideoSurface";
import { cancelActivePreviewEnterAnimation } from "./previewEnterAnimation";
import {
  resolveDoubleClickZoomTarget,
  resolvePostMeasureDoubleClickUpgrade
} from "./previewDoubleClickZoom";
import { prefetchPreviewBitmap } from "./previewBitmapSource";
import {
  captureMangaScrollAnchor,
  computeMangaStripLayout,
  findMangaIndexAtOffset,
  MANGA_PAGE_GAP_PX,
  mangaDomToVirtualScrollTop,
  mangaPageDomTop,
  mangaVirtualToDomScrollTop,
  resolveMangaScrollMetrics,
  resolveMangaZoomScrollLeft,
  resolveVirtualScrollTopForAnchor,
  resolveVisibleMangaRange,
  type MangaScrollAnchor
} from "./previewReadingMode";
import { selectPreviewRenderLane } from "./previewRenderLane";
import {
  DEFAULT_PREVIEW_RENDER_FILTER,
  type PreviewRenderFilter
} from "./previewRenderSettings";
import type { ScrubberSource } from "./PreviewScrubberBar";

type PreviewViewMode = "fit-long-edge" | "actual";

interface MangaScrollStageProps {
  selectedMedia: MediaRecord;
  selectedIndex: number;
  totalCount: number;
  scrubberSource: ScrubberSource;
  scrubberDragging?: boolean;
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

const MIN_MANGA_ZOOM = 0.25;
const MAX_MANGA_ZOOM = 4;
const MAX_BASE_COLUMN_WIDTH = 1040;
const MIN_BASE_COLUMN_WIDTH = 260;
const SELF_SYNC_ECHO_WINDOW_MS = 2500;
const UNLOADED_SCRUB_DEBOUNCE_MS = 80;

export function MangaScrollStage({
  selectedMedia,
  selectedIndex,
  totalCount,
  scrubberSource,
  scrubberDragging = false,
  preservePosition = false,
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
}: MangaScrollStageProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const { bindings } = useShortcutBindings();

  const [viewport, setViewport] = useState<{ width: number; height: number } | null>(null);
  const [scrollState, setScrollState] = useState<{
    domTop: number;
    virtualTop: number;
  }>({ domTop: 0, virtualTop: 0 });
  const [zoom, setZoom] = useState(1);
  const [viewMode, setViewMode] = useState<PreviewViewMode>("fit-long-edge");
  const [dragging, setDragging] = useState(false);
  const measuredSizesRef = useRef<
    Map<number, { naturalWidth: number; naturalHeight: number }>
  >(new Map());
  const measuredSizesVersionRef = useRef(0);
  const [measuredSizesVersion, setMeasuredSizesVersion] = useState(0);

  const effectiveViewport = viewport ?? { width: 960, height: 720 };
  const effectiveViewportRef = useRef(effectiveViewport);
  effectiveViewportRef.current = effectiveViewport;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const viewModeRef = useRef(viewMode);
  viewModeRef.current = viewMode;
  const virtualScrollTopRef = useRef(0);
  const domScrollTopRef = useRef(0);
  const lastWrittenDomScrollTopRef = useRef<number | null>(null);
  const lastScrollSyncedIndexRef = useRef<number>(selectedIndex);
  const emittedIndexTimestampsRef = useRef<Map<number, number>>(new Map());
  const userScrollActiveUntilRef = useRef(0);
  const pendingScrubTimerRef = useRef<number | null>(null);
  const initialScrolledRef = useRef(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
  } | null>(null);
  const preservePositionRef = useRef(preservePosition);
  preservePositionRef.current = preservePosition;
  const scrollJumpAnimFrameRef = useRef(0);
  const zoomAnimFrameRef = useRef(0);
  const pendingDoubleClickZoomRef = useRef<{
    mediaId: number;
    clientX: number;
    clientY: number;
    pageIndex?: number;
    needsNaturalUpgrade: boolean;
  } | null>(null);
  const wheelScrollAxisRef = useRef(
    new DampedMotionAxis({
      acceleration: 0.34,
      accelerationDelta: 460,
      durationMs: 190
    })
  );
  const wheelScrollXAxisRef = useRef(
    new DampedMotionAxis({
      acceleration: 0.34,
      accelerationDelta: 460,
      durationMs: 190
    })
  );
  const wheelScrollLeftRef = useRef(0);
  const wheelLastWrittenLeftRef = useRef<number | null>(null);
  const wheelScrollFrameRef = useRef(0);
  const wheelScrollLastTimeRef = useRef(0);
  const firstFrameReportedRef = useRef(false);
  const initialSelectedIndexRef = useRef(selectedIndex);
  const onFirstFrameReadyRef = useRef(onFirstFrameReady);
  onFirstFrameReadyRef.current = onFirstFrameReady;
  const scrollRafRef = useRef(0);
  const lastRenderedRangeRef = useRef<{ start: number; end: number }>({ start: 0, end: -1 });
  const mediaSlotsRef = useRef(scrubberSource.mediaSlots);
  mediaSlotsRef.current = scrubberSource.mediaSlots;
  const scrubberDraggingRef = useRef(scrubberDragging);
  scrubberDraggingRef.current = scrubberDragging;

  const notifyFirstFrameReady = useCallback(() => {
    if (firstFrameReportedRef.current) return;
    firstFrameReportedRef.current = true;
    onFirstFrameReadyRef.current?.();
  }, []);

  useEffect(() => {
    onPreviewMediaSettled(selectedMedia.id);
  }, [onPreviewMediaSettled, selectedMedia.id]);

  useEffect(() => {
    if (firstFrameReportedRef.current) return undefined;
    if (totalCount === 0) {
      notifyFirstFrameReady();
      return undefined;
    }
    if (!viewport) return undefined;
    const failsafeTimer = window.setTimeout(() => {
      notifyFirstFrameReady();
    }, 1200);
    return () => window.clearTimeout(failsafeTimer);
  }, [notifyFirstFrameReady, totalCount, viewport]);

  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node) return undefined;
    const measure = () => {
      const width = node.clientWidth || node.getBoundingClientRect().width;
      const height = node.clientHeight || node.getBoundingClientRect().height;
      if (width > 0 && height > 0) {
        setViewport((current) =>
          current &&
          Math.abs(current.width - width) < 1 &&
          Math.abs(current.height - height) < 1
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

  const baseColumnWidth = useMemo(
    () =>
      Math.max(
        MIN_BASE_COLUMN_WIDTH,
        Math.min(MAX_BASE_COLUMN_WIDTH, Math.floor(effectiveViewport.width - 32))
      ),
    [effectiveViewport.width]
  );

  const columnWidth = useMemo(
    () => Math.max(200, Math.round(baseColumnWidth * zoom)),
    [baseColumnWidth, zoom]
  );

  const stripLayout = useMemo(
    () =>
      computeMangaStripLayout({
        totalCount,
        columnWidth,
        slots: scrubberSource.mediaSlots,
        measuredSizes: measuredSizesRef.current,
        gapPx: MANGA_PAGE_GAP_PX
      }),
    [columnWidth, measuredSizesVersion, scrubberSource.mediaSlots, totalCount]
  );

  const scrollMetrics = useMemo(
    () =>
      resolveMangaScrollMetrics({
        totalHeight: stripLayout.totalHeight,
        viewportHeight: effectiveViewport.height
      }),
    [effectiveViewport.height, stripLayout.totalHeight]
  );

  const stripLayoutRef = useRef(stripLayout);
  const scrollMetricsRef = useRef(scrollMetrics);
  const prevColumnWidthRef = useRef(columnWidth);
  const anchorRef = useRef<MangaScrollAnchor | null>(null);
  const pendingZoomAnchorRef = useRef<{
    anchor: MangaScrollAnchor;
    previousColumnWidth: number;
    previousScrollLeft: number;
    pointerViewportX: number;
  } | null>(null);

  const writeScrollPosition = useCallback(
    (
      nextVirtualTop: number,
      options?: { updateState?: boolean; anchor?: MangaScrollAnchor | null }
    ) => {
      const updateState = options?.updateState ?? true;
      const node = scrollRef.current;
      const metrics = scrollMetricsRef.current;
      const layout = stripLayoutRef.current;
      const clampedVirtual = Math.max(0, Math.min(metrics.virtualMaxScroll, nextVirtualTop));
      const nextDom = mangaVirtualToDomScrollTop(clampedVirtual, metrics);
      virtualScrollTopRef.current = clampedVirtual;
      domScrollTopRef.current = nextDom;
      lastWrittenDomScrollTopRef.current = nextDom;

      const suppliedAnchor = options?.anchor;
      if (suppliedAnchor) {
        const clampDelta = nextVirtualTop - clampedVirtual;
        anchorRef.current =
          Math.abs(clampDelta) > 0.5
            ? {
                ...suppliedAnchor,
                viewportY: suppliedAnchor.viewportY + clampDelta
              }
            : suppliedAnchor;
      } else {
        const focusViewportY = Math.max(
          0,
          (node?.clientHeight ?? effectiveViewportRef.current.height) * 0.35
        );
        anchorRef.current = captureMangaScrollAnchor({
          layout,
          virtualScrollTop: clampedVirtual,
          viewportY: focusViewportY
        });
      }

      if (node && Math.abs(node.scrollTop - nextDom) >= 0.5) {
        node.scrollTop = nextDom;
      }
      if (updateState) {
        setScrollState((current) =>
          Math.abs(current.domTop - nextDom) < 0.5 &&
          Math.abs(current.virtualTop - clampedVirtual) < 0.5
            ? current
            : { domTop: nextDom, virtualTop: clampedVirtual }
        );
      }
    },
    []
  );

  // Preserve visual scroll anchor synchronously across zoom, window/sidebar
  // resize, compressed-scroll threshold changes, and page measurements.
  useLayoutEffect(() => {
    const layoutChanged = stripLayoutRef.current !== stripLayout;
    const metricsChanged = scrollMetricsRef.current !== scrollMetrics;
    const widthChanged = prevColumnWidthRef.current !== columnWidth;
    stripLayoutRef.current = stripLayout;
    scrollMetricsRef.current = scrollMetrics;
    prevColumnWidthRef.current = columnWidth;

    const pendingZoom = pendingZoomAnchorRef.current;
    pendingZoomAnchorRef.current = null;

    if (!initialScrolledRef.current) {
      return;
    }
    if (!layoutChanged && !metricsChanged && !widthChanged && !pendingZoom) {
      return;
    }

    const anchor = pendingZoom?.anchor ?? anchorRef.current;
    if (!anchor || anchor.index < 0 || anchor.index >= stripLayout.heights.length) {
      return;
    }
    const expectedVirtual = resolveVirtualScrollTopForAnchor({
      layout: stripLayout,
      anchor,
      virtualMaxScroll: scrollMetrics.virtualMaxScroll
    });
    const expectedDom = mangaVirtualToDomScrollTop(expectedVirtual, scrollMetrics);
    const node = scrollRef.current;
    if (
      pendingZoom ||
      Math.abs(expectedVirtual - virtualScrollTopRef.current) > 0.5 ||
      Math.abs(expectedDom - domScrollTopRef.current) > 0.5 ||
      (node && Math.abs(node.scrollTop - expectedDom) > 0.5)
    ) {
      writeScrollPosition(expectedVirtual, { anchor });
    } else if (layoutChanged || metricsChanged) {
      setScrollState((current) =>
        Math.abs(current.domTop - domScrollTopRef.current) < 0.5 &&
        Math.abs(current.virtualTop - virtualScrollTopRef.current) < 0.5
          ? current
          : {
              domTop: domScrollTopRef.current,
              virtualTop: virtualScrollTopRef.current
            }
      );
    }
    if (pendingZoom && node) {
      node.scrollLeft = resolveMangaZoomScrollLeft({
        previousColumnWidth: pendingZoom.previousColumnWidth,
        nextColumnWidth: columnWidth,
        viewportWidth: effectiveViewport.width,
        previousScrollLeft: pendingZoom.previousScrollLeft,
        pointerViewportX: pendingZoom.pointerViewportX
      });
    }
  }, [columnWidth, effectiveViewport.width, scrollMetrics, stripLayout, writeScrollPosition]);

  const syncAnchor = pendingZoomAnchorRef.current?.anchor ?? anchorRef.current;
  const needsSyncReanchor =
    initialScrolledRef.current &&
    syncAnchor !== null &&
    syncAnchor.index >= 0 &&
    syncAnchor.index < stripLayout.heights.length &&
    (pendingZoomAnchorRef.current !== null ||
      stripLayoutRef.current !== stripLayout ||
      scrollMetricsRef.current !== scrollMetrics);
  const renderVirtualTop = needsSyncReanchor
    ? resolveVirtualScrollTopForAnchor({
        layout: stripLayout,
        anchor: syncAnchor,
        virtualMaxScroll: scrollMetrics.virtualMaxScroll
      })
    : scrollState.virtualTop;
  const renderDomTop = needsSyncReanchor
    ? mangaVirtualToDomScrollTop(renderVirtualTop, scrollMetrics)
    : scrollState.domTop;

  const visibleRange = useMemo(
    () =>
      viewport === null
        ? { start: 0, end: -1, activeIndex: -1 }
        : resolveVisibleMangaRange({
            layout: stripLayout,
            scrollTop: renderVirtualTop,
            viewportHeight: viewport.height,
            overscanBefore: 2,
            overscanAfter: 3
          }),
    [renderVirtualTop, stripLayout, viewport]
  );
  lastRenderedRangeRef.current = { start: visibleRange.start, end: visibleRange.end };

  const stopJumpScrollAnimation = useCallback(() => {
    if (scrollJumpAnimFrameRef.current) {
      window.cancelAnimationFrame(scrollJumpAnimFrameRef.current);
      scrollJumpAnimFrameRef.current = 0;
    }
  }, []);

  const stopZoomAnimation = useCallback(() => {
    if (zoomAnimFrameRef.current) {
      window.cancelAnimationFrame(zoomAnimFrameRef.current);
      zoomAnimFrameRef.current = 0;
    }
  }, []);

  useEffect(
    () => () => {
      stopJumpScrollAnimation();
      stopZoomAnimation();
    },
    [stopJumpScrollAnimation, stopZoomAnimation]
  );

  // Sync scroll position ONLY on initial enter (once real viewport dimensions
  // are known) or genuinely external jumps (scrubber bar drag, titlebar
  // Prev/Next, keyboard Prev/Next). Never yank scrollTop while the user scrolls.
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node || !viewport || selectedIndex < 0 || selectedIndex >= totalCount) return;

    const now = performance.now();
    const emittedAt = emittedIndexTimestampsRef.current.get(selectedIndex);
    if (emittedAt !== undefined) {
      emittedIndexTimestampsRef.current.delete(selectedIndex);
      if (
        initialScrolledRef.current &&
        !scrubberDraggingRef.current &&
        now - emittedAt < SELF_SYNC_ECHO_WINDOW_MS
      ) {
        return;
      }
    }

    const isInitial = !initialScrolledRef.current;
    if (initialScrolledRef.current) {
      if (selectedIndex === lastScrollSyncedIndexRef.current) {
        return;
      }
      if (!scrubberDraggingRef.current && now < userScrollActiveUntilRef.current) {
        return;
      }
    }

    initialScrolledRef.current = true;
    lastScrollSyncedIndexRef.current = selectedIndex;
    stopJumpScrollAnimation();
    wheelScrollAxisRef.current.stop();
    wheelScrollXAxisRef.current.stop();
    if (!isInitial && !preservePositionRef.current && (zoomRef.current !== 1 || viewModeRef.current !== "fit-long-edge")) {
      stopZoomAnimation();
      pendingDoubleClickZoomRef.current = null;
      zoomRef.current = 1;
      viewModeRef.current = "fit-long-edge";
      setZoom(1);
      setViewMode("fit-long-edge");
    }
    const targetVirtualTop = stripLayoutRef.current.offsets[selectedIndex] ?? 0;
    if (
      isInitial ||
      scrubberDraggingRef.current ||
      prefersReducedMotion() ||
      Math.abs(targetVirtualTop - virtualScrollTopRef.current) < 4
    ) {
      writeScrollPosition(targetVirtualTop, {
        anchor: { index: selectedIndex, fractionInPage: 0, viewportY: 0 }
      });
      return;
    }

    const startVirtualTop = virtualScrollTopRef.current;
    const delta = targetVirtualTop - startVirtualTop;
    const startTime = performance.now();
    const durationMs = 240;
    const step = (frameTime: number) => {
      const progress = Math.min(1, (frameTime - startTime) / durationMs);
      const eased = 1 - Math.pow(1 - progress, 3);
      const nextVirtual = startVirtualTop + delta * eased;
      writeScrollPosition(
        nextVirtual,
        progress >= 1
          ? { anchor: { index: selectedIndex, fractionInPage: 0, viewportY: 0 } }
          : undefined
      );
      if (progress < 1) {
        scrollJumpAnimFrameRef.current = window.requestAnimationFrame(step);
      } else {
        scrollJumpAnimFrameRef.current = 0;
      }
    };
    scrollJumpAnimFrameRef.current = window.requestAnimationFrame(step);
  }, [selectedIndex, stopJumpScrollAnimation, stopZoomAnimation, totalCount, viewport, writeScrollPosition]);

  // Request missing media slots around visible window (`endIndex` is exclusive).
  useEffect(() => {
    if (totalCount <= 0 || visibleRange.end < visibleRange.start) return;
    const windowStart = Math.max(0, visibleRange.start - 6);
    const windowEndExclusive = Math.min(totalCount, visibleRange.end + 15);
    let missing = false;
    for (let i = windowStart; i < windowEndExclusive; i += 1) {
      if (!scrubberSource.mediaSlots.has(i)) {
        missing = true;
        break;
      }
    }
    if (missing) {
      scrubberSource.requestMediaWindow(windowStart, windowEndExclusive);
    }
  }, [scrubberSource, totalCount, visibleRange.end, visibleRange.start]);

  // Prefetch ahead image pages in the manga strip into the decoded bitmap pool.
  useEffect(() => {
    if (scrubberDragging || visibleRange.end < visibleRange.start) return;
    const controller = new AbortController();
    const dpr = typeof window === "undefined" ? 1 : Math.min(2, window.devicePixelRatio || 1);
    const viewportLongPx = Math.max(
      1024,
      Math.ceil(Math.max(columnWidth, effectiveViewport.height) * dpr)
    );
    const prefetchIndices: number[] = [];
    const aheadEnd = Math.min(totalCount - 1, visibleRange.end + 4);
    for (let i = visibleRange.end + 1; i <= aheadEnd; i += 1) {
      prefetchIndices.push(i);
    }
    const behindStart = Math.max(0, visibleRange.start - 2);
    for (let i = visibleRange.start - 1; i >= behindStart; i -= 1) {
      prefetchIndices.push(i);
    }
    for (const i of prefetchIndices) {
      const media = scrubberSource.mediaSlots.get(i);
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
    columnWidth,
    effectiveViewport.height,
    scrubberDragging,
    scrubberSource.mediaSlots,
    totalCount,
    visibleRange.end,
    visibleRange.start
  ]);

  const activeNaturalWidth = useMemo(() => {
    const measured = measuredSizesRef.current.get(selectedMedia.id);
    return measured?.naturalWidth ?? selectedMedia.width ?? columnWidth;
  }, [columnWidth, measuredSizesVersion, selectedMedia.id, selectedMedia.width]);

  const effectiveScale = activeNaturalWidth > 0 ? columnWidth / activeNaturalWidth : zoom;

  useEffect(() => {
    onViewStateChange({ mode: viewMode, scale: effectiveScale });
  }, [effectiveScale, onViewStateChange, viewMode]);

  const emitSelectionIndex = useCallback(
    (targetIndex: number) => {
      lastScrollSyncedIndexRef.current = targetIndex;
      const map = emittedIndexTimestampsRef.current;
      map.set(targetIndex, performance.now());
      if (map.size > 24) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      onScrubTo(targetIndex);
    },
    [onScrubTo]
  );

  const applyZoom = useCallback(
    (
      nextZoom: number,
      nextMode: PreviewViewMode,
      pointer?: { clientX: number; clientY: number; pageIndex?: number }
    ) => {
      const clamped = Math.min(MAX_MANGA_ZOOM, Math.max(MIN_MANGA_ZOOM, nextZoom));
      const node = scrollRef.current;
      const previousZoom = zoomRef.current;
      wheelScrollAxisRef.current.stop();
      wheelScrollXAxisRef.current.stop();
      if (node && previousZoom > 0 && Math.abs(clamped - previousZoom) > 0.0005) {
        const rect = node.getBoundingClientRect();
        const pointerViewportY = pointer
          ? Math.max(0, Math.min(node.clientHeight, pointer.clientY - rect.top))
          : node.clientHeight * 0.35;
        const pointerViewportX = pointer
          ? Math.max(0, Math.min(node.clientWidth, pointer.clientX - rect.left))
          : node.clientWidth / 2;
        const capturedAnchor = captureMangaScrollAnchor({
          layout: stripLayoutRef.current,
          virtualScrollTop: virtualScrollTopRef.current,
          viewportY: pointerViewportY,
          preferredIndex: pointer?.pageIndex
        });
        if (capturedAnchor) {
          anchorRef.current = capturedAnchor;
          pendingZoomAnchorRef.current = {
            anchor: capturedAnchor,
            previousColumnWidth: prevColumnWidthRef.current,
            previousScrollLeft: node.scrollLeft,
            pointerViewportX
          };
        }
      }
      zoomRef.current = clamped;
      viewModeRef.current = nextMode;
      setZoom(clamped);
      setViewMode(nextMode);
    },
    []
  );

  const animateZoomTo = useCallback(
    (
      nextZoom: number,
      nextMode: PreviewViewMode,
      pointer?: { clientX: number; clientY: number; pageIndex?: number }
    ) => {
      stopZoomAnimation();
      const targetZoom = Math.min(MAX_MANGA_ZOOM, Math.max(MIN_MANGA_ZOOM, nextZoom));
      const startZoom = zoomRef.current;
      if (prefersReducedMotion() || Math.abs(targetZoom - startZoom) < 0.005) {
        applyZoom(targetZoom, nextMode, pointer);
        return;
      }
      const startTime = performance.now();
      const durationMs = 200;
      const step = (frameTime: number) => {
        const progress = Math.min(1, (frameTime - startTime) / durationMs);
        const eased = 1 - Math.pow(1 - progress, 3);
        const current = startZoom + (targetZoom - startZoom) * eased;
        applyZoom(current, progress >= 1 ? nextMode : "actual", pointer);
        if (progress < 1) {
          zoomAnimFrameRef.current = window.requestAnimationFrame(step);
        } else {
          zoomAnimFrameRef.current = 0;
        }
      };
      zoomAnimFrameRef.current = window.requestAnimationFrame(step);
    },
    [applyZoom, stopZoomAnimation]
  );

  const resetZoom = useCallback(() => {
    pendingDoubleClickZoomRef.current = null;
    animateZoomTo(1, "fit-long-edge");
  }, [animateZoomTo]);

  const toggleActualSizeAt = useCallback(
    (pointer?: { clientX: number; clientY: number; pageIndex?: number }) => {
      cancelActivePreviewEnterAnimation();
      stopJumpScrollAnimation();
      const targetMedia =
        pointer?.pageIndex !== undefined
          ? mediaSlotsRef.current.get(pointer.pageIndex) ?? selectedMedia
          : selectedMedia;
      const measured = measuredSizesRef.current.get(targetMedia.id);
      const knownNaturalWidth = measured?.naturalWidth ?? targetMedia.width ?? null;
      const knownNaturalHeight = measured?.naturalHeight ?? targetMedia.height ?? null;
      const fitScale =
        knownNaturalWidth && knownNaturalWidth > 0 && baseColumnWidth > 0
          ? baseColumnWidth / knownNaturalWidth
          : null;
      const currentScale = fitScale !== null ? fitScale * zoomRef.current : zoomRef.current;
      const target = resolveDoubleClickZoomTarget({
        currentMode: viewModeRef.current,
        currentScale,
        fitScale,
        naturalWidth: knownNaturalWidth,
        naturalHeight: knownNaturalHeight
      });
      if (target.mode === "fit-long-edge") {
        pendingDoubleClickZoomRef.current = null;
        animateZoomTo(1, "fit-long-edge", pointer);
        return;
      }
      pendingDoubleClickZoomRef.current = {
        mediaId: targetMedia.id,
        clientX: pointer?.clientX ?? 0,
        clientY: pointer?.clientY ?? 0,
        pageIndex: pointer?.pageIndex,
        needsNaturalUpgrade: target.needsNaturalUpgrade
      };
      const targetZoom = fitScale !== null && fitScale > 0 ? target.scale / fitScale : target.scale;
      animateZoomTo(targetZoom, "actual", pointer);
    },
    [
      animateZoomTo,
      baseColumnWidth,
      selectedMedia,
      stopJumpScrollAnimation
    ]
  );

  const toggleActualSize = useCallback(() => {
    toggleActualSizeAt();
  }, [toggleActualSizeAt]);

  useEffect(() => {
    onCommandChange({
      reset: resetZoom,
      toggleActualSize
    });
    return () => onCommandChange(null);
  }, [onCommandChange, resetZoom, toggleActualSize]);

  useEffect(() => {
    function handlePreviewZoom(event: Event) {
      if (!(event instanceof CustomEvent)) return;
      const detail = event.detail as { direction?: unknown };
      if (detail.direction === "reset") {
        resetZoom();
      } else if (detail.direction === "actual") {
        toggleActualSize();
      } else if (detail.direction === "in") {
        applyZoom(zoomRef.current * 1.15, "actual");
      } else if (detail.direction === "out") {
        applyZoom(zoomRef.current * 0.87, "actual");
      }
    }
    window.addEventListener("mangoo:preview-zoom", handlePreviewZoom);
    return () => window.removeEventListener("mangoo:preview-zoom", handlePreviewZoom);
  }, [applyZoom, resetZoom, toggleActualSize]);

  const syncSelectionForVirtualTop = useCallback(
    (virtualTop: number, viewportHeight: number) => {
      const layout = stripLayoutRef.current;
      const nextRange = resolveVisibleMangaRange({
        layout,
        scrollTop: virtualTop,
        viewportHeight
      });
      if (nextRange.activeIndex < 0) return;

      anchorRef.current = captureMangaScrollAnchor({
        layout,
        virtualScrollTop: virtualTop,
        viewportY: Math.max(0, viewportHeight * 0.35)
      });

      if (nextRange.activeIndex === lastScrollSyncedIndexRef.current) {
        return;
      }

      if (pendingScrubTimerRef.current !== null) {
        window.clearTimeout(pendingScrubTimerRef.current);
        pendingScrubTimerRef.current = null;
      }

      if (mediaSlotsRef.current.has(nextRange.activeIndex)) {
        emitSelectionIndex(nextRange.activeIndex);
      } else {
        const targetIndex = nextRange.activeIndex;
        pendingScrubTimerRef.current = window.setTimeout(() => {
          pendingScrubTimerRef.current = null;
          emitSelectionIndex(targetIndex);
        }, UNLOADED_SCRUB_DEBOUNCE_MS);
      }
    },
    [emitSelectionIndex]
  );

  const stepDampedWheelScroll = useCallback(
    (frameTime: number) => {
      wheelScrollFrameRef.current = 0;
      const elapsedMs =
        wheelScrollLastTimeRef.current > 0
          ? Math.max(1, frameTime - wheelScrollLastTimeRef.current)
          : 1000 / 120;
      wheelScrollLastTimeRef.current = frameTime;
      const yStep = wheelScrollAxisRef.current.step(elapsedMs);
      const xStep = wheelScrollXAxisRef.current.step(elapsedMs);
      const node = scrollRef.current;
      if (node && yStep !== 0) {
        const prevVirtual = virtualScrollTopRef.current;
        const nextVirtual = Math.max(
          0,
          Math.min(scrollMetricsRef.current.virtualMaxScroll, prevVirtual + yStep)
        );
        if (Math.abs(nextVirtual - prevVirtual) < 0.1) {
          wheelScrollAxisRef.current.stop();
        } else {
          userScrollActiveUntilRef.current = performance.now() + 260;
          writeScrollPosition(nextVirtual);
          syncSelectionForVirtualTop(nextVirtual, node.clientHeight);
        }
      }
      if (node && xStep !== 0) {
        const currentLeft = node.scrollLeft;
        const maxScrollLeft = Math.max(0, node.scrollWidth - node.clientWidth);
        if (Math.abs(currentLeft - wheelScrollLeftRef.current) > 4) {
          wheelScrollLeftRef.current = currentLeft;
          wheelScrollXAxisRef.current.stop();
        } else {
          const nextLeft = Math.max(0, Math.min(maxScrollLeft, wheelScrollLeftRef.current + xStep));
          wheelScrollLeftRef.current = nextLeft;
          wheelLastWrittenLeftRef.current = nextLeft;
          node.scrollLeft = nextLeft;
          if ((xStep < 0 && nextLeft <= 0) || (xStep > 0 && nextLeft >= maxScrollLeft)) {
            wheelScrollXAxisRef.current.stop();
          }
        }
      }
      if (wheelScrollAxisRef.current.active || wheelScrollXAxisRef.current.active) {
        wheelScrollFrameRef.current = window.requestAnimationFrame(stepDampedWheelScroll);
      } else {
        wheelScrollLastTimeRef.current = 0;
      }
    },
    [syncSelectionForVirtualTop, writeScrollPosition]
  );

  const handleWheel = useCallback(
    (event: globalThis.WheelEvent) => {
      stopJumpScrollAnimation();
      if (event.ctrlKey || event.metaKey) {
        stopZoomAnimation();
        event.preventDefault();
        const delta = normalizeWheelDelta(event.deltaY, event.deltaMode, 18, 600);
        const factor = Math.exp(-delta * 0.0014);
        applyZoom(zoomRef.current * factor, "actual", {
          clientX: event.clientX,
          clientY: event.clientY
        });
        return;
      }
      const node = scrollRef.current;
      if (!node) return;

      let deltaX = normalizeWheelDelta(
        event.deltaX,
        event.deltaMode,
        36,
        node.clientWidth || 900
      );
      let deltaY = normalizeWheelDelta(
        event.deltaY,
        event.deltaMode,
        42,
        node.clientHeight || 1200
      );
      if (event.shiftKey && deltaX === 0 && deltaY !== 0) {
        deltaX = deltaY;
        deltaY = 0;
      }
      if (deltaX === 0 && deltaY === 0) return;

      const maxScrollX = Math.max(0, node.scrollWidth - node.clientWidth);
      const maxVirtualY = scrollMetricsRef.current.virtualMaxScroll;
      const canX =
        deltaX !== 0 &&
        maxScrollX > 0 &&
        (deltaX > 0 ? node.scrollLeft < maxScrollX : node.scrollLeft > 0);
      const canY =
        deltaY !== 0 &&
        maxVirtualY > 0 &&
        (deltaY > 0
          ? virtualScrollTopRef.current < maxVirtualY
          : virtualScrollTopRef.current > 0);
      if (!canX && !canY) return;

      event.preventDefault();
      const isTrackpadMicroDelta =
        event.deltaMode === WheelEvent.DOM_DELTA_PIXEL &&
        Math.abs(deltaX) < 36 &&
        Math.abs(deltaY) < 36 &&
        !wheelScrollFrameRef.current;

      if (isTrackpadMicroDelta || prefersReducedMotion()) {
        if (canX) {
          wheelScrollXAxisRef.current.stop();
          const nextLeft = Math.max(0, Math.min(maxScrollX, node.scrollLeft + deltaX));
          wheelScrollLeftRef.current = nextLeft;
          wheelLastWrittenLeftRef.current = nextLeft;
          node.scrollLeft = nextLeft;
        }
        if (canY) {
          wheelScrollAxisRef.current.stop();
          const nextVirtual = Math.max(
            0,
            Math.min(maxVirtualY, virtualScrollTopRef.current + deltaY)
          );
          userScrollActiveUntilRef.current = performance.now() + 260;
          writeScrollPosition(nextVirtual);
          syncSelectionForVirtualTop(nextVirtual, node.clientHeight);
        }
        return;
      }

      if (!wheelScrollFrameRef.current) {
        wheelScrollLeftRef.current = node.scrollLeft;
      }
      if (canX) {
        wheelScrollXAxisRef.current.push(deltaX);
      }
      if (canY) {
        userScrollActiveUntilRef.current = performance.now() + 260;
        wheelScrollAxisRef.current.push(deltaY);
      }
      if (
        !wheelScrollFrameRef.current &&
        (wheelScrollAxisRef.current.active || wheelScrollXAxisRef.current.active)
      ) {
        wheelScrollLastTimeRef.current = performance.now();
        wheelScrollFrameRef.current = window.requestAnimationFrame(stepDampedWheelScroll);
      }
    },
    [
      applyZoom,
      stepDampedWheelScroll,
      stopJumpScrollAnimation,
      stopZoomAnimation,
      syncSelectionForVirtualTop,
      writeScrollPosition
    ]
  );

  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return undefined;
    node.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      node.removeEventListener("wheel", handleWheel);
      if (wheelScrollFrameRef.current) {
        window.cancelAnimationFrame(wheelScrollFrameRef.current);
        wheelScrollFrameRef.current = 0;
      }
      wheelScrollAxisRef.current.stop();
      wheelScrollXAxisRef.current.stop();
    };
  }, [handleWheel]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current) {
        window.cancelAnimationFrame(scrollRafRef.current);
      }
      if (pendingScrubTimerRef.current !== null) {
        window.clearTimeout(pendingScrubTimerRef.current);
      }
    };
  }, []);

  const handleScroll = useCallback(() => {
    const node = scrollRef.current;
    if (!node) return;
    const writtenLeft = wheelLastWrittenLeftRef.current;
    const leftChangedExternally =
      writtenLeft === null
        ? Math.abs(node.scrollLeft - wheelScrollLeftRef.current) > 1.5
        : Math.abs(node.scrollLeft - writtenLeft) > 1.5;
    if (leftChangedExternally) {
      wheelScrollXAxisRef.current.stop();
      wheelLastWrittenLeftRef.current = null;
      wheelScrollLeftRef.current = node.scrollLeft;
    }

    // Ignore native scroll echo that matches what our own virtual scroll step just wrote.
    const written = lastWrittenDomScrollTopRef.current;
    const topChangedExternally =
      written === null
        ? Math.abs(node.scrollTop - domScrollTopRef.current) > 0.75
        : Math.abs(node.scrollTop - written) > 0.75;
    if (!topChangedExternally) {
      return;
    }
    // User dragged the scrollbar or triggered native scroll: stop vertical wheel momentum
    // and adopt the DOM scrollTop as the authoritative position immediately so
    // layout anchoring never snaps back to a stale pre-drag index.
    wheelScrollAxisRef.current.stop();
    userScrollActiveUntilRef.current = performance.now() + 320;
    lastWrittenDomScrollTopRef.current = null;
    const liveDom = node.scrollTop;
    const liveVirtual = mangaDomToVirtualScrollTop(liveDom, scrollMetricsRef.current);
    domScrollTopRef.current = liveDom;
    virtualScrollTopRef.current = liveVirtual;
    const liveLayout = stripLayoutRef.current;
    anchorRef.current = captureMangaScrollAnchor({
      layout: liveLayout,
      virtualScrollTop: liveVirtual,
      viewportY: Math.max(0, node.clientHeight * 0.35)
    });

    if (scrollRafRef.current) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = 0;
      const currentNode = scrollRef.current;
      if (!currentNode) return;
      const metrics = scrollMetricsRef.current;
      const layout = stripLayoutRef.current;
      const nextDom = currentNode.scrollTop;
      const nextVirtual = mangaDomToVirtualScrollTop(nextDom, metrics);
      domScrollTopRef.current = nextDom;
      virtualScrollTopRef.current = nextVirtual;
      const nextRange = resolveVisibleMangaRange({
        layout,
        scrollTop: nextVirtual,
        viewportHeight: currentNode.clientHeight,
        overscanBefore: 2,
        overscanAfter: 3
      });
      if (
        metrics.compressed ||
        nextRange.start !== lastRenderedRangeRef.current.start ||
        nextRange.end !== lastRenderedRangeRef.current.end
      ) {
        lastRenderedRangeRef.current = { start: nextRange.start, end: nextRange.end };
        setScrollState({
          domTop: nextDom,
          virtualTop: nextVirtual
        });
      }
      syncSelectionForVirtualTop(nextVirtual, currentNode.clientHeight);
    });
  }, [syncSelectionForVirtualTop]);

  const handlePointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    if (
      event.target instanceof Element &&
      event.target.closest("button,a,input,video,audio,[data-skip-preview-pan]")
    ) {
      return;
    }
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    stopJumpScrollAnimation();
    stopZoomAnimation();
    wheelScrollAxisRef.current.stop();
    wheelScrollXAxisRef.current.stop();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      moved: false
    };
  }, [stopJumpScrollAnimation, stopZoomAnimation]);

  const handlePointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      const node = scrollRef.current;
      if (!drag || drag.pointerId !== event.pointerId || !node) return;
      if (!drag.moved) {
        if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 4) {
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
      node.scrollLeft -= dx;
      if (dy !== 0) {
        userScrollActiveUntilRef.current = performance.now() + 260;
        const nextVirtual = Math.max(
          0,
          Math.min(scrollMetricsRef.current.virtualMaxScroll, virtualScrollTopRef.current - dy)
        );
        writeScrollPosition(nextVirtual);
        syncSelectionForVirtualTop(nextVirtual, node.clientHeight);
      }
    },
    [syncSelectionForVirtualTop, writeScrollPosition]
  );

  const endDrag = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }, []);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const node = scrollRef.current;
      const editableTarget =
        event.target instanceof HTMLElement &&
        (event.target.isContentEditable ||
          event.target.tagName === "INPUT" ||
          event.target.tagName === "TEXTAREA" ||
          event.target.tagName === "SELECT");
      if (matchCloseOrReturnShortcut(event, bindings, { allowSecondary: !editableTarget })) {
        event.preventDefault();
        onClosePreview();
      } else if (matchShortcut(event, bindings, "zoomIn")) {
        event.preventDefault();
        applyZoom(zoomRef.current * 1.15, "actual");
      } else if (matchShortcut(event, bindings, "zoomOut")) {
        event.preventDefault();
        applyZoom(zoomRef.current * 0.87, "actual");
      } else if (event.key === "ArrowDown" || event.key === "PageDown" || event.key === " ") {
        if (!node) return;
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 180 : Math.round(node.clientHeight * 0.85);
        userScrollActiveUntilRef.current = performance.now() + 260;
        const nextVirtual = Math.max(
          0,
          Math.min(scrollMetricsRef.current.virtualMaxScroll, virtualScrollTopRef.current + step)
        );
        writeScrollPosition(nextVirtual);
        syncSelectionForVirtualTop(nextVirtual, node.clientHeight);
      } else if (event.key === "ArrowUp" || event.key === "PageUp") {
        if (!node) return;
        event.preventDefault();
        const step = event.key === "ArrowUp" ? -180 : -Math.round(node.clientHeight * 0.85);
        userScrollActiveUntilRef.current = performance.now() + 260;
        const nextVirtual = Math.max(
          0,
          Math.min(scrollMetricsRef.current.virtualMaxScroll, virtualScrollTopRef.current + step)
        );
        writeScrollPosition(nextVirtual);
        syncSelectionForVirtualTop(nextVirtual, node.clientHeight);
      } else if (matchShortcut(event, bindings, "previewPrevious")) {
        event.preventDefault();
        const target = Math.max(0, lastScrollSyncedIndexRef.current - 1);
        userScrollActiveUntilRef.current = 0;
        onScrubTo(target);
      } else if (matchShortcut(event, bindings, "previewNext")) {
        event.preventDefault();
        const target = Math.min(totalCount - 1, lastScrollSyncedIndexRef.current + 1);
        userScrollActiveUntilRef.current = 0;
        onScrubTo(target);
      }
    },
    [
      applyZoom,
      bindings,
      onClosePreview,
      onScrubTo,
      syncSelectionForVirtualTop,
      totalCount,
      writeScrollPosition
    ]
  );

  const handleMeasurePage = useCallback(
    (mediaId: number, size: { naturalWidth: number; naturalHeight: number }) => {
      if (size.naturalWidth <= 0 || size.naturalHeight <= 0) return;
      onMeasuredMediaDimensions?.(mediaId, {
        width: size.naturalWidth,
        height: size.naturalHeight
      });
      const existing = measuredSizesRef.current.get(mediaId);
      if (
        !existing ||
        existing.naturalWidth !== size.naturalWidth ||
        existing.naturalHeight !== size.naturalHeight
      ) {
        measuredSizesRef.current.set(mediaId, size);
        measuredSizesVersionRef.current += 1;
        setMeasuredSizesVersion(measuredSizesVersionRef.current);
      }
      const pending = pendingDoubleClickZoomRef.current;
      if (pending && pending.mediaId === mediaId && pending.needsNaturalUpgrade && viewModeRef.current === "actual") {
        pendingDoubleClickZoomRef.current = null;
        if (baseColumnWidth > 0) {
          const fitScale = baseColumnWidth / size.naturalWidth;
          const upgraded = resolvePostMeasureDoubleClickUpgrade({
            fitScale,
            naturalWidth: size.naturalWidth,
            naturalHeight: size.naturalHeight
          });
          animateZoomTo(upgraded.scale / fitScale, "actual", {
            clientX: pending.clientX,
            clientY: pending.clientY,
            pageIndex: pending.pageIndex
          });
        }
      }
    },
    [animateZoomTo, baseColumnWidth, onMeasuredMediaDimensions]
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

  const visibleIndices = useMemo(() => {
    const indices: number[] = [];
    for (let i = visibleRange.start; i <= visibleRange.end; i += 1) {
      indices.push(i);
    }
    return indices;
  }, [visibleRange.end, visibleRange.start]);

  return (
    <div
      aria-label={`Manga scroll preview for ${selectedMedia.name}`}
      className="manga-scroll-viewport"
      data-damped-wheel="off"
      data-preview-dragging={dragging ? "true" : undefined}
      data-preview-reading-mode="manga"
      onContextMenu={(event) => handlePageContextMenu(selectedMedia, event)}
      onDoubleClick={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest("video,audio,button,input,select,textarea,[data-skip-preview-pan]")
        ) {
          return;
        }
        event.preventDefault();
        const node = scrollRef.current;
        let clickedIndex: number | undefined;
        if (event.target instanceof Element) {
          const pageEl = event.target.closest<HTMLElement>("[data-manga-page-index]");
          if (pageEl && pageEl.dataset.mangaPageIndex !== undefined) {
            const parsed = Number(pageEl.dataset.mangaPageIndex);
            if (Number.isInteger(parsed) && parsed >= 0) {
              clickedIndex = parsed;
            }
          }
        }
        if (clickedIndex === undefined && node) {
          const rect = node.getBoundingClientRect();
          const offsetY = virtualScrollTopRef.current + (event.clientY - rect.top);
          const resolved = findMangaIndexAtOffset(stripLayoutRef.current, offsetY);
          if (resolved >= 0) {
            clickedIndex = resolved;
          }
        }
        if (
          clickedIndex !== undefined &&
          clickedIndex !== lastScrollSyncedIndexRef.current &&
          mediaSlotsRef.current.has(clickedIndex)
        ) {
          emitSelectionIndex(clickedIndex);
        }
        toggleActualSizeAt({
          clientX: event.clientX,
          clientY: event.clientY,
          pageIndex: clickedIndex
        });
      }}
      onKeyDown={handleKeyDown}
      onLostPointerCapture={endDrag}
      onPointerCancel={endDrag}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onScroll={handleScroll}
      ref={scrollRef}
      tabIndex={0}
    >
      <div
        className="manga-scroll-canvas"
        style={{
          height: `${scrollMetrics.domHeight}px`,
          minWidth: `${columnWidth + 24}px`
        }}
      >
        {visibleIndices.map((index) => {
          const media = scrubberSource.mediaSlots.get(index);
          const virtualOffset = stripLayout.offsets[index] ?? 0;
          const top = mangaPageDomTop({
            virtualOffset,
            virtualScrollTop: renderVirtualTop,
            domScrollTop: renderDomTop,
            compressed: scrollMetrics.compressed
          });
          const height = stripLayout.heights[index] ?? 600;
          const targetInitialIndex = initialSelectedIndexRef.current;
          const trackFirstPaint =
            targetInitialIndex >= 0 && targetInitialIndex < totalCount
              ? index === targetInitialIndex
              : true;
          return (
            <MangaScrollPageItem
              audioFocused={index === selectedIndex}
              columnWidth={columnWidth}
              fullscreen={videoFullscreen}
              height={height}
              index={index}
              key={media ? media.id : `slot-${index}`}
              media={media}
              measuredSize={media ? measuredSizesRef.current.get(media.id) : undefined}
              onContextMenu={handlePageContextMenu}
              onFirstPaint={trackFirstPaint ? notifyFirstFrameReady : undefined}
              onMeasure={handleMeasurePage}
              onToggleVideoFullscreen={onToggleVideoFullscreen}
              renderFilter={renderFilter}
              renderPageOverlay={renderPageOverlay}
              thumbnail={media ? scrubberSource.thumbnailStatesByMediaId[media.id] : undefined}
              top={top}
              viewportRef={scrollRef}
              zoomedBeyondFit={effectiveScale > 1.05}
            />
          );
        })}
      </div>
    </div>
  );
}

const MangaScrollPageItem = memo(function MangaScrollPageItem({
  index,
  audioFocused,
  fullscreen,
  media,
  top,
  columnWidth,
  height,
  measuredSize,
  renderFilter,
  thumbnail,
  viewportRef,
  zoomedBeyondFit,
  onFirstPaint,
  onMeasure,
  onToggleVideoFullscreen,
  onContextMenu,
  renderPageOverlay
}: {
  index: number;
  audioFocused: boolean;
  fullscreen: boolean;
  media: MediaRecord | undefined;
  top: number;
  columnWidth: number;
  height: number;
  measuredSize: { naturalWidth: number; naturalHeight: number } | undefined;
  renderFilter: PreviewRenderFilter;
  thumbnail: ScrubberSource["thumbnailStatesByMediaId"][number] | undefined;
  viewportRef: RefObject<HTMLDivElement | null>;
  zoomedBeyondFit: boolean;
  onFirstPaint?: () => void;
  onMeasure: (mediaId: number, size: { naturalWidth: number; naturalHeight: number }) => void;
  onToggleVideoFullscreen?: (targetMedia?: MediaRecord | null) => void;
  onContextMenu: (media: MediaRecord, event: MouseEvent<HTMLElement>) => void;
  renderPageOverlay?: (media: MediaRecord) => ReactNode;
}) {
  const [mediaReady, setMediaReady] = useState(false);
  const mediaId = media?.id;
  const isNonMediaCard = Boolean(media && media.kind !== "image" && media.kind !== "video");
  const thumbnailSignature = media ? mediaThumbnailContentSignature(media) : "";
  const underlayUrl = useMemo(() => {
    if (!media || media.kind !== "image") return null;
    return (
      readCachedThumbnailObjectUrl(thumbnailObjectUrlCacheKey(media.id, thumbnailSignature, null)) ??
      previewPlaceholderDataUrl(media) ??
      null
    );
  }, [media, thumbnailSignature]);

  useLayoutEffect(() => {
    setMediaReady(false);
  }, [mediaId]);

  useEffect(() => {
    if (isNonMediaCard) {
      onFirstPaint?.();
    }
  }, [isNonMediaCard, onFirstPaint]);

  const naturalWidth = measuredSize?.naturalWidth ?? media?.width ?? columnWidth;
  const naturalHeight = measuredSize?.naturalHeight ?? media?.height ?? height;
  const displayScale = naturalWidth > 0 ? columnWidth / naturalWidth : 1;

  const handleNaturalSize = useCallback(
    (size: { naturalWidth: number; naturalHeight: number }) => {
      if (media) {
        onMeasure(media.id, size);
      }
    },
    [media, onMeasure]
  );

  const handleMediaReady = useCallback(() => {
    setMediaReady(true);
    onFirstPaint?.();
  }, [onFirstPaint]);

  return (
    <div
      className="manga-scroll-page"
      data-manga-page-index={index}
      data-preview-media-id={media?.id}
      onContextMenu={media ? (event) => onContextMenu(media, event) : undefined}
      style={{
        height: `${height}px`,
        top: `${Math.round(top)}px`,
        width: `${columnWidth}px`
      }}
    >
      {media ? (
        media.kind === "image" ? (
          <div className="manga-scroll-page-media" data-media-ready={mediaReady ? "true" : "false"}>
            {underlayUrl && !mediaReady ? (
              <img
                alt=""
                aria-hidden="true"
                className="manga-scroll-page-underlay"
                draggable={false}
                src={underlayUrl}
              />
            ) : null}
            <div
              className="manga-scroll-scale-layer"
              data-media-ready={mediaReady ? "true" : "false"}
              style={{
                height: `${naturalHeight}px`,
                transform: `scale(${displayScale})`,
                width: `${naturalWidth}px`
              }}
            >
              <MediaPreview
                displayScale={displayScale}
                media={media}
                onMediaReady={handleMediaReady}
                onNaturalSize={handleNaturalSize}
                preserveNaturalFrame
                renderFilter={renderFilter}
                source="original"
                stableFrame={false}
                thumbnail={thumbnail}
                zoomedBeyondFit={zoomedBeyondFit}
              />
            </div>
            {renderPageOverlay ? (
              <div className="preview-page-overlay-layer">{renderPageOverlay(media)}</div>
            ) : null}
          </div>
        ) : media.kind === "video" ? (
          <StageVideoSurface
            active
            audioFocused={audioFocused}
            classPrefix="manga-scroll"
            fullscreen={fullscreen}
            media={media}
            onFailed={onFirstPaint}
            onFirstPaint={onFirstPaint}
            onMeasure={handleNaturalSize}
            onToggleFullscreen={onToggleVideoFullscreen}
            playbackActive
            showControls
            viewportRef={viewportRef}
          />
        ) : (
          <div className="manga-scroll-nonimage-card">
            <FileFormatArtwork file={media} />
            <span className="manga-scroll-nonimage-label">{media.name}</span>
            <span className="manga-scroll-nonimage-meta">
              {fileTypeLabel(media)} · {formatByteSize(media.size)}
            </span>
          </div>
        )
      ) : (
        <div className="manga-scroll-page-skeleton" aria-hidden="true">
          <MediaLoadingRing size={24} />
          <span className="manga-scroll-page-skeleton-index">#{index + 1}</span>
        </div>
      )}
    </div>
  );
});
