import { useVirtualizer } from "@tanstack/react-virtual";
import type { KeyboardEvent, ReactNode } from "react";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { MediaDrag } from "./mediaDrag";
import type { CSSProperties } from "react";
import type { MediaRecord, ThumbnailResponse } from "@mangoo/core-client";
import { FileFormatArtwork, FileFormatBadge } from "./FileFormatArtwork";
import { VideoThumbnailHover } from "./VideoThumbnailHover";
import { stopVideoHover } from "./videoHoverModel";
import { FolderLocationIcon } from "../library/FolderLocationIcon";
import { MediaLoadingIndicator, MediaLoadingRing } from "../loading/MediaLoadingRing";
import {
  adoptThumbnailObjectUrl,
  captureOriginalFallbackObjectUrlToken,
  createOriginalFallbackObjectUrl,
  discardOriginalFallbackObjectUrl,
  gridOriginalLoad,
  mediaContentSignature,
  mediaPreviewKind,
  isThumbnailUnavailable,
  isThumbnailBlobMissing,
  mediaThumbnailContentSignature,
  preloadImageObjectUrl,
  previewPlaceholderDataUrl,
  prefetchOriginalPreview,
  prefetchThumbnailBlob,
  readCachedOriginalFallbackObjectUrl,
  readCachedThumbnailObjectUrl,
  requestOriginalPreviewBlob,
  requestThumbnailBlob,
  thumbnailObjectUrlCacheKey,
  type ThumbnailRequestPriority
} from "../../core/mediaResources";
import { folderCoverWindow } from "../../core/mediaWindow";
import { workbenchLayout } from "../../design/tokens";
import { normalizeWheelDelta } from "../../core/dampedMotion";
import { readThumbnailWidth, stepThumbnailWidth, storeThumbnailWidth } from "./gridZoom";
import type { LibraryGridPreferences } from "./gridPreferences";
import type { LibraryLayoutMode } from "./layoutMode";
import {
  resolveMediaLocateVirtualIndex,
  resolveJustifiedMediaLocateTarget,
  type MediaGridLocateRequest
} from "../../app/mediaFocusWorkflow";
import {
  buildLayoutGeometry,
  collectPlacementIndexesFromSegmentRange,
  collectScopedMediaInViewport,
  findDirectionalNeighborIndex,
  resolveScrollTopForPlacement,
  type FolderCoverLayoutPlacement,
  type LayoutPlacement
} from "./layoutGeometry";
import {
  buildWindowedMediaGeometry,
  buildWindowedMediaVirtualizationPlan,
  resolveMediaGeometryStrategy,
  resolveWindowedMediaScrollCoordinates,
  stableWindowedAspectRatio,
  windowedPhysicalScrollTopForLogicalMediaScroll,
  type WindowedMediaPlacement
} from "./windowedMediaGeometry.ts";

const AHEAD_THUMBNAIL_ROW_COUNT = 4;
const VISIBLE_THUMBNAIL_REPOLL_MS = 150;
const AHEAD_THUMBNAIL_REPOLL_MS = 1000;
const VISIBLE_ORIGINAL_FALLBACK_DELAY_MS = 3 * VISIBLE_THUMBNAIL_REPOLL_MS;
// Share a bounded prefetch budget between the nearest rows above and below.
const AHEAD_PRIORITY_ITEM_LIMIT = 20;
const FAST_SCROLL_SETTLE_MS = 100;
const FAST_SCROLL_WINDOW_INTERVAL_MS = 200;
type TileThumbnailPriority = "selected" | "visible" | "ahead" | "deferred";
const SECTION_HEADER_HEIGHT = 32;
const CONTENT_HEADER_TOP_GAP = 24;
const CONTENT_SECTION_HEADER_HEIGHT = SECTION_HEADER_HEIGHT + CONTENT_HEADER_TOP_GAP;
const EMPTY_ROW_HEIGHT = 132;
const PROGRESSIVE_EXACT_LAYOUT_PAGE_SIZE = 96;
const scrollPositionByKey = new Map<string, number>();
const EMPTY_MEDIA_ITEMS: MediaRecord[] = [];
type MediaGridCssVariables = CSSProperties & {
  "--library-tile-label-gap": string;
  "--library-tile-label-line-height": string;
  "--subfolder-edge-shadow-alpha": string;
  "--subfolder-label-gap": string;
  "--subfolder-label-height": string;
  "--subfolder-label-line-height": string;
  "--subfolder-cover-height": string;
  "--subfolder-row-gap": string;
  "--subfolder-tile-gap": string;
};

function measureVirtualGridViewport(element: HTMLElement) {
  const style = window.getComputedStyle(element);
  const horizontalPadding =
    Number.parseFloat(style.paddingLeft || "0") + Number.parseFloat(style.paddingRight || "0");
  const verticalPadding =
    Number.parseFloat(style.paddingTop || "0") + Number.parseFloat(style.paddingBottom || "0");

  return {
    height: Math.max(0, element.clientHeight - verticalPadding),
    width: Math.max(0, element.clientWidth - horizontalPadding)
  };
}

type VirtualSegment =
  | { type: "folder-header"; size: number }
  | { type: "folder-row"; folderSegmentIndex: number; size: number }
  | { type: "content-header"; size: number }
  | { type: "empty"; size: number }
  | { type: "media-row"; mediaSegmentIndex: number; size: number };

interface VirtualSectionLayout {
  contentHeaderIndex: number;
  emptyIndex: number;
  folderHeaderIndex: number;
  folderRowCount: number;
  folderRowStartIndex: number;
  mediaRowCount: number;
  mediaRowStartIndex: number;
  totalCount: number;
}

interface FolderWindowGeometry {
  columnCount: number;
  coverHeight: number;
  frameHeight: number;
  rowCount: number;
  rowGap: number;
  rowHeight: number;
  tileWidth: number;
  totalSize: number;
}

interface MediaGridFolderSection {
  collapsed: boolean;
  itemCount: number;
  loading: boolean;
  header: ReactNode;
  onVisibleFolderIndexesChange?: (indexes: number[]) => void;
  renderFolder: (index: number, placement: FolderCoverLayoutPlacement) => ReactNode;
}

interface MediaGridProps {
  hoverPlaybackEnabled?: boolean;
  aheadRowCount?: number;
  contentHeader?: ReactNode;
  emptyContent?: ReactNode;
  folderSection?: MediaGridFolderSection;
  gridPreferences: LibraryGridPreferences;
  items: MediaRecord[];
  layoutMode: LibraryLayoutMode;
  mediaSlots?: Map<number, MediaRecord>;
  totalCount?: number;
  selectedMediaId: number | null;
  locateRequest?: MediaGridLocateRequest | null;
  sidebarLayoutTransitionKey?: string;
  loading: boolean;
  loadingMore: boolean;
  onSelect: (mediaId: number) => void;
  onOpenPreview: (mediaId: number) => void;
  onLocateFolder: (folderId: number) => void;
  onLocateRequestSettled?: (requestId: string, ok: boolean) => void;
  onRequestMediaWindow?: (startIndex: number, endIndex: number) => void;
  onRequestThumbnailStates: (mediaIds: number[], priority: ThumbnailRequestPriority) => void;
  scrollPositionKey?: string;
  thumbnailStatesByMediaId: Record<number, ThumbnailResponse>;
  onContextMenu?: (event: { item: MediaRecord; x: number; y: number; shiftKey: boolean }) => void;
}

function buildFolderWindowGeometry({
  count,
  gap,
  labelHeight,
  tileMinWidth,
  viewportWidth
}: {
  count: number;
  gap: number;
  labelHeight: number;
  tileMinWidth: number;
  viewportWidth: number;
}): FolderWindowGeometry {
  const contentWidth = Math.max(tileMinWidth, Math.floor(viewportWidth || tileMinWidth));
  const columnCount = Math.max(1, Math.floor((contentWidth + gap) / (tileMinWidth + gap)));
  const tileWidth = Math.max(1, Math.floor((contentWidth - gap * (columnCount - 1)) / columnCount));
  const coverHeight = Math.round(tileWidth * 4 / 3);
  const contentInsetY = Math.max(24, Math.round(gap * 3));
  const frameHeight = coverHeight + labelHeight + contentInsetY;
  const rowGap = Math.max(3, Math.round(gap * 0.35));
  const rowHeight = frameHeight + rowGap;
  const rowCount = Math.ceil(Math.max(0, count) / columnCount);
  return {
    columnCount,
    coverHeight,
    frameHeight,
    rowCount,
    rowGap,
    rowHeight,
    tileWidth,
    totalSize: rowCount * rowHeight
  };
}

// Keep the throttled callback independent of the grid's layout and media snapshots.
function useViewportWindowRequest(
  fastScrolling: boolean,
  onRequestMediaWindow: MediaGridProps["onRequestMediaWindow"]
) {
  const lastWindowRequestAt = useRef(-Infinity);
  return useCallback((start: number, end: number) => {
    const now = performance.now();
    if (fastScrolling && now - lastWindowRequestAt.current < FAST_SCROLL_WINDOW_INTERVAL_MS) return;
    lastWindowRequestAt.current = now;
    onRequestMediaWindow?.(start, end);
  }, [fastScrolling, onRequestMediaWindow]);
}

export function MediaGrid({
  hoverPlaybackEnabled = true,
  aheadRowCount = AHEAD_THUMBNAIL_ROW_COUNT,
  contentHeader,
  emptyContent,
  folderSection,
  gridPreferences,
  items,
  layoutMode,
  mediaSlots,
  totalCount,
  selectedMediaId,
  locateRequest,
  sidebarLayoutTransitionKey,
  loading,
  loadingMore,
  onRequestMediaWindow,
  onRequestThumbnailStates,
  onOpenPreview,
  onLocateFolder,
  onLocateRequestSettled,
  onSelect,
  scrollPositionKey,
  thumbnailStatesByMediaId,
  onContextMenu
}: MediaGridProps) {
  const savedScrollTop = useMemo(
    () => scrollPositionKey ? (scrollPositionByKey.get(scrollPositionKey) ?? 0) : 0,
    [scrollPositionKey]
  );
  const parentRef = useRef<HTMLDivElement | null>(null);
  const previousMediaOffsetRef = useRef(0);
  const scrollPersistenceUnlockedRef = useRef(false);
  const restoringScrollRef = useRef(false);
  const lastRestoredScrollKeyRef = useRef<string | undefined>(undefined);
  const lastCenteredLayoutTransitionKeyRef = useRef(sidebarLayoutTransitionKey);
  const lastSettledLocateRequestRef = useRef<string | null>(null);
  const [viewportSize, setViewportSize] = useState({ height: 0, width: 0 });
  const [scrollTop, setScrollTop] = useState(savedScrollTop);
  const [fastScrolling, setFastScrolling] = useState(false);
  const [thumbnailWidth, setThumbnailWidth] = useState(readThumbnailWidth);
  const tileMinWidth = Math.min(thumbnailWidth, viewportSize.width || thumbnailWidth);
  const listScale = Math.min(thumbnailWidth / workbenchLayout.tileMinWidth, Math.max(0.55, (viewportSize.width - 120) / 108));
  const zoomAnchor = useRef<{ folder: boolean; index: number; ratio: number; y: number } | null>(null);

  useEffect(() => {
    const element = parentRef.current;
    if (!element) return;
    let distance = 0;
    let last = -Infinity;
    let frame = 0;
    const onWheel = (event: WheelEvent) => {
      if (event.defaultPrevented || !event.ctrlKey || !event.deltaY) return;
      event.preventDefault();
      const delta = normalizeWheelDelta(event.deltaY, event.deltaMode);
      if (event.timeStamp - last > 180 || Math.sign(delta) !== Math.sign(distance)) distance = 0;
      last = event.timeStamp;
      distance += delta;
      if (Math.abs(distance) < 32 || frame) return;
      const cell = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-zoom-index]") : null;
      const bounds = cell?.getBoundingClientRect();
      const anchor = cell && bounds?.height ? {
        folder: cell.classList.contains("folder-gridcell"),
        index: Number(cell.dataset.zoomIndex),
        ratio: Math.min(1, Math.max(0, (event.clientY - bounds.top) / bounds.height)),
        y: event.clientY - element.getBoundingClientRect().top
      } : null;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        const direction = distance < 0 ? 1 : -1;
        distance = 0;
        zoomAnchor.current = anchor;
        setThumbnailWidth(width => stepThumbnailWidth(width, direction, layoutMode, viewportSize.width, gridPreferences.tileGap));
      });
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      element.removeEventListener("wheel", onWheel);
      window.cancelAnimationFrame(frame);
    };
  }, [gridPreferences.tileGap, layoutMode, viewportSize.width]);

  useEffect(() => {
    const element = parentRef.current;
    if (!element) return;

    scrollPersistenceUnlockedRef.current = false;
    const updateViewportSize = () => {
      setViewportSize(measureVirtualGridViewport(element));
    };
    const observer = new ResizeObserver(updateViewportSize);
    observer.observe(element);

    const unlockScrollPersistence = () => {
      scrollPersistenceUnlockedRef.current = true;
    };
    let previousTop = element.scrollTop;
    let previousTime = -Infinity;
    let settleTimer: number | undefined;
    setFastScrolling(false);
    const updateScrollTop = () => {
      const nextScrollTop = element.scrollTop;
      const now = performance.now();
      const elapsed = now - previousTime;
      const distance = Math.abs(nextScrollTop - previousTop);
      previousTime = now;
      previousTop = nextScrollTop;
      if (
        !restoringScrollRef.current &&
        elapsed < FAST_SCROLL_SETTLE_MS &&
        distance > Math.max(16, element.clientHeight * elapsed / 400)
      ) {
        setFastScrolling(true);
        window.clearTimeout(settleTimer);
        settleTimer = window.setTimeout(() => setFastScrolling(false), FAST_SCROLL_SETTLE_MS);
      }
      setScrollTop(nextScrollTop);
      if (!restoringScrollRef.current) {
        scrollPersistenceUnlockedRef.current = true;
      }
      if (scrollPositionKey && !restoringScrollRef.current) {
        scrollPositionByKey.set(scrollPositionKey, nextScrollTop);
      }
    };

    element.addEventListener("scroll", updateScrollTop, { passive: true });
    element.addEventListener("wheel", unlockScrollPersistence, { passive: true });
    element.addEventListener("pointerdown", unlockScrollPersistence, { passive: true });
    element.addEventListener("keydown", unlockScrollPersistence);
    updateViewportSize();
    setScrollTop(savedScrollTop);
    if (scrollPositionKey) {
      scrollPositionByKey.set(scrollPositionKey, savedScrollTop);
    }

    return () => {
      window.clearTimeout(settleTimer);
      element.removeEventListener("scroll", updateScrollTop);
      element.removeEventListener("wheel", unlockScrollPersistence);
      element.removeEventListener("pointerdown", unlockScrollPersistence);
      element.removeEventListener("keydown", unlockScrollPersistence);
      observer.disconnect();
    };
  }, [savedScrollTop, scrollPositionKey]);

  const mediaItemCount = Math.max(items.length, totalCount ?? items.length);
  // grid/list use the uniform absolute-index window (buildMediaWindowGeometry).
  // adaptive/waterfall are justified/masonry: they now also lay out over the
  // FULL folder total using real ratios for loaded slots and a stable estimate
  // for unloaded ones, so the scroll height is correct immediately, unloaded
  // positions hold a placeholder, and real thumbnails fade in without repacking.
  const { justifiedFullTotal, windowedMedia } = resolveMediaGeometryStrategy({
    hasMediaSlots: mediaSlots !== undefined,
    itemCount: mediaItemCount,
    layoutMode,
    loadedItemCount: items.length
  });
  // The uniform-window (grid/list) and justified-full-total paths both drive the
  // layout without `layoutItems` (window rows / slot accessor respectively). Only
  // the small-folder fallback (no windowing) uses the ordered loaded list.
  const orderedLoadedMedia = useMemo(
    () =>
      mediaSlots !== undefined && !windowedMedia && !justifiedFullTotal
        ? compactMediaSlots(mediaSlots)
        : items,
    [items, mediaSlots, windowedMedia, justifiedFullTotal]
  );
  const layoutItems =
    windowedMedia || justifiedFullTotal ? EMPTY_MEDIA_ITEMS : orderedLoadedMedia;
  // The name occupies a fixed two-line block: the thumbnail→name gap plus two
  // lines at the configured line-height. One shared value drives both the media
  // tile grid and the folder cover grid. Reserving exactly this keeps the
  // virtualizer row height stable while letting descenders render (names use a
  // real line-height + 2-line clamp instead of a clipped single-line box).
  const labelBlockHeight =
    gridPreferences.labelGap + gridPreferences.labelLineHeight * 2;
  const layout = useMemo(
    () =>
      buildLayoutGeometry({
        gap: gridPreferences.tileGap,
        items: layoutItems,
        labelHeight: labelBlockHeight,
        layoutMode,
        viewportWidth: viewportSize.width,
        tileMinWidth,
        listScale,
        ...(justifiedFullTotal
          ? {
              totalCount: mediaItemCount,
              getItemAt: (index: number) => mediaSlots?.get(index),
              getItemAspectRatio: (index: number) => stableWindowedAspectRatio(index)
            }
          : {})
      }),
    [
      gridPreferences.tileGap,
      labelBlockHeight,
      tileMinWidth,
      listScale,
      layoutItems,
      layoutMode,
      viewportSize.width,
      justifiedFullTotal,
      mediaItemCount,
      mediaSlots
    ]
  );
  const mediaWindow = useMemo(
    () =>
      buildWindowedMediaGeometry({
        count: mediaItemCount,
        gap: gridPreferences.tileGap,
        labelHeight: labelBlockHeight,
        layoutMode,
        tileMinWidth,
        listScale,
        viewportWidth: viewportSize.width
      }),
    [
      gridPreferences.tileGap,
      labelBlockHeight,
      tileMinWidth,
      listScale,
      layoutMode,
      mediaItemCount,
      viewportSize.width
    ]
  );
  const activeMediaEstimatedSegmentSize = windowedMedia
    ? mediaWindow.estimatedSegmentSize
    : layout.estimatedSegmentSize;
  const folderWindow = useMemo(
    () =>
      buildFolderWindowGeometry({
        count: folderSection && !folderSection.collapsed ? folderSection.itemCount : 0,
        gap: gridPreferences.tileGap,
        labelHeight: labelBlockHeight,
        tileMinWidth,
        viewportWidth: viewportSize.width
      }),
    [
      folderSection?.collapsed,
      folderSection?.itemCount,
      tileMinWidth,
      gridPreferences.tileGap,
      labelBlockHeight,
      viewportSize.width
    ]
  );
  const folderSectionVisible = Boolean(folderSection);
  const folderHeaderHeight = folderSectionVisible ? SECTION_HEADER_HEIGHT : 0;
  const folderGridOffset = folderHeaderHeight;
  const contentHeaderOffset = folderGridOffset + folderWindow.totalSize;
  const contentHeaderHeight = contentHeader
    ? folderSectionVisible
      ? CONTENT_SECTION_HEADER_HEIGHT
      : SECTION_HEADER_HEIGHT
    : 0;
  const mediaOffset = contentHeaderOffset + contentHeaderHeight;
  const loadedMediaById = useMemo(() => {
    const map = new Map<number, MediaRecord>();
    for (const item of items) {
      map.set(item.id, item);
    }
    // Read slot records directly (order-independent) so windowed mode, which
    // skips the sorted `orderedLoadedMedia`, still resolves loaded media by id.
    if (mediaSlots !== undefined) {
      for (const item of mediaSlots.values()) {
        if (item) {
          map.set(item.id, item);
        }
      }
    } else {
      for (const item of orderedLoadedMedia) {
        map.set(item.id, item);
      }
    }
    return map;
  }, [items, mediaSlots, orderedLoadedMedia]);
  const layoutItemIndexById = useMemo(() => {
    const map = new Map<number, number>();
    layoutItems.forEach((item, index) => {
      map.set(item.id, index);
    });
    return map;
  }, [layoutItems]);
  const slotIndexById = useMemo(() => {
    const map = new Map<number, number>();
    mediaSlots?.forEach((item, index) => {
      if (item) {
        map.set(item.id, index);
      }
    });
    return map;
  }, [mediaSlots]);
  const placementSegmentIndexByPlacementIndex = useMemo(() => {
    const map = new Map<number, number>();
    layout.segments.forEach((segment, segmentIndex) => {
      segment.itemIndexes.forEach((placementIndex) => {
        if (!map.has(placementIndex)) {
          map.set(placementIndex, segmentIndex);
        }
      });
    });
    return map;
  }, [layout.segments]);

  const virtualSectionLayout = useMemo<VirtualSectionLayout>(() => {
    let nextIndex = 0;
    const folderHeaderIndex = folderSectionVisible ? nextIndex++ : -1;
    const folderRowCount =
      folderSectionVisible && !folderSection?.collapsed ? folderWindow.rowCount : 0;
    const folderRowStartIndex = folderRowCount > 0 ? nextIndex : -1;
    nextIndex += folderRowCount;
    const contentHeaderIndex = contentHeader ? nextIndex++ : -1;
    const emptyIndex = mediaItemCount === 0 && emptyContent !== undefined ? nextIndex++ : -1;
    const mediaRowCount = windowedMedia ? mediaWindow.segmentCount : layout.segments.length;
    const mediaRowStartIndex = mediaRowCount > 0 ? nextIndex : -1;
    nextIndex += mediaRowCount;
    return {
      contentHeaderIndex,
      emptyIndex,
      folderHeaderIndex,
      folderRowCount,
      folderRowStartIndex,
      mediaRowCount,
      mediaRowStartIndex,
      totalCount: nextIndex
    };
  }, [
    contentHeader,
    emptyContent,
    folderSection?.collapsed,
    folderSectionVisible,
    folderWindow.rowCount,
    layout.segments.length,
    mediaItemCount,
    mediaWindow.segmentCount,
    windowedMedia
  ]);
  const resolveVirtualSegment = useCallback(
    (index: number): VirtualSegment | null => {
      if (index === virtualSectionLayout.folderHeaderIndex) {
        return { type: "folder-header", size: SECTION_HEADER_HEIGHT };
      }
      if (
        virtualSectionLayout.folderRowStartIndex >= 0 &&
        index >= virtualSectionLayout.folderRowStartIndex &&
        index < virtualSectionLayout.folderRowStartIndex + virtualSectionLayout.folderRowCount
      ) {
        return {
          type: "folder-row",
          folderSegmentIndex: index - virtualSectionLayout.folderRowStartIndex,
          size: folderWindow.rowHeight
        };
      }
      if (index === virtualSectionLayout.contentHeaderIndex) {
        return {
          type: "content-header",
          size: folderSectionVisible ? CONTENT_SECTION_HEADER_HEIGHT : SECTION_HEADER_HEIGHT
        };
      }
      if (index === virtualSectionLayout.emptyIndex) {
        return { type: "empty", size: EMPTY_ROW_HEIGHT };
      }
      if (
        virtualSectionLayout.mediaRowStartIndex >= 0 &&
        index >= virtualSectionLayout.mediaRowStartIndex &&
        index < virtualSectionLayout.mediaRowStartIndex + virtualSectionLayout.mediaRowCount
      ) {
        const mediaSegmentIndex = index - virtualSectionLayout.mediaRowStartIndex;
        return {
          type: "media-row",
          mediaSegmentIndex,
          size: windowedMedia
            ? mediaWindow.resolveSegment(mediaSegmentIndex)?.size ??
              mediaWindow.estimatedSegmentSize
            : layout.segments[mediaSegmentIndex]?.size ?? activeMediaEstimatedSegmentSize
        };
      }
      return null;
    },
    [
      activeMediaEstimatedSegmentSize,
      folderSectionVisible,
      folderWindow.rowHeight,
      layout.segments,
      mediaWindow,
      virtualSectionLayout,
      windowedMedia
    ]
  );
  const resolveMediaVirtualSegmentIndex = useCallback(
    (mediaSegmentIndex: number) => {
      if (
        mediaSegmentIndex < 0 ||
        mediaSegmentIndex >= virtualSectionLayout.mediaRowCount ||
        virtualSectionLayout.mediaRowStartIndex < 0
      ) {
        return undefined;
      }
      return virtualSectionLayout.mediaRowStartIndex + mediaSegmentIndex;
    },
    [virtualSectionLayout]
  );
  const mediaOverscanSegments = layoutMode === "waterfall" ? 10 : 8;
  const windowedVirtualization = useMemo(
    () => buildWindowedMediaVirtualizationPlan({
      geometry: mediaWindow,
      mediaOffset,
      overscanSegments: mediaOverscanSegments,
      prefixVirtualRowCount: virtualSectionLayout.mediaRowStartIndex,
      scrollTop,
      viewportHeight: Math.max(viewportSize.height, activeMediaEstimatedSegmentSize)
    }),
    [
      activeMediaEstimatedSegmentSize,
      mediaOffset,
      mediaOverscanSegments,
      mediaWindow,
      scrollTop,
      viewportSize.height,
      virtualSectionLayout.mediaRowStartIndex
    ]
  );
  const virtualRows = useVirtualizer({
    count: windowedMedia
      ? windowedVirtualization.virtualizerCount
      : virtualSectionLayout.totalCount,
    getScrollElement: () => parentRef.current,
    estimateSize: (index) => resolveVirtualSegment(index)?.size ?? activeMediaEstimatedSegmentSize,
    initialOffset: savedScrollTop,
    // Keep more rows mounted beyond the viewport so a small scroll-up/-down does
    // not unmount+remount tiles. A remounted <img> — even with a cached blob src
    // — must RE-DECODE before it paints, which is the brief blank "reload" flash.
    // Larger overscan means the working set stays mounted (already decoded), so
    // back-and-forth scrolling never re-decodes. Bounded (the virtualizer only
    // ever mounts viewport+overscan), so memory stays capped — not permanent.
    overscan: mediaOverscanSegments,
  });
  const virtualItems = virtualRows.getVirtualItems();

  useLayoutEffect(() => {
    if (
      sidebarLayoutTransitionKey === undefined ||
      lastCenteredLayoutTransitionKeyRef.current === sidebarLayoutTransitionKey
    ) {
      return;
    }
    const element = parentRef.current;
    if (!element || element.clientHeight <= 0 || selectedMediaId === null) {
      return;
    }
    const measuredViewport = measureVirtualGridViewport(element);
    if (
      measuredViewport.width !== viewportSize.width ||
      measuredViewport.height !== viewportSize.height
    ) {
      return;
    }

    let mediaSegmentIndex: number | undefined;
    let windowedPlacement: WindowedMediaPlacement | undefined;
    if (windowedMedia) {
      const slotIndex = slotIndexById.get(selectedMediaId);
      if (slotIndex === undefined) return;
      mediaSegmentIndex = mediaWindow.segmentIndexForItem(slotIndex);
      windowedPlacement = mediaWindow.resolvePlacement(slotIndex);
    } else {
      let placementIndex = layoutItemIndexById.get(selectedMediaId);
      if (placementIndex === undefined) {
        placementIndex = layout.placements.findIndex(
          (placement) => placement.item?.id === selectedMediaId
        );
        if (placementIndex < 0) return;
      }
      mediaSegmentIndex = placementSegmentIndexByPlacementIndex.get(placementIndex);
    }

    if (mediaSegmentIndex === undefined) return;
    const virtualSegmentIndex = resolveMediaVirtualSegmentIndex(mediaSegmentIndex);
    if (virtualSegmentIndex === undefined) return;

    const frame = window.requestAnimationFrame(() => {
      if (windowedMedia && windowedPlacement) {
        const centeredMediaScrollTop = Math.max(
          0,
          Math.min(
            Math.max(0, mediaWindow.totalSize - element.clientHeight),
            windowedPlacement.top + windowedPlacement.frameHeight / 2 - element.clientHeight / 2
          )
        );
        scrollPersistenceUnlockedRef.current = true;
        element.scrollTop = windowedPhysicalScrollTopForLogicalMediaScroll({
          geometry: mediaWindow,
          logicalMediaScrollTop: centeredMediaScrollTop,
          mediaOffset,
          viewportHeight: element.clientHeight
        });
      } else {
        virtualRows.scrollToIndex(virtualSegmentIndex, { align: "center" });
      }
      lastCenteredLayoutTransitionKeyRef.current = sidebarLayoutTransitionKey;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [
    layout,
    layoutItemIndexById,
    placementSegmentIndexByPlacementIndex,
    mediaWindow,
    mediaOffset,
    resolveMediaVirtualSegmentIndex,
    selectedMediaId,
    sidebarLayoutTransitionKey,
    slotIndexById,
    viewportSize.height,
    viewportSize.width,
    virtualRows,
    windowedMedia
  ]);

  useLayoutEffect(() => {
    if (
      !locateRequest ||
      loading ||
      lastSettledLocateRequestRef.current === locateRequest.requestId
    ) {
      return;
    }
    const element = parentRef.current;
    if (!element || element.clientHeight <= 0 || selectedMediaId !== locateRequest.mediaId) {
      return;
    }

    let virtualSegmentIndex: number | undefined;
    let exactPlacement: LayoutPlacement | WindowedMediaPlacement | undefined;
    if (windowedMedia) {
      const slotIndex = slotIndexById.get(locateRequest.mediaId);
      if (slotIndex !== undefined) {
        const mediaSegmentIndex = mediaWindow.segmentIndexForItem(slotIndex);
        if (mediaSegmentIndex !== undefined) {
          virtualSegmentIndex = resolveMediaLocateVirtualIndex({
            mediaIndex: mediaSegmentIndex,
            columnCount: 1,
            mediaRowStartIndex: virtualSectionLayout.mediaRowStartIndex,
            mediaRowCount: virtualSectionLayout.mediaRowCount
          });
          exactPlacement = mediaWindow.resolvePlacement(slotIndex);
        }
      }
    } else if (justifiedFullTotal && mediaSlots) {
      const target = resolveJustifiedMediaLocateTarget(
        layout,
        mediaSlots,
        locateRequest.mediaId
      );
      if (target && virtualSectionLayout.mediaRowStartIndex >= 0) {
        exactPlacement = target.placement;
        virtualSegmentIndex = virtualSectionLayout.mediaRowStartIndex + target.segmentIndex;
      }
    } else {
      const placementIndex = layoutItemIndexById.get(locateRequest.mediaId);
      const mediaSegmentIndex = placementIndex === undefined
        ? undefined
        : placementSegmentIndexByPlacementIndex.get(placementIndex);
      if (mediaSegmentIndex !== undefined) {
        virtualSegmentIndex = resolveMediaVirtualSegmentIndex(mediaSegmentIndex);
      }
    }

    if (virtualSegmentIndex === undefined) {
      lastSettledLocateRequestRef.current = locateRequest.requestId;
      onLocateRequestSettled?.(locateRequest.requestId, false);
      return;
    }

    let cancelled = false;
    let frame = 0;
    const settle = (ok: boolean) => {
      if (cancelled) return;
      lastSettledLocateRequestRef.current = locateRequest.requestId;
      onLocateRequestSettled?.(locateRequest.requestId, ok);
    };
    const verifyVisible = (remainingFrames: number) => {
      if (cancelled) return;
      const tile = element.querySelector<HTMLElement>(
        `[data-media-id="${locateRequest.mediaId}"]`
      );
      if (tile) {
        const viewportRect = element.getBoundingClientRect();
        const tileRect = tile.getBoundingClientRect();
        if (tileRect.bottom > viewportRect.top && tileRect.top < viewportRect.bottom) {
          settle(true);
          return;
        }
      }
      if (remainingFrames <= 0) {
        settle(false);
        return;
      }
      frame = window.requestAnimationFrame(() => verifyVisible(remainingFrames - 1));
    };
    frame = window.requestAnimationFrame(() => {
      if (exactPlacement) {
        const currentMediaScrollTop = windowedMedia
          ? resolveWindowedMediaScrollCoordinates({
              geometry: mediaWindow,
              mediaOffset,
              scrollTop: element.scrollTop,
              viewportHeight: element.clientHeight
            }).logicalMediaScrollTop
          : Math.max(0, element.scrollTop - mediaOffset);
        const targetMediaScrollTop = resolveScrollTopForPlacement(
          exactPlacement,
          element.clientHeight,
          currentMediaScrollTop,
          windowedMedia ? mediaWindow.totalSize : layout.totalSize
        );
        scrollPersistenceUnlockedRef.current = true;
        element.scrollTop = windowedMedia
          ? windowedPhysicalScrollTopForLogicalMediaScroll({
              geometry: mediaWindow,
              logicalMediaScrollTop: targetMediaScrollTop,
              mediaOffset,
              viewportHeight: element.clientHeight
            })
          : mediaOffset + targetMediaScrollTop;
      } else {
        virtualRows.scrollToIndex(virtualSegmentIndex, { align: "center" });
      }
      frame = window.requestAnimationFrame(() => verifyVisible(3));
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frame);
    };
  }, [
    layoutItemIndexById,
    justifiedFullTotal,
    layout,
    loading,
    locateRequest,
    mediaWindow,
    mediaOffset,
    mediaSlots,
    onLocateRequestSettled,
    placementSegmentIndexByPlacementIndex,
    resolveMediaVirtualSegmentIndex,
    selectedMediaId,
    slotIndexById,
    virtualRows,
    virtualSectionLayout.mediaRowCount,
    virtualSectionLayout.mediaRowStartIndex,
    windowedMedia
  ]);

  useLayoutEffect(() => {
    const element = parentRef.current;
    const previousMediaOffset = previousMediaOffsetRef.current;
    previousMediaOffsetRef.current = mediaOffset;
    if (!element || previousMediaOffset === mediaOffset) {
      return;
    }

    const mediaOffsetDelta = mediaOffset - previousMediaOffset;
    if (Math.abs(mediaOffsetDelta) < 1 || element.scrollTop <= previousMediaOffset + 1) {
      return;
    }

    const nextScrollTop = Math.max(0, element.scrollTop + mediaOffsetDelta);
    element.scrollTop = nextScrollTop;
    setScrollTop(nextScrollTop);
    if (scrollPositionKey) {
      scrollPositionByKey.set(scrollPositionKey, nextScrollTop);
    }
  }, [mediaOffset, scrollPositionKey]);

  useLayoutEffect(() => {
    const element = parentRef.current;
    if (!element) return;
    const scrollKeyChanged = lastRestoredScrollKeyRef.current !== scrollPositionKey;
    lastRestoredScrollKeyRef.current = scrollPositionKey;
    if (!scrollKeyChanged && scrollPersistenceUnlockedRef.current) {
      return;
    }
    if (savedScrollTop > 0 && mediaItemCount === 0 && !(folderSection?.itemCount ?? 0)) {
      return;
    }
    if (!scrollKeyChanged && savedScrollTop === 0 && element.scrollTop !== 0) {
      return;
    }
    if (
      !scrollKeyChanged &&
      savedScrollTop > 0 &&
      element.scrollTop > 0 &&
      Math.abs(element.scrollTop - savedScrollTop) > 2
    ) {
      return;
    }

    restoringScrollRef.current = true;
    if (element.scrollTop !== savedScrollTop) {
      element.scrollTop = savedScrollTop;
    }
    setScrollTop(savedScrollTop);
    if (scrollPositionKey) {
      scrollPositionByKey.set(scrollPositionKey, savedScrollTop);
    }

    const restoreFrame = window.requestAnimationFrame(() => {
      restoringScrollRef.current = false;
    });
    return () => {
      window.cancelAnimationFrame(restoreFrame);
      restoringScrollRef.current = false;
    };
  }, [folderSection?.itemCount, mediaItemCount, savedScrollTop, scrollPositionKey]);

  const lastZoom = useRef(thumbnailWidth);
  useLayoutEffect(() => {
    if (lastZoom.current === thumbnailWidth) return;
    lastZoom.current = thumbnailWidth;
    storeThumbnailWidth(thumbnailWidth);
    virtualRows.measure();
    const element = parentRef.current;
    const anchor = zoomAnchor.current;
    zoomAnchor.current = null;
    if (!element || !anchor) return;
    const placement = anchor.folder
      ? resolveFolderWindowPlacement(anchor.index, folderWindow, gridPreferences.tileGap)
      : windowedMedia ? mediaWindow.resolvePlacement(anchor.index) : layout.placements[anchor.index];
    if (!placement) return;
    const top = placement.top + anchor.ratio * placement.height - anchor.y;
    element.scrollTop = !anchor.folder && windowedMedia && top >= 0
      ? windowedPhysicalScrollTopForLogicalMediaScroll({
          geometry: mediaWindow, logicalMediaScrollTop: top, mediaOffset, viewportHeight: element.clientHeight
        })
      : (anchor.folder ? folderGridOffset : mediaOffset) + top;
    setScrollTop(element.scrollTop);
    if (scrollPositionKey) scrollPositionByKey.set(scrollPositionKey, element.scrollTop);
  }, [thumbnailWidth, virtualRows, folderGridOffset, folderWindow, gridPreferences.tileGap, layout,
    mediaOffset, mediaWindow, scrollPositionKey, windowedMedia]);

  const mediaScrollTop = windowedMedia
    ? windowedVirtualization.logicalMediaScrollTop
    : Math.max(0, scrollTop - mediaOffset);
  const visibleRangeEnd = Math.max(
    0,
    mediaScrollTop + Math.max(viewportSize.height, activeMediaEstimatedSegmentSize)
  );
  const visibleMediaWindow = useMemo(() => {
    if (!windowedMedia) return null;
    const indexes = mediaWindow.itemIndexesInRange(mediaScrollTop, visibleRangeEnd);
    if (indexes.length === 0) return null;
    return {
      indexes,
      start: indexes[0]!,
      end: indexes[indexes.length - 1]! + 1
    };
  }, [
    mediaWindow,
    mediaScrollTop,
    visibleRangeEnd,
    windowedMedia
  ]);
  const visibleMediaIndexRange = visibleMediaWindow
    ? { start: visibleMediaWindow.start, end: visibleMediaWindow.end }
    : null;
  const aheadMediaWindow = useMemo(() => {
    if (!windowedMedia || !visibleMediaWindow) return null;
    const retentionSize = Math.max(1, aheadRowCount) * mediaWindow.estimatedSegmentSize;
    // Request neighboring rows on both sides so reversing direction stays responsive.
    const indexes = mediaWindow.itemIndexesInRange(
      Math.max(0, mediaScrollTop - retentionSize),
      visibleRangeEnd + retentionSize
    );
    if (indexes.length === 0) return null;
    return {
      indexes,
      start: indexes[0]!,
      end: indexes[indexes.length - 1]! + 1
    };
  }, [
    aheadRowCount,
    mediaScrollTop,
    mediaWindow,
    visibleMediaWindow,
    visibleRangeEnd,
    windowedMedia
  ]);
  const aheadMediaIndexRange = aheadMediaWindow
    ? { start: aheadMediaWindow.start, end: aheadMediaWindow.end }
    : null;
  const visibleMedia = useMemo(
    () => {
      if (windowedMedia && visibleMediaWindow) {
        const ids: number[] = [];
        const signatures: string[] = [];
        for (const index of visibleMediaWindow.indexes) {
          const item = mediaSlots?.get(index);
          if (!item || item.id === selectedMediaId) continue;
          ids.push(item.id);
          signatures.push(mediaContentSignature(item));
        }
        return {
          ids,
          key: `${visibleMediaWindow.start}:${visibleMediaWindow.end}`,
          signatureKey: signatures.join("|")
        };
      }
      return collectScopedMediaInViewport(layout, mediaScrollTop, visibleRangeEnd, {
        excludeMediaId: selectedMediaId
      });
    },
    [
      layout,
      mediaScrollTop,
      mediaSlots,
      selectedMediaId,
      visibleMediaWindow,
      visibleRangeEnd,
      windowedMedia
    ]
  );
  const aheadMedia = useMemo(() => {
    if (windowedMedia && aheadMediaWindow) {
      const ids: number[] = [];
      const signatures: string[] = [];
      for (const index of aheadMediaWindow.indexes) {
        const item = mediaSlots?.get(index);
        if (!item || item.id === selectedMediaId) continue;
        ids.push(item.id);
        signatures.push(mediaContentSignature(item));
      }
      return {
        ids,
        key: `${aheadMediaWindow.start}:${aheadMediaWindow.end}`,
        signatureKey: signatures.join("|")
      };
    }
    const span = aheadRowCount * activeMediaEstimatedSegmentSize;
    return collectScopedMediaInViewport(
      layout,
      Math.max(0, mediaScrollTop - span),
      visibleRangeEnd + span,
      { excludeMediaId: selectedMediaId }
    );
  }, [
    activeMediaEstimatedSegmentSize,
    aheadMediaWindow,
    aheadRowCount,
    layout,
    mediaScrollTop,
    mediaSlots,
    selectedMediaId,
    visibleRangeEnd,
    windowedMedia
  ]);

  const requestViewportWindow = useViewportWindowRequest(fastScrolling, onRequestMediaWindow);

  useEffect(() => {
    if (!windowedMedia || !visibleMediaIndexRange) {
      return;
    }
    requestViewportWindow(
      aheadMediaIndexRange?.start ?? visibleMediaIndexRange.start,
      aheadMediaIndexRange?.end ?? visibleMediaIndexRange.end
    );
  }, [
    aheadMediaIndexRange?.start,
    aheadMediaIndexRange?.end,
    requestViewportWindow,
    visibleMediaIndexRange?.end,
    visibleMediaIndexRange?.start,
    windowedMedia
  ]);

  const progressiveExactNextMissingIndex =
    !windowedMedia && !justifiedFullTotal && mediaSlots !== undefined
      ? firstMissingMediaSlotIndex(mediaSlots, mediaItemCount)
      : null;
  const progressiveExactLayoutHasMore = progressiveExactNextMissingIndex !== null;

  const visibleMediaIds = visibleMedia.ids;
  const visibleMediaContentSignatures = useMemo(
    () =>
      visibleMediaIds
        .map((mediaId) => {
          const item = loadedMediaById.get(mediaId);
          return item ? mediaContentSignature(item) : "";
        })
        .filter(Boolean)
        .join("|"),
    [loadedMediaById, visibleMediaIds]
  );
  const visibleMediaSignatureKey = visibleMedia.signatureKey || visibleMediaContentSignatures;
  const aheadMediaIds = aheadMedia.ids;
  const aheadMediaSignatureKey = aheadMedia.signatureKey;
  const visiblePriorityMediaIds = visibleMediaIds;
  const visiblePriorityMediaKey = visiblePriorityMediaIds.join(":");
  const visiblePriorityMediaIdSet = useMemo(
    () => new Set(visiblePriorityMediaIds),
    [visiblePriorityMediaIds]
  );
  // The priority scope retains recent leavers as background work. Only the
  // current neighboring rows need foreground polling and blob prefetch.
  const aheadPriorityMediaIds = useMemo(() => {
    const neighbors = aheadMediaIds.filter((id) => !visiblePriorityMediaIdSet.has(id));
    if (neighbors.length <= AHEAD_PRIORITY_ITEM_LIMIT) return neighbors;
    const firstVisible = aheadMediaIds.findIndex((id) => visiblePriorityMediaIdSet.has(id));
    const start = Math.max(0, Math.min(
      neighbors.length - AHEAD_PRIORITY_ITEM_LIMIT,
      firstVisible - AHEAD_PRIORITY_ITEM_LIMIT / 2
    ));
    return neighbors.slice(start, start + AHEAD_PRIORITY_ITEM_LIMIT);
  }, [aheadMediaIds, visiblePriorityMediaIdSet]);
  const aheadPriorityMediaKey = aheadPriorityMediaIds.join(":");
  const aheadPriorityMediaIdSet = useMemo(() => new Set(aheadPriorityMediaIds), [aheadPriorityMediaIds]);
  function tileThumbnailPriority(id: number, selected: boolean): TileThumbnailPriority {
    if (selected) return "selected";
    if (fastScrolling) return "deferred";
    if (visiblePriorityMediaIdSet.has(id)) return "visible";
    return aheadPriorityMediaIdSet.has(id) ? "ahead" : "deferred";
  }

  const hasVisiblePending = useMemo(
    () =>
      visiblePriorityMediaIds.some((mediaId) => {
        const item = loadedMediaById.get(mediaId);
        return item ? shouldRefreshThumbnailState(item, thumbnailStatesByMediaId[mediaId]) : false;
      }),
    [loadedMediaById, thumbnailStatesByMediaId, visiblePriorityMediaIds]
  );
  const hasAheadPending = useMemo(
    () =>
      aheadPriorityMediaIds.some((mediaId) => {
        const item = loadedMediaById.get(mediaId);
        return item ? shouldRefreshThumbnailState(item, thumbnailStatesByMediaId[mediaId]) : false;
      }),
    [aheadPriorityMediaIds, loadedMediaById, thumbnailStatesByMediaId]
  );
  // Restart neighbor prefetch only for changes inside this band.
  const aheadReadyStateKey = useMemo(
    () =>
      aheadPriorityMediaIds
        .filter((mediaId) => thumbnailStatesByMediaId[mediaId]?.state === "ready")
        .join(":"),
    [aheadPriorityMediaIds, thumbnailStatesByMediaId]
  );

  useEffect(() => {
    if (fastScrolling || visiblePriorityMediaIds.length === 0) return;
    onRequestThumbnailStates(visiblePriorityMediaIds, "visible");
  }, [
    fastScrolling,
    onRequestThumbnailStates,
    visiblePriorityMediaKey,
    visibleMediaSignatureKey
  ]);

  useEffect(() => {
    if (fastScrolling) return;
    const timer = window.setTimeout(() => {
      onRequestThumbnailStates(aheadPriorityMediaIds, "ahead");
    }, FAST_SCROLL_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [
    fastScrolling,
    aheadPriorityMediaKey,
    aheadMediaSignatureKey,
    onRequestThumbnailStates
  ]);

  // Decode neighbors at lower priority while the viewport is stable.
  useEffect(() => {
    if (fastScrolling || aheadPriorityMediaIds.length === 0) return;
    for (const mediaId of aheadPriorityMediaIds) {
      const item = loadedMediaById.get(mediaId);
      if (!item) {
        continue;
      }
      const polledReady = thumbnailStatesByMediaId[mediaId]?.state === "ready";
      prefetchThumbnailBlob(item, { resourcePriority: "ahead", assumeReady: polledReady });
    }
  }, [fastScrolling, aheadPriorityMediaKey, aheadMediaSignatureKey, aheadReadyStateKey]);

  useEffect(() => {
    if (fastScrolling || (!hasVisiblePending && !hasAheadPending)) {
      return;
    }

    const repollDelayMs = hasVisiblePending
      ? VISIBLE_THUMBNAIL_REPOLL_MS
      : AHEAD_THUMBNAIL_REPOLL_MS;
    // Check the first visible batch sooner, then return to the normal cadence.
    const poll = () => {
      if (!document.hidden) {
        if (hasVisiblePending) {
          onRequestThumbnailStates(visiblePriorityMediaIds, "visible");
        } else if (hasAheadPending) {
          onRequestThumbnailStates(aheadPriorityMediaIds, "ahead");
        }
      }
      timer = window.setTimeout(poll, repollDelayMs);
    };
    let timer = window.setTimeout(poll, hasVisiblePending ? repollDelayMs / 2 : repollDelayMs);
    return () => window.clearTimeout(timer);
  }, [
    aheadPriorityMediaKey,
    aheadMediaSignatureKey,
    fastScrolling,
    hasAheadPending,
    hasVisiblePending,
    onRequestThumbnailStates,
    visiblePriorityMediaKey,
    visibleMediaSignatureKey
  ]);

  const gridStyle = useMemo<MediaGridCssVariables>(
    () => ({
      "--library-tile-label-gap": `${gridPreferences.labelGap}px`,
      "--library-tile-label-line-height": `${gridPreferences.labelLineHeight}px`,
      "--subfolder-edge-shadow-alpha": `${gridPreferences.folderEdgeShadowAlpha / 100}`,
      "--subfolder-label-gap": `${gridPreferences.labelGap}px`,
      "--subfolder-label-line-height": `${gridPreferences.labelLineHeight}px`,
      "--subfolder-label-height": `${labelBlockHeight}px`,
      "--subfolder-cover-height": `${folderWindow.coverHeight}px`,
      "--subfolder-row-gap": `${folderWindow.rowGap}px`,
      "--subfolder-tile-gap": `${gridPreferences.tileGap}px`
    }),
    [
      labelBlockHeight,
      folderWindow.coverHeight,
      folderWindow.rowGap,
      gridPreferences.folderEdgeShadowAlpha,
      gridPreferences.tileGap,
      gridPreferences.labelGap,
      gridPreferences.labelLineHeight
    ]
  );

  const renderedMediaSegmentIndexes = windowedMedia
    ? windowedVirtualization.mediaSegmentIndexes
    : virtualItems
        .map((item) => resolveVirtualSegment(item.index))
        .filter((segment): segment is Extract<VirtualSegment, { type: "media-row" }> =>
          segment?.type === "media-row"
        )
        .map((segment) => segment.mediaSegmentIndex);
  const renderedPlacementIndexes =
    !windowedMedia && renderedMediaSegmentIndexes.length > 0
      ? collectPlacementIndexesFromSegmentRange(
          layout,
          Math.min(...renderedMediaSegmentIndexes),
          Math.max(...renderedMediaSegmentIndexes)
        )
      : [];
  const renderedWindowedMediaIndexes = windowedMedia
    ? [...new Set(renderedMediaSegmentIndexes.flatMap(
        (segmentIndex) => mediaWindow.resolveSegment(segmentIndex)?.itemIndexes ?? []
      ))].sort((left, right) => left - right)
    : [];
  // Small, fully loaded folders use exact geometry rather than the windowed
  // paths below. They still need to re-read their visible records when the
  // parent invalidates presentation capabilities and replaces this callback.
  const exactRenderedSlotIndexes = !windowedMedia && !justifiedFullTotal && mediaSlots
    ? renderedPlacementIndexes.flatMap((index) => {
        const item = layoutItems[index];
        const slot = item ? slotIndexById.get(item.id) : undefined;
        return slot === undefined ? [] : [slot];
      })
    : [];
  const exactRenderedStart = exactRenderedSlotIndexes.length ? Math.min(...exactRenderedSlotIndexes) : null;
  const exactRenderedEnd = exactRenderedSlotIndexes.length ? Math.max(...exactRenderedSlotIndexes) + 1 : null;
  useEffect(() => {
    if (exactRenderedStart !== null && exactRenderedEnd !== null) {
      requestViewportWindow(exactRenderedStart, exactRenderedEnd);
    }
  }, [exactRenderedStart, exactRenderedEnd, requestViewportWindow]);
  // Justified/masonry full-total prefetch: the rendered placement indices are
  // absolute slot indices, so request the media window covering the visible
  // range plus an ahead overscan. This loads real thumbnails before they scroll
  // into view, so the estimated-ratio placeholders are replaced without a
  // visible reflow.
  const justifiedPrefetchRange = useMemo(() => {
    if (!justifiedFullTotal || renderedPlacementIndexes.length === 0) {
      return null;
    }
    let min = Infinity;
    let max = -Infinity;
    for (const index of renderedPlacementIndexes) {
      if (index < min) min = index;
      if (index > max) max = index;
    }
    if (min === Infinity) return null;
    const span = Math.max(1, max - min + 1);
    return {
      start: Math.max(0, min),
      end: Math.min(mediaItemCount, max + 1 + span) // one screenful of ahead overscan
    };
  }, [justifiedFullTotal, renderedPlacementIndexes, mediaItemCount]);
  const justifiedPrefetchKey = justifiedPrefetchRange
    ? `${justifiedPrefetchRange.start}:${justifiedPrefetchRange.end}`
    : null;
  useEffect(() => {
    if (!justifiedFullTotal || !justifiedPrefetchRange) {
      return;
    }
    requestViewportWindow(justifiedPrefetchRange.start, justifiedPrefetchRange.end);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [justifiedFullTotal, requestViewportWindow, justifiedPrefetchKey]);
  const renderedFolderSegmentIndexes = virtualItems
    .map((item) => resolveVirtualSegment(item.index))
    .filter((segment): segment is Extract<VirtualSegment, { type: "folder-row" }> =>
      segment?.type === "folder-row"
    )
    .map((segment) => segment.folderSegmentIndex);
  const renderedFolderIndexes =
    renderedFolderSegmentIndexes.length > 0
      ? renderedFolderSegmentIndexes.flatMap((rowIndex) => {
          const start = rowIndex * folderWindow.columnCount;
          const end = Math.min(folderSection?.itemCount ?? 0, start + folderWindow.columnCount);
          return Array.from({ length: Math.max(0, end - start) }, (_, index) => start + index);
        })
      : [];
  const visibleFolderIndexes = useMemo(() => {
    if (
      !folderSection ||
      folderSection.collapsed ||
      folderWindow.rowHeight <= 0 ||
      folderWindow.columnCount <= 0 ||
      folderWindow.totalSize <= 0
    ) {
      return [];
    }

    const folderVisibleStart = Math.max(0, scrollTop - folderGridOffset);
    const folderVisibleEnd = Math.min(
      folderWindow.totalSize,
      Math.max(0, scrollTop + viewportSize.height - folderGridOffset)
    );
    if (folderVisibleEnd <= folderVisibleStart) {
      return [];
    }

    const startRow = Math.max(0, Math.floor(folderVisibleStart / folderWindow.rowHeight));
    const endRow = Math.max(
      startRow,
      Math.floor(Math.max(folderVisibleStart, folderVisibleEnd - 1) / folderWindow.rowHeight)
    );
    const indexes: number[] = [];
    for (let rowIndex = startRow; rowIndex <= endRow; rowIndex += 1) {
      const start = rowIndex * folderWindow.columnCount;
      const end = Math.min(folderSection.itemCount, start + folderWindow.columnCount);
      for (let index = start; index < end; index += 1) {
        indexes.push(index);
      }
    }
    return indexes;
  }, [
    folderGridOffset,
    folderSection,
    folderWindow.columnCount,
    folderWindow.rowHeight,
    folderWindow.totalSize,
    scrollTop,
    viewportSize.height
  ]);
  const prioritizedRenderedFolderIndexes = useMemo(
    () => folderCoverWindow(visibleFolderIndexes, renderedFolderIndexes, folderWindow.columnCount, fastScrolling),
    [visibleFolderIndexes, renderedFolderIndexes, folderWindow.columnCount, fastScrolling]
  );
  const renderedFolderIndexKey = prioritizedRenderedFolderIndexes.join(":");

  useEffect(() => {
    if (
      !progressiveExactLayoutHasMore ||
      loadingMore ||
      !onRequestMediaWindow ||
      renderedMediaSegmentIndexes.length === 0 ||
      layout.segments.length === 0
    ) {
      return;
    }

    const lastRenderedMediaSegment = Math.max(...renderedMediaSegmentIndexes);
    if (lastRenderedMediaSegment < layout.segments.length - 2) {
      return;
    }

    const nextStartIndex = progressiveExactNextMissingIndex;
    if (nextStartIndex === null) {
      return;
    }

    onRequestMediaWindow(
      nextStartIndex,
      Math.min(mediaItemCount, nextStartIndex + PROGRESSIVE_EXACT_LAYOUT_PAGE_SIZE)
    );
  }, [
    layout.segments.length,
    loadingMore,
    mediaItemCount,
    onRequestMediaWindow,
    progressiveExactLayoutHasMore,
    progressiveExactNextMissingIndex,
    renderedMediaSegmentIndexes
  ]);

  useEffect(() => {
    if (!folderSection?.onVisibleFolderIndexesChange) {
      return;
    }
    folderSection.onVisibleFolderIndexesChange(prioritizedRenderedFolderIndexes);
  }, [
    folderSection,
    renderedFolderIndexKey,
    prioritizedRenderedFolderIndexes
  ]);

  function moveSelection(direction: "left" | "right" | "up" | "down") {
    if (windowedMedia) {
      if (mediaItemCount === 0) return;
      const currentIndex =
        selectedMediaId !== null
          ? slotIndexById.get(selectedMediaId) ?? visibleMediaIndexRange?.start ?? 0
          : visibleMediaIndexRange?.start ?? 0;
      const step = direction === "up" || direction === "down" ? mediaWindow.columnCount : 1;
      const delta = direction === "left" || direction === "up" ? -step : step;
      selectWindowedIndex(Math.max(0, Math.min(mediaItemCount - 1, currentIndex + delta)));
      return;
    }

    if (layoutItems.length === 0) return;
    const currentIndex =
      selectedMediaId !== null ? layoutItemIndexById.get(selectedMediaId) ?? 0 : 0;
    const nextIndex = findDirectionalNeighborIndex(layout.placements, currentIndex, direction);
    selectIndex(nextIndex);
  }

  function selectIndex(index: number) {
    const item = layoutItems[index];
    const placement = layout.placements[index];
    if (!item || !placement) return;

    onSelect(item.id);
    const segmentIndex = placementSegmentIndexByPlacementIndex.get(index);
    const virtualSegmentIndex =
      segmentIndex !== undefined ? resolveMediaVirtualSegmentIndex(segmentIndex) : undefined;
    if (virtualSegmentIndex !== undefined) {
      virtualRows.scrollToIndex(virtualSegmentIndex, { align: "auto" });
    }
    const element = parentRef.current;
    if (!element) {
      return;
    }
    const nextScrollTop = mediaOffset + resolveScrollTopForPlacement(
      placement,
      element.clientHeight,
      Math.max(0, element.scrollTop - mediaOffset),
      layout.totalSize
    );
    if (nextScrollTop !== element.scrollTop) {
      scrollPersistenceUnlockedRef.current = true;
      element.scrollTop = nextScrollTop;
    }
  }

  function selectWindowedIndex(index: number) {
    if (mediaItemCount === 0) return;
    const clampedIndex = Math.max(0, Math.min(mediaItemCount - 1, index));
    const item = mediaSlots?.get(clampedIndex);
    if (item) {
      onSelect(item.id);
    } else {
      onRequestMediaWindow?.(
        clampedIndex,
        Math.min(mediaItemCount, clampedIndex + mediaWindow.columnCount)
      );
    }

    const element = parentRef.current;
    if (!element) {
      return;
    }
    const placement = mediaWindow.resolvePlacement(clampedIndex);
    if (!placement) return;
    const currentMediaScrollTop = resolveWindowedMediaScrollCoordinates({
      geometry: mediaWindow,
      mediaOffset,
      scrollTop: element.scrollTop,
      viewportHeight: element.clientHeight
    }).logicalMediaScrollTop;
    const logicalScrollTop = resolveScrollTopForPlacement(
      placement,
      element.clientHeight,
      currentMediaScrollTop,
      mediaWindow.totalSize
    );
    const nextScrollTop = windowedPhysicalScrollTopForLogicalMediaScroll({
      geometry: mediaWindow,
      logicalMediaScrollTop: logicalScrollTop,
      mediaOffset,
      viewportHeight: element.clientHeight
    });
    if (nextScrollTop !== element.scrollTop) {
      scrollPersistenceUnlockedRef.current = true;
      element.scrollTop = nextScrollTop;
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "ArrowRight") {
      event.preventDefault();
      moveSelection("right");
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      moveSelection("left");
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      moveSelection("down");
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveSelection("up");
    } else if (event.key === "Home" && (windowedMedia ? mediaItemCount > 0 : layoutItems[0])) {
      event.preventDefault();
      if (windowedMedia) selectWindowedIndex(0);
      else selectIndex(0);
    } else if (event.key === "End" && (windowedMedia ? mediaItemCount > 0 : layoutItems[layoutItems.length - 1])) {
      event.preventDefault();
      if (windowedMedia) selectWindowedIndex(mediaItemCount - 1);
      else selectIndex(layoutItems.length - 1);
    } else if ((event.key === "Enter" || event.key === " ") && selectedMediaId !== null) {
      event.preventDefault();
      onOpenPreview(selectedMediaId);
    }
  }

  return (
    <div
      aria-label={`Media ${layoutMode} view`}
      aria-description="按住 Ctrl 滚动滚轮可调整缩略图大小"
      data-thumbnail-width={thumbnailWidth}
      aria-busy={loading || loadingMore}
      className={`virtual-grid virtual-grid--${layoutMode}${mediaItemCount === 0 ? " media-grid-empty-shell" : ""}`}
      ref={parentRef}
      role="grid"
      style={gridStyle}
      tabIndex={0}
      onKeyDown={handleKeyDown}
    >
      <div
        className="virtual-grid-spacer"
        style={{
          height: windowedMedia
            ? windowedVirtualization.spacerSize
            : virtualRows.getTotalSize()
        }}
      >
        {folderSectionVisible && virtualItems.some((item) => resolveVirtualSegment(item.index)?.type === "folder-header") ? (
          <div
            className="virtual-grid-section-header virtual-grid-folder-header"
            style={{
              height: SECTION_HEADER_HEIGHT,
              left: 0,
              position: "absolute",
              top: 0,
              width: "100%"
            }}
          >
            {folderSection?.header}
          </div>
        ) : null}

        {folderSection && !folderSection.collapsed
          ? renderedFolderIndexes.map((folderIndex) => {
            const placement = resolveFolderWindowPlacement(
              folderIndex,
              folderWindow,
              gridPreferences.tileGap
            );
            const folderColumnIndex = placement.itemIndex % folderWindow.columnCount;
            const rowStart = folderColumnIndex === 0;
            const rowEnd =
              folderColumnIndex === folderWindow.columnCount - 1 ||
              placement.itemIndex === (folderSection?.itemCount ?? 0) - 1;
              return (
                <div
                  className={`folder-gridcell${rowStart ? " folder-gridcell--row-start" : ""}${rowEnd ? " folder-gridcell--row-end" : ""}`}
                  key={`folder-${placement.itemIndex}`}
                  data-zoom-index={placement.itemIndex}
                  role="listitem"
                  style={{
                    height: placement.height,
                    left: placement.left,
                    position: "absolute",
                    top: folderGridOffset + placement.top,
                    width: placement.width
                  }}
                >
                  {folderSection.renderFolder(placement.itemIndex, placement)}
                </div>
              );
            })
          : null}

        {contentHeader && virtualItems.some((item) => resolveVirtualSegment(item.index)?.type === "content-header") ? (
          <div
            className="virtual-grid-section-header virtual-grid-content-header"
            style={{
              boxSizing: "border-box",
              height: folderSectionVisible ? CONTENT_SECTION_HEADER_HEIGHT : SECTION_HEADER_HEIGHT,
              left: 0,
              paddingTop: folderSectionVisible ? CONTENT_HEADER_TOP_GAP : 0,
              position: "absolute",
              top: contentHeaderOffset,
              width: "100%"
            }}
          >
            {contentHeader}
          </div>
        ) : null}

        {mediaItemCount === 0 &&
        emptyContent !== undefined &&
        virtualItems.some((item) => resolveVirtualSegment(item.index)?.type === "empty") ? (
          <div
            className="virtual-grid-empty-row"
            style={{
              height: EMPTY_ROW_HEIGHT,
              left: 0,
              position: "absolute",
              top: mediaOffset,
              width: "100%"
            }}
          >
            {emptyContent}
          </div>
        ) : null}

        {renderedWindowedMediaIndexes.map((mediaIndex) => {
          const item = mediaSlots?.get(mediaIndex);
          const placement = mediaWindow.resolvePlacement(mediaIndex);
          if (!placement) return null;
          const selected = item ? item.id === selectedMediaId : false;

          return (
            <div
              className={`media-gridcell media-gridcell--${layoutMode}`}
              key={item ? item.id : `media-window-placeholder-${mediaIndex}`}
              data-zoom-index={mediaIndex}
              role="row"
              style={{
                height: placement.height,
                left: placement.left,
                position: "absolute",
                top: windowedVirtualization.mediaRenderOffset + placement.top,
                width: placement.width
              }}
            >
              <div
                aria-selected={item ? item.id === selectedMediaId : undefined}
                className="media-gridcell-content"
                role="gridcell"
              >
                {item ? (
                  <MediaTile
                    hoverPlaybackEnabled={hoverPlaybackEnabled}
                    labelGap={gridPreferences.labelGap}
                    item={item}
                    layoutMode={layoutMode}
                    mediaIndex={mediaIndex}
                    onContextMenu={onContextMenu}
                    onLocateFolder={onLocateFolder}
                    onOpenPreview={onOpenPreview}
                    onRequestThumbnailStates={onRequestThumbnailStates}
                    onSelect={onSelect}
                    placement={placement}
                    selected={selected}
                    thumbnail={thumbnailStatesByMediaId[item.id]}
                    thumbnailLoadPriority={tileThumbnailPriority(item.id, selected)}
                  />
                ) : (
                  <MediaTileSkeleton layoutMode={layoutMode} placement={placement} />
                )}
              </div>
            </div>
          );
        })}

        {renderedPlacementIndexes.map((placementIndex) => {
          const placement = layout.placements[placementIndex];
          if (!placement) {
            return null;
          }
          const item = placement.item;
          // Unloaded slot in the full-total justified/masonry layout: hold a
          // placeholder at its estimated-ratio geometry so the row does not
          // reflow and the real thumbnail can fade in once its window loads.
          if (!item) {
            return (
              <div
                className={`media-gridcell media-gridcell--${layoutMode}`}
                key={`placement-placeholder-${placementIndex}`}
                data-zoom-index={placementIndex}
                role="row"
                style={{
                  height: placement.height,
                  left: placement.left,
                  position: "absolute",
                  top: mediaOffset + placement.top,
                  width: placement.width
                }}
              >
                <div className="media-gridcell-content" role="gridcell">
                  <MediaTileSkeleton layoutMode={layoutMode} placement={placement} />
                </div>
              </div>
            );
          }
          const selected = item.id === selectedMediaId;

          return (
            <div
              className={`media-gridcell media-gridcell--${layoutMode}`}
              key={item.id}
              data-zoom-index={placementIndex}
              role="row"
              style={{
                height: placement.height,
                left: placement.left,
                position: "absolute",
                top: mediaOffset + placement.top,
                width: placement.width
              }}
            >
              <div
                aria-selected={item.id === selectedMediaId}
                className="media-gridcell-content"
                role="gridcell"
              >
                <MediaTile
                  hoverPlaybackEnabled={hoverPlaybackEnabled}
                  labelGap={gridPreferences.labelGap}
                  item={item}
                  layoutMode={layoutMode}
                  mediaIndex={placement.itemIndex}
                  onContextMenu={onContextMenu}
                  onLocateFolder={onLocateFolder}
                  onOpenPreview={onOpenPreview}
                  onRequestThumbnailStates={onRequestThumbnailStates}
                  onSelect={onSelect}
                  placement={placement}
                  selected={selected}
                  thumbnail={thumbnailStatesByMediaId[item.id]}
                  thumbnailLoadPriority={tileThumbnailPriority(item.id, selected)}
                />
              </div>
            </div>
          );
        })}

      </div>
    </div>
  );
}

function resolveFolderWindowPlacement(
  folderIndex: number,
  geometry: FolderWindowGeometry,
  gap: number
): FolderCoverLayoutPlacement {
  const rowIndex = Math.floor(folderIndex / geometry.columnCount);
  const columnIndex = folderIndex % geometry.columnCount;
  return {
    coverHeight: geometry.coverHeight,
    frameHeight: geometry.frameHeight,
    height: geometry.rowHeight,
    itemIndex: folderIndex,
    left: columnIndex * (geometry.tileWidth + gap),
    top: rowIndex * geometry.rowHeight,
    width: geometry.tileWidth
  };
}

function MediaTile({
  hoverPlaybackEnabled,
  labelGap,
  item,
  layoutMode,
  mediaIndex,
  onSelect,
  onOpenPreview,
  onRequestThumbnailStates,
  onContextMenu,
  onLocateFolder,
  placement,
  selected,
  thumbnail,
  thumbnailLoadPriority
}: {
  hoverPlaybackEnabled: boolean;
  labelGap: number;
  item: MediaRecord;
  layoutMode: LibraryLayoutMode;
  mediaIndex: number;
  onSelect: (mediaId: number) => void;
  onOpenPreview: (mediaId: number) => void;
  onRequestThumbnailStates: (mediaIds: number[], priority: ThumbnailRequestPriority) => void;
  onContextMenu?: (event: { item: MediaRecord; x: number; y: number; shiftKey: boolean }) => void;
  onLocateFolder: (folderId: number) => void;
  placement: { frameHeight: number; thumbHeight: number; thumbWidth: number; width: number };
  selected: boolean;
  thumbnail?: ThumbnailResponse;
  thumbnailLoadPriority: TileThumbnailPriority;
}) {
  const listMode = layoutMode === "list";
  const thumbnailState = thumbnail?.state ?? normalizeMediaThumbnailState(item.thumbnailState);
  const mediaDrag = useContext(MediaDrag);
  const draggable = mediaDrag?.accepts(item);
  const prioritizeSelectedMedia = () => {
    onRequestThumbnailStates([item.id], "selected");
    if (isLikelyImageMedia(item)) {
      prefetchOriginalPreview(item, {
        requestPriority: "interactive",
        resourcePriority: "preview"
      });
    }
  };

  return (
    <div
      aria-label={`Select ${item.name}; press Enter or Space, or double-click, to open preview`}
      className={selected ? `media-tile media-tile--${layoutMode} selected` : `media-tile media-tile--${layoutMode}`}
      data-media-id={item.id}
      data-media-index={mediaIndex}
      data-thumb-state={thumbnailState}
      data-interactive-pointer-target-selector=".tile-thumb"
      draggable={draggable || undefined}
      onDragStart={draggable && mediaDrag ? event => {
        stopVideoHover();
        mediaDrag.start(item, event.dataTransfer);
      } : undefined}
      role="button"
      tabIndex={0}
      aria-selected={selected}
      onClick={() => {
        prioritizeSelectedMedia();
        onSelect(item.id);
      }}
      onDoubleClick={() => {
        stopVideoHover();
        prioritizeSelectedMedia();
        onSelect(item.id);
        onOpenPreview(item.id);
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) {
          return;
        }
        if (event.key === "Enter" || event.key === " ") {
          stopVideoHover();
          event.preventDefault();
          event.stopPropagation();
          prioritizeSelectedMedia();
          onSelect(item.id);
          onOpenPreview(item.id);
        }
      }}
      onContextMenu={(event) => {
        if (!onContextMenu) return;
        event.preventDefault();
        prioritizeSelectedMedia();
        onSelect(item.id);
        onContextMenu({ item, x: event.clientX, y: event.clientY, shiftKey: event.shiftKey });
      }}
      style={
        listMode
          ? {
              alignItems: "center",
              columnGap: 12,
              display: "grid",
              gridTemplateColumns: `${placement.thumbWidth}px minmax(0, 1fr)`,
              height: placement.frameHeight,
              padding: 8,
              width: "100%"
            }
          : {
              display: "flex",
              flexDirection: "column",
              gap: labelGap,
              height: placement.frameHeight,
              padding: 0,
              width: "100%"
            }
      }
    >
      <div
        className="media-tile-thumb-shell"
        style={{ height: placement.thumbHeight, width: placement.thumbWidth }}
      >
        <ThumbnailStateView
          key={mediaThumbnailContentSignature(item)}
          item={item}
          layoutMode={layoutMode}
          selected={selected}
          thumbnail={thumbnail}
          thumbnailLoadPriority={thumbnailLoadPriority}
          thumbHeight={placement.thumbHeight}
          thumbWidth={placement.thumbWidth}
        />
        {hoverPlaybackEnabled && mediaPreviewKind(item) === "original-video" && <VideoThumbnailHover item={item} />}
        <FileFormatBadge file={item} />
        <button
          aria-label={`Locate ${item.name} in folder`}
          className="media-tile-locate-button"
          data-interactive-pointer-target="true"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            stopVideoHover();
            onLocateFolder(item.folderId);
          }}
          onDoubleClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          type="button"
        >
          <FolderLocationIcon aria-hidden="true" size={13} />
        </button>
      </div>
      {listMode ? (
        <div className="media-tile-text" style={{ minWidth: 0 }}>
          <div
            className="tile-label tile-label--list"
            style={{
              height: "auto",
              marginTop: 0,
              textAlign: "left",
              whiteSpace: "nowrap"
            }}
            title={item.name}
          >
            {item.name}
          </div>
          <div
            className="tile-meta"
            style={{
              color: "var(--text-muted)",
              fontSize: 12,
              lineHeight: 1.3,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap"
            }}
            title={mediaMetadataSummary(item)}
          >
            {mediaMetadataSummary(item)}
          </div>
        </div>
      ) : (
        <div className="tile-label" title={item.name}>
          {item.name}
        </div>
      )}
    </div>
  );
}

function MediaTileSkeleton({
  layoutMode,
  placement
}: {
  layoutMode: LibraryLayoutMode;
  placement: { frameHeight: number; thumbHeight: number; thumbWidth: number; width: number };
}) {
  return (
    <div
      aria-hidden="true"
      className={`media-tile media-tile--${layoutMode} skeleton`}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 0,
        height: placement.frameHeight,
        width: placement.width
      }}
    >
      <div
        className="tile-thumb tile-thumb-loading"
        style={{ height: placement.thumbHeight, width: placement.thumbWidth }}
      />
      <span className="tile-label" />
    </div>
  );
}


function compactMediaSlots(mediaSlots: Map<number, MediaRecord>) {
  return Array.from(mediaSlots.entries())
    .sort(([leftIndex], [rightIndex]) => leftIndex - rightIndex)
    .map(([, item]) => item);
}

function firstMissingMediaSlotIndex(
  mediaSlots: Map<number, MediaRecord>,
  totalCount: number
) {
  for (let index = 0; index < totalCount; index += 1) {
    if (!mediaSlots.has(index)) {
      return index;
    }
  }
  return null;
}

function ThumbnailStateView({
  item,
  layoutMode,
  selected,
  thumbnail,
  thumbnailLoadPriority,
  thumbHeight,
  thumbWidth
}: {
  item: MediaRecord;
  layoutMode: LibraryLayoutMode;
  selected: boolean;
  thumbnail?: ThumbnailResponse;
  thumbnailLoadPriority: TileThumbnailPriority;
  thumbHeight: number;
  thumbWidth: number;
}) {
  const rowState = normalizeMediaThumbnailState(item.thumbnailState);
  const state = thumbnail?.state ?? rowState;
  const previewPlaceholderUrl = previewPlaceholderDataUrl(item);
  const hasLiveReadyThumbnail = thumbnail?.state === "ready" && thumbnail.updatedAt !== null;
  // Decoded images remain available during fast scrolling, even before a state refresh.
  const hasCachedThumbnailBlob =
    readCachedThumbnailObjectUrl(
      thumbnailObjectUrlCacheKey(item.id, mediaThumbnailContentSignature(item), null)
    ) !== null;
  const canLoadCurrentThumbnailBlob =
    hasLiveReadyThumbnail || rowState === "ready" || hasCachedThumbnailBlob;
  const presentationStyle = thumbnailPresentationStyle(layoutMode, thumbWidth, thumbHeight);
  const resourcePriority = selected
    ? "preview"
    : thumbnailLoadPriority === "visible"
      ? "visible"
      : "ahead";
  const allowOriginalFallback = selected || thumbnailLoadPriority === "visible";
  const originalFallbackResourcePriority = selected ? "preview" : "fallback";
  const requestPriority = selected ? "interactive" : "resource";

  if (canLoadCurrentThumbnailBlob && (thumbnailLoadPriority !== "deferred" || hasCachedThumbnailBlob)) {
    return (
      <ReadyThumbnail
        alt={item.name}
        file={item}
        className={`tile-thumb tile-thumb--${layoutMode}`}
        fileId={item.id}
        contentSignature={mediaThumbnailContentSignature(item)}
        previewPlaceholderUrl={previewPlaceholderUrl}
        requestPriority={requestPriority}
        resourcePriority={resourcePriority}
        style={presentationStyle}
        thumbnailUpdatedAt={hasLiveReadyThumbnail ? thumbnail.updatedAt : null}
      />
    );
  }

  if (previewPlaceholderUrl && (state !== "skipped_small" || !allowOriginalFallback)) {
    return (
      <PlaceholderThumbnail
        alt={item.name}
        className={`tile-thumb tile-thumb-placeholder tile-thumb--${layoutMode}`}
        src={previewPlaceholderUrl}
        style={presentationStyle}
      />
    );
  }

  if (allowOriginalFallback && isLikelyImageMedia(item) && state !== "failed" && state !== "unavailable") {
    return (
      <OriginalFallbackThumbnail
        alt={item.name}
        className={`tile-thumb tile-thumb--${layoutMode}`}
        fallbackUrl={previewPlaceholderUrl}
        skippedSmall={state === "skipped_small"}
        item={item}
        requestPriority={requestPriority}
        resourcePriority={originalFallbackResourcePriority}
        style={presentationStyle}
      />
    );
  }

  return (
    <div className={`tile-thumb tile-thumb-file tile-thumb--${layoutMode}`} style={presentationStyle}>
      <FileFormatArtwork file={item} />
      <ThumbnailInteractionRing />
    </div>
  );
}

function ThumbnailInteractionRing() {
  return <span aria-hidden="true" className="library-thumbnail-interaction-ring" />;
}

function isLikelyImageMedia(item: MediaRecord): boolean {
  return mediaPreviewKind(item) === "original-image";
}

function thumbnailPresentationStyle(
  layoutMode: LibraryLayoutMode,
  thumbWidth: number,
  thumbHeight: number
): CSSProperties {
  if (layoutMode === "list") {
    return {
      height: thumbHeight,
      width: thumbWidth
    };
  }

  return {
    aspectRatio: `${Math.max(1, Math.round(thumbWidth))} / ${Math.max(1, Math.round(thumbHeight))}`,
    width: "100%"
  };
}

function normalizeMediaThumbnailState(value: string | null | undefined): ThumbnailResponse["state"] {
  if (
    value === "pending" ||
    value === "queued" ||
    value === "ready" ||
    value === "failed" ||
    value === "skipped_small" ||
    value === "unavailable"
  ) {
    return value;
  }
  return "pending";
}

function shouldRefreshThumbnailState(
  item: MediaRecord,
  thumbnail: ThumbnailResponse | undefined
): boolean {
  if (isThumbnailUnavailable(item) && item.thumbnailState !== "ready") return false;
  const rowState = normalizeMediaThumbnailState(item.thumbnailState);
  const hasLiveThumbnailMetadata = thumbnail?.state === "ready" && thumbnail.updatedAt !== null;
  if (!hasLiveThumbnailMetadata && rowState === "ready") {
    return !item.contentVersion;
  }
  const state = thumbnail?.state ?? rowState;
  return state === "pending" || state === "queued";
}

export function MediaGridRefreshIndicator({
  active,
  label
}: {
  active: boolean;
  label: string;
}) {
  return (
    <MediaLoadingIndicator
      active={active}
      className="media-grid-refresh-indicator"
      label={label}
    >
      <MediaLoadingRing />
    </MediaLoadingIndicator>
  );
}

function mediaMetadataSummary(item: MediaRecord) {
  const parts: string[] = [];
  if (item.kind) {
    parts.push(item.kind);
  } else if (item.ext) {
    parts.push(item.ext.toUpperCase());
  }
  if (item.width && item.height) {
    parts.push(`${item.width}×${item.height}`);
  }
  if (item.size > 0) {
    parts.push(formatByteSize(item.size));
  }
  return parts.join(" • ");
}

function formatByteSize(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }

  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = bytes;
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }
  return `${size.toFixed(unitIndex === 0 ? 0 : size >= 10 ? 1 : 2)} ${units[unitIndex]}`;
}

function PlaceholderThumbnail({
  alt,
  className,
  src,
  style
}: {
  alt: string;
  className: string;
  src: string;
  style: CSSProperties;
}) {
  return (
    <div className={className} data-preview-placeholder="grid" style={style}>
      <img alt={alt} className="tile-thumb-image" decoding="async" loading="eager" src={src} />
      <ThumbnailInteractionRing />
    </div>
  );
}

function OriginalFallbackThumbnail({
  alt,
  className,
  fallbackUrl,
  skippedSmall,
  item,
  requestPriority,
  resourcePriority,
  style
}: {
  alt: string;
  className: string;
  fallbackUrl: string | null;
  skippedSmall: boolean;
  item: MediaRecord;
  requestPriority: "interactive" | "resource";
  resourcePriority: "preview" | "visible" | "fallback";
  style: CSSProperties;
}) {
  const fallbackToken = captureOriginalFallbackObjectUrlToken(item);
  const cacheKey = fallbackToken.cacheKey;
  const [src, setSrc] = useState<string | null>(
    () => readCachedOriginalFallbackObjectUrl(fallbackToken)
  );
  const [error, setError] = useState(false);
  const [retryToken, setRetryToken] = useState(0);
  const itemRef = useRef(item);
  const objectUrlRef = useRef<string | null>(src);
  const renderedEpochRef = useRef(fallbackToken.epoch);
  itemRef.current = item;
  // Fade in only when the image was NOT already available at mount. During a scan
  // most visible tiles render through this original-decode fallback (the WebP
  // thumbnail is still pending), so without this the "pale -> image" appearance
  // never fades. A tile scrolling back in with its object URL still cached renders
  // instantly (no re-flash); the later fallback -> ready WebP swap does not re-fade
  // because ReadyThumbnail seeds its src from this same cached original URL.
  const shouldFadeInRef = useRef(src === null);

  useEffect(() => {
    const libraryEpochChanged = renderedEpochRef.current !== fallbackToken.epoch;
    renderedEpochRef.current = fallbackToken.epoch;
    const cachedObjectUrl = readCachedOriginalFallbackObjectUrl(fallbackToken);
    if (cachedObjectUrl) {
      objectUrlRef.current = cachedObjectUrl;
      setSrc(cachedObjectUrl);
      setError(false);
      return undefined;
    }

    if (libraryEpochChanged) {
      objectUrlRef.current = null;
      setSrc(() => null);
      shouldFadeInRef.current = true;
    }

    let revoked = false;
    let objectUrl: string | null = null;
    let retryTimer: number | null = null;
    const controller = new AbortController();
    setError(false);

    const loadOriginal = () => requestOriginalPreviewBlob(itemRef.current, {
      requestPriority,
      resourcePriority,
      signal: controller.signal
    })
      .then((blob) => {
        if (revoked) {
          return;
        }
        objectUrl = createOriginalFallbackObjectUrl(fallbackToken, blob);
        if (!objectUrl) return;
        const nextObjectUrl = objectUrl;

        const commitObjectUrl = () => {
          if (revoked) {
            return;
          }
          objectUrlRef.current = nextObjectUrl;
          setSrc(nextObjectUrl);
        };

        if (!objectUrlRef.current) {
          commitObjectUrl();
          void preloadImageObjectUrl(nextObjectUrl).catch(() => {
            if (revoked || objectUrlRef.current !== nextObjectUrl) {
              return;
            }
            discardOriginalFallbackObjectUrl(fallbackToken, nextObjectUrl);
            setError(true);
          });
          return;
        }

        void preloadImageObjectUrl(nextObjectUrl)
          .then(() => {
            commitObjectUrl();
          })
          .catch(() => {
            if (revoked) {
              return;
            }
            discardOriginalFallbackObjectUrl(fallbackToken, nextObjectUrl);
            objectUrl = null;
            setError(true);
          });
      })
      .catch((cause) => {
        if (revoked) {
          return;
        }
        if (cause instanceof Error && cause.name === "AbortError") {
          retryTimer = window.setTimeout(() => {
            if (!revoked) setRetryToken((current) => current + 1);
          }, 80);
          return;
        }
        setError(true);
      });

    const load = gridOriginalLoad(itemRef.current, requestPriority, skippedSmall);
    const fallbackTimer = load === "delayed"
      ? window.setTimeout(loadOriginal, VISIBLE_ORIGINAL_FALLBACK_DELAY_MS)
      : undefined;
    if (load === "immediate") void loadOriginal();

    return () => {
      revoked = true;
      window.clearTimeout(fallbackTimer);
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      controller.abort();
    };
  }, [cacheKey, requestPriority, resourcePriority, retryToken, skippedSmall]);

  if (error) {
    if (fallbackUrl) {
      return <PlaceholderThumbnail alt={alt} className={className} src={fallbackUrl} style={style} />;
    }
    return (
      <div className={`${className} tile-thumb-failed`} style={style}>
        <FileFormatArtwork file={item} />
        <ThumbnailInteractionRing />
      </div>
    );
  }

  if (!src) {
    if (fallbackUrl) {
      return <PlaceholderThumbnail alt={alt} className={className} src={fallbackUrl} style={style} />;
    }
    return (
      <div className={`${className} tile-thumb-file`} style={style}>
        <FileFormatArtwork file={item} />
        <ThumbnailInteractionRing />
      </div>
    );
  }

  return (
    <div className={`${className} tile-thumb-original-fallback`} style={style}>
      <img
        alt={alt}
        className={
          shouldFadeInRef.current ? "tile-thumb-image tile-thumb-image--fade" : "tile-thumb-image"
        }
        decoding="async"
        loading="eager"
        onError={() => setError(true)}
        src={src}
      />
      <ThumbnailInteractionRing />
    </div>
  );
}

function ReadyThumbnail({
  alt,
  className,
  fileId,
  file,
  contentSignature,
  previewPlaceholderUrl,
  requestPriority,
  resourcePriority,
  style,
  thumbnailUpdatedAt
}: {
  alt: string;
  className: string;
  fileId: number;
  file: MediaRecord;
  contentSignature: string;
  previewPlaceholderUrl: string | null;
  requestPriority: "interactive" | "resource";
  resourcePriority: "preview" | "visible" | "ahead";
  style: CSSProperties;
  thumbnailUpdatedAt: number | null;
}) {
  // Polling state changes must not evict the same source image.
  const cacheKey = thumbnailObjectUrlCacheKey(fileId, contentSignature, null);
  // Bridge the fallback -> ready swap. While a thumbnail is still generating the
  // tile shows OriginalFallbackThumbnail (the decoded original). When state
  // flips to "ready" this ReadyThumbnail mounts; with no cached WebP its src
  // would start null and the tile would blank to a placeholder/background until
  // the WebP fetch+decode finishes — the "flash background then re-show" seen
  // while scrolling a cold-start aggregated view. Seed the initial src from the
  // original-fallback object URL the tile was already displaying so the decoded
  // WebP is swapped in only once it is ready (via the decode-before-commit path
  // below). The bridge URL is owned by the library-scoped mediaResources cache
  // and is never assigned to `objectUrl`, so this component never revokes it.
  const originalBridgeToken = captureOriginalFallbackObjectUrlToken(contentSignature);
  const originalBridgeUrl = readCachedOriginalFallbackObjectUrl(originalBridgeToken);
  const [src, setSrc] = useState<string | null>(
    () => readCachedThumbnailObjectUrl(cacheKey) ?? originalBridgeUrl
  );
  const [error, setError] = useState(false);
  const [retryToken, setRetryToken] = useState(0);
  const objectUrlRef = useRef<string | null>(src);
  const cacheOwnsObjectUrlRef = useRef(src !== null);
  const renderedEpochRef = useRef(originalBridgeToken.epoch);
  // Fade in only when the image was NOT already available at mount. A tile that
  // scrolls back into view with its object URL still cached renders instantly
  // (no fade, no placeholder re-flash); a freshly fetched thumbnail fades in.
  const shouldFadeInRef = useRef(src === null);

  useEffect(() => {
    const libraryEpochChanged = renderedEpochRef.current !== originalBridgeToken.epoch;
    renderedEpochRef.current = originalBridgeToken.epoch;
    const cachedObjectUrl = readCachedThumbnailObjectUrl(cacheKey);
    if (cachedObjectUrl) {
      objectUrlRef.current = cachedObjectUrl;
      cacheOwnsObjectUrlRef.current = true;
      setSrc(cachedObjectUrl);
      setError(false);
      return undefined;
    }

    if (libraryEpochChanged) {
      objectUrlRef.current = null;
      cacheOwnsObjectUrlRef.current = false;
      setSrc(() => null);
      shouldFadeInRef.current = true;
    }

    let revoked = false;
    let objectUrl: string | null = null;
    let retryTimer: number | null = null;
    setError(false);

    requestThumbnailBlob(fileId, thumbnailUpdatedAt, {
      contentVersion: file.customThumbnailVersion ?? file.contentVersion,
      requestPriority,
      resourcePriority
    })
      .then((blob) => {
        // Another tile or ahead prefetch may have populated the shared cache
        // while this request was in flight. Adopt that durable URL before
        // creating a redundant blob URL that would be revoked immediately.
        const racedCachedObjectUrl = readCachedThumbnailObjectUrl(cacheKey);
        if (racedCachedObjectUrl) {
          if (!revoked) {
            objectUrlRef.current = racedCachedObjectUrl;
            cacheOwnsObjectUrlRef.current = true;
            setSrc(racedCachedObjectUrl);
          }
          return;
        }

        objectUrl = URL.createObjectURL(blob);
        const nextObjectUrl = objectUrl;
        if (revoked) {
          // Keep completed bytes for scroll-back without updating the unmounted tile.
          adoptThumbnailObjectUrl(cacheKey, nextObjectUrl, blob.size);
          objectUrl = null; // the cache helper consumed it; cleanup must not touch it
          return;
        }

        const commitObjectUrl = (): string | null => {
          if (revoked) {
            return null;
          }
          const adoptedObjectUrl = adoptThumbnailObjectUrl(
            cacheKey,
            nextObjectUrl,
            blob.size
          );
          objectUrl = null; // adopted or revoked; effect cleanup must not revoke it again
          if (!adoptedObjectUrl) return null;
          objectUrlRef.current = adoptedObjectUrl;
          cacheOwnsObjectUrlRef.current = true;
          setSrc(adoptedObjectUrl);
          return adoptedObjectUrl;
        };

        if (!objectUrlRef.current) {
          const committedObjectUrl = commitObjectUrl();
          if (!committedObjectUrl) return;
          void preloadImageObjectUrl(committedObjectUrl).catch(() => {
            if (revoked || objectUrlRef.current !== committedObjectUrl) {
              return;
            }
            setError(true);
          });
          return;
        }

        void preloadImageObjectUrl(nextObjectUrl)
          .then(() => {
            commitObjectUrl();
          })
          .catch(() => {
            if (revoked) {
              return;
            }
            if (objectUrl && objectUrlRef.current !== objectUrl) {
              URL.revokeObjectURL(objectUrl);
              objectUrl = null;
            }
            setError(true);
          });
      })
      .catch((cause) => {
        if (objectUrl && objectUrlRef.current !== objectUrl) {
          URL.revokeObjectURL(objectUrl);
          objectUrl = null;
        }
        if (revoked) {
          return;
        }
        // A missing stored blob is repaired by the batched cache queue. Retry
        // only while this tile is still mounted and leave the scheduler free.
        const delay = cause instanceof Error && cause.name === "AbortError"
          ? 80
          : isThumbnailBlobMissing(cause) && retryToken < 3
            ? 750 * 2 ** retryToken
            : null;
        if (delay !== null) {
          retryTimer = window.setTimeout(() => {
            if (!revoked) setRetryToken((current) => current + 1);
          }, delay);
          return;
        }
        setError(true);
      });

    return () => {
      revoked = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      if (objectUrl && objectUrlRef.current !== objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
      if (objectUrl && objectUrlRef.current === objectUrl && !cacheOwnsObjectUrlRef.current) {
        URL.revokeObjectURL(objectUrl);
        objectUrlRef.current = null;
      }
    };
    // Priority and poll timestamps do not change the file identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheKey, fileId, originalBridgeToken.cacheKey, retryToken]);

  if (error) {
    return (
      <div className={`${className} tile-thumb-failed`} style={style}>
        <FileFormatArtwork file={file} />
        <ThumbnailInteractionRing />
      </div>
    );
  }

  if (!src) {
    if (previewPlaceholderUrl) {
      return (
        <PlaceholderThumbnail alt={alt} className={className} src={previewPlaceholderUrl} style={style} />
      );
    }
    return (
      <div className={`${className} tile-thumb-file`} style={style}>
        <FileFormatArtwork file={file} />
        <ThumbnailInteractionRing />
      </div>
    );
  }

  return (
    <div className={`${className} tile-thumb-ready`} style={style}>
      <img
        alt={alt}
        className={
          shouldFadeInRef.current ? "tile-thumb-image tile-thumb-image--fade" : "tile-thumb-image"
        }
        decoding="async"
        loading="eager"
        onError={() => setError(true)}
        src={src}
      />
      <ThumbnailInteractionRing />
    </div>
  );
}
