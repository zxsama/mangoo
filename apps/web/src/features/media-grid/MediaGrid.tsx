import { useVirtualizer } from "@tanstack/react-virtual";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { MediaDrag } from "./mediaDrag";
import { InlineRenameInput, type InlineRenameSession } from "../file-ops/InlineRenameInput";
import { useLibraryDrag } from "../file-ops/LibraryDragProvider";
import type { CSSProperties } from "react";
import type { MediaRecord, ThumbnailResponse } from "@mangoo/core-client";
import { fileTypeLabel, formatByteSize } from "./fileFormat";
import { FileFormatArtwork, FileFormatBadge } from "./FileFormatArtwork";
import { ThumbnailFadeUnderlay, useThumbnailFade } from "./ThumbnailFadeUnderlay";
import {
  computeScrollAnchorCompensation,
  isGridScrolledDown,
  isStrictlyAboveViewport,
  pickViewportAnchorCandidate,
  resolveFolderToggleScrollTop
} from "./layoutAnchorStability.ts";
import { useThumbnailCardMotion } from "./thumbnailCardMotion";
import { VideoThumbnailHover } from "./VideoThumbnailHover";
import { stopVideoHover } from "./videoHoverModel";
import { AnimatedThumbnailPlayback } from "./AnimatedThumbnailPlayback";
import { isAnimatedThumbnailCandidate } from "./animatedThumbnailModel";
import { FolderLocationIcon } from "../library/FolderLocationIcon";
import { resolveFolderLocationScrollFrame } from "../library/folderLocationScroll";
import {
  resolveAnimatedLocateScrollPlan,
  resolveCenteredMediaScrollTop,
  resolvePhysicalLocateScrollTop
} from "./mediaGridLocateScroll";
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
  prefetchThumbnailBlob,
  readCachedOriginalFallbackObjectUrl,
  readCachedThumbnailObjectUrl,
  readDecodedImageDimensions,
  registerMediaCacheResetListener,
  requestOriginalPreviewBlob,
  requestThumbnailBlob,
  thumbnailObjectUrlCacheKey,
  type ThumbnailRequestPriority
} from "../../core/mediaResources";
import { folderCoverWindow } from "../../core/mediaWindow";
import { workbenchLayout } from "../../design/tokens";
import { normalizeWheelDelta } from "../../core/dampedMotion";
import { MOTION_EASE_OUT, MOTION_EASE_SHEET, prefersReducedMotion } from "../../core/motion";
import {
  readThumbnailWidth,
  resolveZoomFlipTransform,
  shouldReuseZoomGestureAnchor,
  stepThumbnailWidth,
  storeThumbnailWidth,
  ZOOM_GESTURE_LOCK_MS,
  type ZoomAnchorPoint,
  type ZoomGestureAnchor
} from "./gridZoom";
import {
  computeGridLabelBlockHeight,
  type LibraryGridPreferences
} from "./gridPreferences";
import {
  DEFAULT_FOLDER_COVER_STACKED,
  DEFAULT_FOLDER_LAYOUT_MODE,
  type FolderLayoutMode,
  type LibraryLayoutMode
} from "./layoutMode";
import {
  resolveMediaLocateVirtualIndex,
  resolveJustifiedMediaLocateTarget,
  type MediaGridLocateRequest
} from "../../app/mediaFocusWorkflow";
import {
  buildFolderWindowGeometry,
  buildLayoutGeometry,
  collectPlacementIndexesFromSegmentRange,
  collectScopedMediaInViewport,
  findDirectionalNeighborIndex,
  resolveFolderWindowCellSlot,
  resolveFolderWindowPlacement,
  resolveFolderWindowRowItems,
  resolveMediaAspectRatio,
  resolveScrollTopForPlacement,
  type FolderCoverLayoutPlacement,
  type FolderWindowEntry,
  type FolderWindowGeometry,
  type LayoutPlacement
} from "./layoutGeometry";
import {
  buildWindowedMediaGeometry,
  buildWindowedMediaVirtualizationPlan,
  resolveMediaGeometryStrategy,
  resolveWindowedMediaScrollCoordinates,
  stableWindowedAspectRatio,
  windowedPhysicalScrollTopForLogicalMediaScroll,
  WINDOWED_MEDIA_PHYSICAL_SPACER_LIMIT_PX,
  type WindowedMediaGeometry,
  type WindowedMediaPlacement
} from "./windowedMediaGeometry.ts";

const AHEAD_THUMBNAIL_ROW_COUNT = 4;
const VISIBLE_THUMBNAIL_REPOLL_MS = 350;
const AHEAD_THUMBNAIL_REPOLL_MS = 1000;
const VISIBLE_ORIGINAL_FALLBACK_DELAY_MS = 450;
// Share a bounded prefetch budget between the nearest rows above and below.
const AHEAD_PRIORITY_ITEM_LIMIT = 20;
const FAST_SCROLL_SETTLE_MS = 45;
const SCROLL_IDLE_SETTLE_MS = 140;
const FAST_SCROLL_WINDOW_INTERVAL_MS = 75;
const AHEAD_REQUEST_DELAY_MS = 25;
const FOLDER_FLIP_DURATION_MS = 200;
const FOLDER_SCROLL_COMPENSATION_MS = 80;
type TileThumbnailPriority = "selected" | "visible" | "ahead" | "deferred";
const SECTION_HEADER_HEIGHT = 32;
const CONTENT_HEADER_TOP_GAP = 24;
const CONTENT_SECTION_HEADER_HEIGHT = SECTION_HEADER_HEIGHT + CONTENT_HEADER_TOP_GAP;
const EMPTY_ROW_HEIGHT = 132;
const PROGRESSIVE_EXACT_LAYOUT_PAGE_SIZE = 96;
const MAX_MEASURED_DIMENSIONS_CACHE = 12_000;
const MEASURED_RATIO_CHANGE_EPSILON = 0.015;
const scrollPositionByKey = new Map<string, number>();
registerMediaCacheResetListener(() => {
  scrollPositionByKey.clear();
});

function isEphemeralScrollPositionKey(key: string | undefined): boolean {
  return Boolean(key && key.startsWith("search:"));
}

function saveScrollPosition(key: string | undefined, top: number): void {
  if (!key || isEphemeralScrollPositionKey(key)) return;
  scrollPositionByKey.set(key, top);
}
const EMPTY_MEDIA_ITEMS: MediaRecord[] = [];
const EMPTY_NUMBER_MAP = new Map<number, number>();

type MeasuredMediaDimensions = {
  signature: string;
  width: number;
  height: number;
  authoritative: boolean;
};

type OnMeasureMediaDimensions = (
  mediaId: number,
  signature: string,
  width: number,
  height: number,
  authoritative: boolean
) => void;

function numberMapsNearlyEqual(
  left: ReadonlyMap<number, number>,
  right: ReadonlyMap<number, number>
): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    const other = right.get(key);
    if (other === undefined || Math.abs(value - other) > 1e-4) {
      return false;
    }
  }
  return true;
}
type MediaGridCssVariables = CSSProperties & {
  "--library-tile-label-gap": string;
  "--library-tile-label-height": string;
  "--library-tile-label-line-height": string;
  "--subfolder-edge-shadow-alpha": string;
  "--subfolder-label-gap": string;
  "--subfolder-label-height": string;
  "--subfolder-label-line-height": string;
  "--subfolder-cover-height": string;
  "--subfolder-row-gap": string;
  "--subfolder-tile-gap": string;
};

function readLiveElementTranslateOffset(element: HTMLElement): { x: number; y: number } {
  const transform = window.getComputedStyle(element).transform;
  if (!transform || transform === "none") {
    return { x: 0, y: 0 };
  }
  const matrixMatch = transform.match(/^matrix\(([^)]+)\)$/);
  if (matrixMatch) {
    const values = matrixMatch[1].split(",").map((part) => Number.parseFloat(part.trim()));
    if (values.length === 6 && Number.isFinite(values[4]) && Number.isFinite(values[5])) {
      return { x: values[4], y: values[5] };
    }
  }
  const matrix3dMatch = transform.match(/^matrix3d\(([^)]+)\)$/);
  if (matrix3dMatch) {
    const values = matrix3dMatch[1].split(",").map((part) => Number.parseFloat(part.trim()));
    if (values.length === 16 && Number.isFinite(values[12]) && Number.isFinite(values[13])) {
      return { x: values[12], y: values[13] };
    }
  }
  return { x: 0, y: 0 };
}

function measureVirtualGridViewport(element: HTMLElement) {
  const style = window.getComputedStyle(element);
  const horizontalPadding =
    Number.parseFloat(style.paddingLeft || "0") + Number.parseFloat(style.paddingRight || "0");
  const verticalPadding =
    Number.parseFloat(style.paddingTop || "0") + Number.parseFloat(style.paddingBottom || "0");
  const horizontalBorder =
    Number.parseFloat(style.borderLeftWidth || "0") + Number.parseFloat(style.borderRightWidth || "0");
  const rect = element.getBoundingClientRect();
  const rectInnerWidth =
    rect.width > 0 ? Math.floor(rect.width - horizontalBorder) : element.clientWidth;
  const effectiveClientWidth =
    element.clientWidth > 0 ? Math.min(element.clientWidth, rectInnerWidth) : rectInnerWidth;

  return {
    height: Math.max(0, Math.floor(element.clientHeight - verticalPadding)),
    width: Math.max(0, Math.floor(effectiveClientWidth - horizontalPadding))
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

export interface MediaGridFolderSection {
  collapsed: boolean;
  entries?: readonly FolderWindowEntry[];
  itemCount: number;
  loading: boolean;
  header: ReactNode;
  getFolderKey?: (index: number) => string | number;
  isNewlyExpanded?: (index: number) => boolean;
  onVisibleFolderIndexesChange?: (indexes: number[]) => void;
  renderFolder: (index: number, placement: FolderCoverLayoutPlacement) => ReactNode;
  toggleAnchor?: { folderKey: string | number; token: number } | null;
}

export interface MediaGridFolderEnterTransition {
  key: string;
  token: number;
  source: "folder-cover" | "sidebar";
}

export type MediaGridViewTransitionPhase = "idle" | "exiting" | "waiting" | "entering";
export type MediaGridViewTransitionScope = "all" | "content";

export interface MediaGridViewTransition {
  phase: MediaGridViewTransitionPhase;
  scope?: MediaGridViewTransitionScope;
  source: "folder-cover" | "sidebar" | "view-switch";
  token: number;
  enteringFolderId?: number | null;
  onExitComplete?: (token: number) => void;
  onEnterComplete?: (token: number) => void;
}

interface MediaGridProps {
  hoverPlaybackEnabled?: boolean;
  previewCovered?: boolean;
  aheadRowCount?: number;
  contentHeader?: ReactNode;
  emptyContent?: ReactNode;
  folderCoverStacked?: boolean;
  folderEnterTransition?: MediaGridFolderEnterTransition | null;
  folderLayoutMode?: FolderLayoutMode;
  folderSection?: MediaGridFolderSection;
  gridPreferences: LibraryGridPreferences;
  inlineRename?: InlineRenameSession | null;
  items: MediaRecord[];
  layoutMode: LibraryLayoutMode;
  mediaSlots?: Map<number, MediaRecord>;
  totalCount?: number;
  selectedMediaId: number | null;
  locateRequest?: MediaGridLocateRequest | null;
  sidebarLayoutTransitionKey?: string;
  loading: boolean;
  loadingMore: boolean;
  onBackgroundClick?: () => void;
  onSelect: (mediaId: number) => void;
  onOpenPreview: (mediaId: number) => void;
  onLocateFolder: (folderId: number) => void;
  onLocateRequestSettled?: (requestId: string, ok: boolean) => void;
  onRequestMediaWindow?: (startIndex: number, endIndex: number) => void;
  onRequestThumbnailStates: (mediaIds: number[], priority: ThumbnailRequestPriority) => void;
  scrollPositionKey?: string;
  thumbnailStatesByMediaId: Record<number, ThumbnailResponse>;
  viewTransition?: MediaGridViewTransition | null;
  onContextMenu?: (event: { item: MediaRecord; x: number; y: number; shiftKey: boolean }) => void;
}

// Keep the throttled callback independent of the grid's layout and media snapshots.
function useViewportWindowRequest(
  fastScrolling: boolean,
  onRequestMediaWindow: MediaGridProps["onRequestMediaWindow"]
) {
  const lastWindowRequestAt = useRef(-Infinity);
  const pendingRangeRef = useRef<{ start: number; end: number } | null>(null);
  const trailingTimerRef = useRef<number | null>(null);
  const onRequestRef = useRef(onRequestMediaWindow);
  onRequestRef.current = onRequestMediaWindow;

  const flushPending = useCallback(() => {
    if (trailingTimerRef.current !== null) {
      window.clearTimeout(trailingTimerRef.current);
      trailingTimerRef.current = null;
    }
    const pending = pendingRangeRef.current;
    if (!pending) return;
    pendingRangeRef.current = null;
    lastWindowRequestAt.current = performance.now();
    onRequestRef.current?.(pending.start, pending.end);
  }, []);

  useEffect(() => {
    if (!fastScrolling) {
      flushPending();
    }
  }, [fastScrolling, flushPending]);

  useEffect(() => () => {
    if (trailingTimerRef.current !== null) {
      window.clearTimeout(trailingTimerRef.current);
      trailingTimerRef.current = null;
    }
  }, []);

  return useCallback((start: number, end: number) => {
    const now = performance.now();
    const elapsed = now - lastWindowRequestAt.current;
    if (fastScrolling && elapsed < FAST_SCROLL_WINDOW_INTERVAL_MS) {
      pendingRangeRef.current = { start, end };
      if (trailingTimerRef.current === null) {
        trailingTimerRef.current = window.setTimeout(
          flushPending,
          Math.max(10, FAST_SCROLL_WINDOW_INTERVAL_MS - elapsed)
        );
      }
      return;
    }
    if (trailingTimerRef.current !== null) {
      window.clearTimeout(trailingTimerRef.current);
      trailingTimerRef.current = null;
    }
    pendingRangeRef.current = null;
    lastWindowRequestAt.current = now;
    onRequestMediaWindow?.(start, end);
  }, [fastScrolling, flushPending, onRequestMediaWindow]);
}

export function MediaGrid({
  hoverPlaybackEnabled = true,
  previewCovered = false,
  aheadRowCount = AHEAD_THUMBNAIL_ROW_COUNT,
  contentHeader,
  emptyContent,
  folderCoverStacked = DEFAULT_FOLDER_COVER_STACKED,
  folderEnterTransition = null,
  folderLayoutMode = DEFAULT_FOLDER_LAYOUT_MODE,
  folderSection,
  gridPreferences,
  inlineRename = null,
  items,
  layoutMode,
  mediaSlots,
  totalCount,
  selectedMediaId,
  locateRequest,
  sidebarLayoutTransitionKey,
  loading,
  loadingMore,
  onBackgroundClick,
  onRequestMediaWindow,
  onRequestThumbnailStates,
  onOpenPreview,
  onLocateFolder,
  onLocateRequestSettled,
  onSelect,
  scrollPositionKey,
  thumbnailStatesByMediaId,
  viewTransition = null,
  onContextMenu
}: MediaGridProps) {
  const savedScrollTop = useMemo(
    () =>
      scrollPositionKey && !isEphemeralScrollPositionKey(scrollPositionKey)
        ? (scrollPositionByKey.get(scrollPositionKey) ?? 0)
        : 0,
    [scrollPositionKey]
  );
  const parentRef = useRef<HTMLDivElement | null>(null);
  const liveScrollTopRef = useRef(savedScrollTop);
  const folderScrollCompensatingUntilRef = useRef(0);
  const folderFlipAnimationsRef = useRef<Animation[]>([]);
  const folderAnimatingTimerRef = useRef<number | undefined>(undefined);
  const lastSeenFolderToggleTokenRef = useRef<number | null>(null);
  const pendingFolderToggleAnchorRef = useRef<{
    folderKey: string;
    token: number;
  } | null>(null);
  const prevFolderLayoutRef = useRef<{
    scrollPositionKey: string | undefined;
    viewportWidth: number;
    thumbnailWidth: number;
    layoutMode: LibraryLayoutMode;
    folderLayoutMode: FolderLayoutMode;
    folderCoverStacked: boolean;
    gap: number;
    folderLayoutKey: string;
    folderWindow: FolderWindowGeometry;
    folderGridOffset: number;
    contentHeaderOffset: number;
    mediaOffset: number;
    effectiveMediaRenderOffset: number;
    indexByFolderKey: Map<string, number>;
    collapsed: boolean;
  } | null>(null);
  const zoomBeforeRectsRef = useRef<Map<string, DOMRect> | null>(null);
  const zoomCellAnimationsRef = useRef<Animation[]>([]);
  const zoomSettleTimerRef = useRef<number | undefined>(undefined);
  const zoomCompensatingUntilRef = useRef(0);
  const zoomGestureAnchorRef = useRef<ZoomGestureAnchor | null>(null);
  const viewSwitchAnimRef = useRef<Animation | null>(null);
  const enteringCardAnimRef = useRef<Animation | null>(null);
  const viewEnterTileAnimsRef = useRef<Animation[]>([]);
  const outgoingViewTilePosRef = useRef<{
    media: Map<string, { x: number; y: number }>;
    folders: Map<string, { x: number; y: number }>;
  } | null>(null);
  const viewTransitionTimerRef = useRef<number | undefined>(undefined);
  const activeViewExitTokenRef = useRef<number | null>(null);
  const activeViewEnterTokenRef = useRef<number | null>(null);
  const previousViewSwitchKeyRef = useRef<string | undefined>(scrollPositionKey);
  const lastFolderEnterTokenRef = useRef<number | null>(folderEnterTransition?.token ?? null);
  const lastPlayedEnterKeyRef = useRef<string | undefined>(
    folderEnterTransition?.key ?? scrollPositionKey
  );
  const pendingViewEnterRef = useRef<{
    scrollKey: string | undefined;
    transitionKey: string | undefined;
    source: "folder-cover" | "sidebar" | "view-switch";
  } | null>(null);
  const cardMotionRef = useThumbnailCardMotion(parentRef, { disabled: previewCovered, layoutMode });
  const previousMediaOffsetRef = useRef(0);
  const scrollPersistenceUnlockedRef = useRef(false);
  const restoringScrollRef = useRef(false);
  const animatingLocateScrollRef = useRef(false);
  const compensatingScrollRef = useRef(false);
  const compensatingScrollClearFrameRef = useRef(0);
  const anchorRebaseFrameRef = useRef(0);
  const isScrollingRef = useRef(false);
  const isViewportResizingRef = useRef(false);
  const userScrollInputActiveRef = useRef(false);
  const markViewportResizingRef = useRef<(settleMs?: number) => void>(() => {});
  const pinnedResizeAnchorRef = useRef<{
    scrollPositionKey: string | undefined;
    layoutMode: LibraryLayoutMode;
    thumbnailWidth: number;
    windowedMedia: boolean;
    anchorIndex: number | null;
    anchorTop: number;
    anchorViewportOffset: number;
    mediaOffset: number;
    scrollTop: number;
  } | null>(null);
  const sidebarRoundTripRef = useRef<{
    returnKey: string;
    scrollPositionKey: string | undefined;
    layoutMode: LibraryLayoutMode;
    thumbnailWidth: number;
    windowedMedia: boolean;
    viewportWidth: number;
    scrollTop: number;
    anchor: {
      anchorIndex: number | null;
      anchorTop: number;
      anchorViewportOffset: number;
      mediaOffset: number;
      scrollTop: number;
    } | null;
  } | null>(null);
  const sidebarRoundTripMatchedRef = useRef(false);
  const aboveViewportDimensionsPendingRef = useRef(false);
  const lastFrozenScrollTopRef = useRef<number | null>(null);
  const refreshGeometryScrollAnchorRef = useRef<() => void>(() => {});
  const scheduleMeasuredDimensionsFlushRef = useRef<() => void>(() => {});
  const previousPreviewCoveredRef = useRef(previewCovered);
  const lastRestoredScrollKeyRef = useRef<string | undefined>(undefined);
  const lastCenteredLayoutTransitionKeyRef = useRef(sidebarLayoutTransitionKey);
  const lastSettledLocateRequestRef = useRef<string | null>(null);
  const [viewportSize, setViewportSize] = useState({ height: 0, width: 0 });
  const [scrollTop, setScrollTop] = useState(savedScrollTop);
  const pendingScrollKeyReset = lastRestoredScrollKeyRef.current !== scrollPositionKey;
  const effectiveScrollTop = pendingScrollKeyReset ? savedScrollTop : scrollTop;
  const [fastScrolling, setFastScrolling] = useState(false);
  const [visibilityRecoveryToken, setVisibilityRecoveryToken] = useState(0);
  const [layoutAnimateReady, setLayoutAnimateReady] = useState(false);
  const [thumbnailWidth, setThumbnailWidth] = useState(readThumbnailWidth);
  const lastZoom = useRef(thumbnailWidth);
  const tileMinWidth = Math.min(thumbnailWidth, viewportSize.width || thumbnailWidth);
  const listScale = Math.min(thumbnailWidth / workbenchLayout.tileMinWidth, Math.max(0.55, (viewportSize.width - 120) / 108));
  const zoomAnchor = useRef<ZoomAnchorPoint | null>(null);

  const cancelZoomCellAnimations = useCallback(() => {
    for (const anim of zoomCellAnimationsRef.current) {
      try {
        anim.cancel();
      } catch {
        // Ignore already-finished animation cancellation errors.
      }
    }
    zoomCellAnimationsRef.current = [];
  }, []);

  const applyCompensatingScrollTop = useCallback((element: HTMLDivElement, nextTop: number): number => {
    const before = element.scrollTop;
    element.scrollTop = nextTop;
    const applied = element.scrollTop;
    if (compensatingScrollClearFrameRef.current !== 0) {
      window.cancelAnimationFrame(compensatingScrollClearFrameRef.current);
      compensatingScrollClearFrameRef.current = 0;
    }
    if (Math.abs(applied - before) >= 0.5) {
      compensatingScrollRef.current = true;
      compensatingScrollClearFrameRef.current = window.requestAnimationFrame(() => {
        compensatingScrollClearFrameRef.current = 0;
        compensatingScrollRef.current = false;
      });
    } else {
      compensatingScrollRef.current = false;
    }
    return applied;
  }, []);

  useEffect(() => () => {
    if (compensatingScrollClearFrameRef.current !== 0) {
      window.cancelAnimationFrame(compensatingScrollClearFrameRef.current);
      compensatingScrollClearFrameRef.current = 0;
    }
  }, []);

  const cancelFolderFlipAnimations = useCallback((clearAnimatingFlag = true) => {
    for (const anim of folderFlipAnimationsRef.current) {
      try {
        anim.cancel();
      } catch {
        // Ignore already-finished animation cancellation errors.
      }
    }
    folderFlipAnimationsRef.current = [];
    if (folderAnimatingTimerRef.current !== undefined) {
      window.clearTimeout(folderAnimatingTimerRef.current);
      folderAnimatingTimerRef.current = undefined;
    }
    if (clearAnimatingFlag && parentRef.current) {
      delete parentRef.current.dataset.folderAnimating;
    }
  }, []);

  useEffect(() => {
    const element = parentRef.current;
    if (!element) return;
    let distance = 0;
    let last = -Infinity;
    let frame = 0;
    const resolveNearestCell = (clientX: number, clientY: number): HTMLElement | null => {
      const cells = element.querySelectorAll<HTMLElement>("[data-zoom-index]");
      let best: HTMLElement | null = null;
      let bestDistance = Number.POSITIVE_INFINITY;
      for (const candidate of cells) {
        const rect = candidate.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const clampedX = Math.max(rect.left, Math.min(rect.right, clientX));
        const clampedY = Math.max(rect.top, Math.min(rect.bottom, clientY));
        const d = Math.hypot(clientX - clampedX, clientY - clampedY);
        if (d < bestDistance) {
          bestDistance = d;
          best = candidate;
        }
      }
      return best;
    };
    const onWheel = (event: WheelEvent) => {
      if (event.defaultPrevented || !event.ctrlKey || !event.deltaY) return;
      event.preventDefault();
      const delta = normalizeWheelDelta(event.deltaY, event.deltaMode);
      if (event.timeStamp - last > 180 || Math.sign(delta) !== Math.sign(distance)) distance = 0;
      last = event.timeStamp;
      distance += delta;
      if (Math.abs(distance) < 48 || frame) return;

      const now = performance.now();
      let lockedAnchor: ZoomAnchorPoint | null = null;
      if (shouldReuseZoomGestureAnchor(zoomGestureAnchorRef.current, event.clientX, event.clientY, now)) {
        zoomGestureAnchorRef.current.expiresAt = now + ZOOM_GESTURE_LOCK_MS;
        lockedAnchor = {
          folder: zoomGestureAnchorRef.current.folder,
          index: zoomGestureAnchorRef.current.index,
          ratio: zoomGestureAnchorRef.current.ratio,
          y: zoomGestureAnchorRef.current.y
        };
      } else {
        const directCell = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-zoom-index]") : null;
        const cell = directCell ?? resolveNearestCell(event.clientX, event.clientY);
        const bounds = cell?.getBoundingClientRect();
        const containerTop = element.getBoundingClientRect().top;
        if (cell && bounds?.height) {
          const anchorPoint: ZoomAnchorPoint = {
            folder: cell.classList.contains("folder-gridcell"),
            index: Number(cell.dataset.zoomIndex),
            ratio: Math.min(1, Math.max(0, (event.clientY - bounds.top) / bounds.height)),
            y: event.clientY - containerTop
          };
          zoomGestureAnchorRef.current = {
            ...anchorPoint,
            clientX: event.clientX,
            clientY: event.clientY,
            expiresAt: now + ZOOM_GESTURE_LOCK_MS
          };
          lockedAnchor = anchorPoint;
        }
      }

      frame = window.requestAnimationFrame(() => {
        frame = 0;
        const direction = distance < 0 ? 1 : -1;
        distance = 0;
        const nextWidth = stepThumbnailWidth(
          lastZoom.current,
          direction,
          layoutMode,
          viewportSize.width,
          gridPreferences.tileGap
        );
        if (nextWidth === lastZoom.current) return;

        // Snapshot each visible cell's current on-screen rect before cancelling
        // any in-flight zoom animation so rapid continuous zooming stays seamless.
        const beforeRects = new Map<string, DOMRect>();
        const viewportRect = element.getBoundingClientRect();
        const renderedCells = element.querySelectorAll<HTMLElement>("[data-zoom-index], [data-zoom-part]");
        for (const renderedCell of renderedCells) {
          const rect = renderedCell.getBoundingClientRect();
          if (rect.bottom < viewportRect.top - 160 || rect.top > viewportRect.bottom + 160) continue;
          const key = renderedCell.dataset.zoomPart
            ? `p:${renderedCell.dataset.zoomPart}`
            : `${renderedCell.classList.contains("folder-gridcell") ? "f" : "m"}:${renderedCell.dataset.zoomIndex}`;
          beforeRects.set(key, rect);
        }
        cancelZoomCellAnimations();
        cancelFolderFlipAnimations();
        zoomBeforeRectsRef.current = beforeRects;
        zoomCompensatingUntilRef.current = performance.now() + 260;
        element.dataset.zooming = "true";
        if (zoomSettleTimerRef.current !== undefined) {
          window.clearTimeout(zoomSettleTimerRef.current);
        }
        zoomSettleTimerRef.current = window.setTimeout(() => {
          zoomSettleTimerRef.current = undefined;
          delete element.dataset.zooming;
        }, 280);

        isScrollingRef.current = false;
        delete element.dataset.scrolling;
        zoomAnchor.current = lockedAnchor;
        setThumbnailWidth(nextWidth);
      });
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      element.removeEventListener("wheel", onWheel);
      window.cancelAnimationFrame(frame);
    };
  }, [cancelFolderFlipAnimations, cancelZoomCellAnimations, gridPreferences.tileGap, layoutMode, viewportSize.width]);

  useEffect(() => {
    const element = parentRef.current;
    if (!element) return;

    scrollPersistenceUnlockedRef.current = false;
    const initialMeasured = measureVirtualGridViewport(element);
    let lastObservedWidth = initialMeasured.width;
    let lastObservedHeight = initialMeasured.height;
    let resizeSettleTimer: number | undefined;
    let resizingUntil = 0;
    let shellResizingHeld = false;
    const finishResizing = () => {
      resizeSettleTimer = undefined;
      if (shellResizingHeld) {
        return;
      }
      const remainingMs = resizingUntil - performance.now();
      if (remainingMs > 4) {
        resizeSettleTimer = window.setTimeout(finishResizing, Math.ceil(remainingMs));
        return;
      }
      resizingUntil = 0;
      isViewportResizingRef.current = false;
      userScrollInputActiveRef.current = false;
      pinnedResizeAnchorRef.current = null;
      if (sidebarRoundTripMatchedRef.current) {
        sidebarRoundTripRef.current = null;
        sidebarRoundTripMatchedRef.current = false;
      }
      delete element.dataset.resizing;
      refreshGeometryScrollAnchorRef.current();
      if (measuredFlushPendingRef.current) {
        scheduleMeasuredDimensionsFlushRef.current();
      }
    };
    const markResizing = (settleMs = 160) => {
      if (!isViewportResizingRef.current) {
        isViewportResizingRef.current = true;
        userScrollInputActiveRef.current = false;
        const currentAnchor = geometryScrollAnchorRef.current;
        if (currentAnchor && !pinnedResizeAnchorRef.current) {
          pinnedResizeAnchorRef.current = {
            scrollPositionKey: currentAnchor.scrollPositionKey,
            layoutMode: currentAnchor.layoutMode,
            thumbnailWidth: currentAnchor.thumbnailWidth,
            windowedMedia: currentAnchor.windowedMedia,
            anchorIndex: currentAnchor.anchorIndex,
            anchorTop: currentAnchor.anchorTop,
            anchorViewportOffset: currentAnchor.anchorViewportOffset,
            mediaOffset: currentAnchor.mediaOffset,
            scrollTop: element.scrollTop
          };
        }
      }
      element.dataset.resizing = "true";
      resizingUntil = Math.max(resizingUntil, performance.now() + settleMs);
      if (shellResizingHeld) {
        if (resizeSettleTimer !== undefined) {
          window.clearTimeout(resizeSettleTimer);
          resizeSettleTimer = undefined;
        }
        return;
      }
      if (resizeSettleTimer !== undefined) {
        window.clearTimeout(resizeSettleTimer);
      }
      resizeSettleTimer = window.setTimeout(
        finishResizing,
        Math.max(16, Math.ceil(resizingUntil - performance.now()))
      );
    };
    markViewportResizingRef.current = markResizing;
    const handleShellResizeState = (event: Event) => {
      const detail = (event as CustomEvent<{ resizing?: boolean }>).detail;
      if (detail?.resizing) {
        shellResizingHeld = true;
        markResizing(600);
      } else {
        shellResizingHeld = false;
        resizingUntil = performance.now() + 160;
        markResizing(160);
      }
    };
    const updateViewportSize = () => {
      const next = measureVirtualGridViewport(element);
      if (next.width !== lastObservedWidth || next.height !== lastObservedHeight) {
        lastObservedWidth = next.width;
        lastObservedHeight = next.height;
        markResizing(160);
      }
      setViewportSize(next);
    };
    const observer = new ResizeObserver(updateViewportSize);
    observer.observe(element);
    window.addEventListener("mangoo:shell-resize-state", handleShellResizeState);

    const unlockScrollPersistence = (event?: Event) => {
      scrollPersistenceUnlockedRef.current = true;
      if (!(event instanceof WheelEvent && event.ctrlKey)) {
        zoomCompensatingUntilRef.current = 0;
        userScrollInputActiveRef.current = true;
        sidebarRoundTripRef.current = null;
        sidebarRoundTripMatchedRef.current = false;
        pinnedResizeAnchorRef.current = null;
        if (
          event instanceof WheelEvent ||
          (event instanceof KeyboardEvent &&
            (event.key === "ArrowUp" ||
              event.key === "ArrowDown" ||
              event.key === "PageUp" ||
              event.key === "PageDown" ||
              event.key === "Home" ||
              event.key === "End" ||
              event.key === " "))
        ) {
          folderScrollCompensatingUntilRef.current = 0;
          pendingFolderToggleAnchorRef.current = null;
        }
      }
    };
    let previousTop = element.scrollTop;
    let previousTime = -Infinity;
    let settleTimer: number | undefined;
    let scrollIdleTimer: number | undefined;
    let scrollFrame = 0;
    let pendingScrollTop = element.scrollTop;
    setFastScrolling(false);
    isScrollingRef.current = false;
    delete element.dataset.scrolling;
    const updateScrollTop = () => {
      const nextScrollTop = element.scrollTop;
      liveScrollTopRef.current = nextScrollTop;
      if (compensatingScrollRef.current) {
        compensatingScrollRef.current = false;
        if (compensatingScrollClearFrameRef.current !== 0) {
          window.cancelAnimationFrame(compensatingScrollClearFrameRef.current);
          compensatingScrollClearFrameRef.current = 0;
        }
        previousTop = nextScrollTop;
        previousTime = performance.now();
        pendingScrollTop = nextScrollTop;
        if (!scrollFrame) {
          scrollFrame = window.requestAnimationFrame(() => {
            scrollFrame = 0;
            setScrollTop(pendingScrollTop);
          });
        }
        return;
      }
      if (isViewportResizingRef.current && !userScrollInputActiveRef.current) {
        previousTop = nextScrollTop;
        previousTime = performance.now();
        pendingScrollTop = nextScrollTop;
        if (!scrollFrame) {
          scrollFrame = window.requestAnimationFrame(() => {
            scrollFrame = 0;
            setScrollTop(pendingScrollTop);
          });
        }
        return;
      }
      const nowForCompensation = performance.now();
      if (
        nowForCompensation < zoomCompensatingUntilRef.current ||
        nowForCompensation < folderScrollCompensatingUntilRef.current
      ) {
        previousTop = nextScrollTop;
        previousTime = nowForCompensation;
        pendingScrollTop = nextScrollTop;
        if (!scrollFrame) {
          scrollFrame = window.requestAnimationFrame(() => {
            scrollFrame = 0;
            setScrollTop(pendingScrollTop);
          });
        }
        if (!restoringScrollRef.current) {
          saveScrollPosition(scrollPositionKey, nextScrollTop);
        }
        return;
      }
      if (zoomCellAnimationsRef.current.length > 0) {
        cancelZoomCellAnimations();
      }
      zoomGestureAnchorRef.current = null;
      const now = performance.now();
      const elapsed = now - previousTime;
      const distance = Math.abs(nextScrollTop - previousTop);
      if (distance > 0.5 && !restoringScrollRef.current && !animatingLocateScrollRef.current) {
        pendingFolderToggleAnchorRef.current = null;
      }
      previousTime = now;
      previousTop = nextScrollTop;
      if (!restoringScrollRef.current && !animatingLocateScrollRef.current) {
        isScrollingRef.current = true;
        if (element.dataset.scrolling !== "true") {
          element.dataset.scrolling = "true";
        }
        window.clearTimeout(scrollIdleTimer);
        scrollIdleTimer = window.setTimeout(() => {
          isScrollingRef.current = false;
          delete element.dataset.scrolling;
          refreshGeometryScrollAnchorRef.current();
          const scrolledUpTowardFrozen =
            aboveViewportDimensionsPendingRef.current &&
            (lastFrozenScrollTopRef.current === null ||
              element.scrollTop < lastFrozenScrollTopRef.current - 20 ||
              !isGridScrolledDown(element.scrollTop, latestGeometryRef.current?.mediaOffset ?? 0));
          if (measuredFlushPendingRef.current || scrolledUpTowardFrozen) {
            if (scrolledUpTowardFrozen) {
              aboveViewportDimensionsPendingRef.current = false;
              lastFrozenScrollTopRef.current = null;
            }
            scheduleMeasuredDimensionsFlushRef.current();
          }
        }, SCROLL_IDLE_SETTLE_MS);
      }
      if (
        !restoringScrollRef.current &&
        !animatingLocateScrollRef.current &&
        elapsed < FAST_SCROLL_SETTLE_MS &&
        distance > Math.max(16, element.clientHeight * elapsed / 400)
      ) {
        setFastScrolling(true);
        window.clearTimeout(settleTimer);
        settleTimer = window.setTimeout(() => setFastScrolling(false), FAST_SCROLL_SETTLE_MS);
      }
      pendingScrollTop = nextScrollTop;
      if (!scrollFrame) {
        scrollFrame = window.requestAnimationFrame(() => {
          scrollFrame = 0;
          setScrollTop(pendingScrollTop);
        });
      }
      if (!restoringScrollRef.current) {
        scrollPersistenceUnlockedRef.current = true;
      }
      if (!restoringScrollRef.current) {
        saveScrollPosition(scrollPositionKey, nextScrollTop);
      }
    };

    element.addEventListener("scroll", updateScrollTop, { passive: true });
    element.addEventListener("wheel", unlockScrollPersistence, { passive: true });
    element.addEventListener("pointerdown", unlockScrollPersistence, { passive: true });
    element.addEventListener("keydown", unlockScrollPersistence);
    updateViewportSize();
    liveScrollTopRef.current = savedScrollTop;
    setScrollTop(savedScrollTop);
    saveScrollPosition(scrollPositionKey, savedScrollTop);

    return () => {
      window.clearTimeout(settleTimer);
      window.clearTimeout(scrollIdleTimer);
      isScrollingRef.current = false;
      delete element.dataset.scrolling;
      if (scrollFrame) window.cancelAnimationFrame(scrollFrame);
      element.removeEventListener("scroll", updateScrollTop);
      element.removeEventListener("wheel", unlockScrollPersistence);
      element.removeEventListener("pointerdown", unlockScrollPersistence);
      element.removeEventListener("keydown", unlockScrollPersistence);
      window.removeEventListener("mangoo:shell-resize-state", handleShellResizeState);
      isViewportResizingRef.current = false;
      userScrollInputActiveRef.current = false;
      pinnedResizeAnchorRef.current = null;
      markViewportResizingRef.current = () => {};
      if (resizeSettleTimer !== undefined) {
        window.clearTimeout(resizeSettleTimer);
      }
      delete element.dataset.resizing;
      observer.disconnect();
    };
  }, [savedScrollTop, scrollPositionKey]);

  const mediaItemCount = Math.max(items.length, totalCount ?? items.length);
  const labelBlockHeight = computeGridLabelBlockHeight(gridPreferences);
  const estimatedJustifiedColumns = Math.max(
    1,
    Math.floor(
      (Math.max(viewportSize.width, 320) + gridPreferences.tileGap) /
        (Math.max(tileMinWidth, 80) + gridPreferences.tileGap)
    )
  );
  const estimatedJustifiedTileWidth = Math.max(
    tileMinWidth,
    (Math.max(viewportSize.width, 320) -
      gridPreferences.tileGap * Math.max(0, estimatedJustifiedColumns - 1)) /
      estimatedJustifiedColumns
  );
  const estimatedJustifiedHeight =
    Math.ceil(mediaItemCount / estimatedJustifiedColumns) *
    (estimatedJustifiedTileWidth * 1.15 + labelBlockHeight + gridPreferences.tileGap);
  const { justifiedFullTotal, windowedMedia } = resolveMediaGeometryStrategy({
    hasMediaSlots: mediaSlots !== undefined,
    itemCount: mediaItemCount,
    layoutMode,
    loadedItemCount: items.length,
    estimatedJustifiedHeight
  });
  const folderWindow = useMemo(
    () =>
      buildFolderWindowGeometry({
        count: folderSection && !folderSection.collapsed ? folderSection.itemCount : 0,
        entries: folderSection && !folderSection.collapsed ? folderSection.entries : undefined,
        folderCoverStacked,
        folderLayoutMode,
        gap: gridPreferences.tileGap,
        labelHeight: 0,
        tileMinWidth,
        viewportWidth: viewportSize.width
      }),
    [
      folderCoverStacked,
      folderLayoutMode,
      folderSection?.collapsed,
      folderSection?.entries,
      folderSection?.itemCount,
      tileMinWidth,
      gridPreferences.tileGap,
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

  const measuredDimensionsRef = useRef<Map<number, MeasuredMediaDimensions>>(new Map());
  const resolvedRatioByIdRef = useRef<Map<number, number>>(new Map());
  const latestGeometryRef = useRef<{
    contextKey: string;
    mediaOffset: number;
    windowedMedia: boolean;
    justifiedFullTotal: boolean;
    mediaWindow: WindowedMediaGeometry;
    layout: ReturnType<typeof buildLayoutGeometry>;
    slotIndexById: Map<number, number>;
    layoutItemIndexById: Map<number, number>;
  } | null>(null);
  const fastScrollingRef = useRef(fastScrolling);
  fastScrollingRef.current = fastScrolling;
  const layoutModeRef = useRef(layoutMode);
  layoutModeRef.current = layoutMode;
  const [measuredDimensionsVersion, setMeasuredDimensionsVersion] = useState(0);
  const measuredFlushFrameRef = useRef(0);
  const measuredFlushPendingRef = useRef(false);

  const scheduleMeasuredDimensionsFlush = useCallback(() => {
    if (fastScrollingRef.current || isScrollingRef.current || isViewportResizingRef.current) {
      measuredFlushPendingRef.current = true;
      return;
    }
    if (measuredFlushFrameRef.current !== 0) {
      return;
    }
    measuredFlushFrameRef.current = window.requestAnimationFrame(() => {
      measuredFlushFrameRef.current = 0;
      measuredFlushPendingRef.current = false;
      setMeasuredDimensionsVersion((version) => version + 1);
    });
  }, []);
  scheduleMeasuredDimensionsFlushRef.current = scheduleMeasuredDimensionsFlush;

  useEffect(() => {
    if (!fastScrolling && measuredFlushPendingRef.current) {
      scheduleMeasuredDimensionsFlush();
    }
  }, [fastScrolling, scheduleMeasuredDimensionsFlush]);

  useEffect(() => () => {
    if (measuredFlushFrameRef.current !== 0) {
      window.cancelAnimationFrame(measuredFlushFrameRef.current);
      measuredFlushFrameRef.current = 0;
    }
    if (anchorRebaseFrameRef.current !== 0) {
      window.cancelAnimationFrame(anchorRebaseFrameRef.current);
      anchorRebaseFrameRef.current = 0;
    }
  }, []);

  const handleMeasureMediaDimensions = useCallback<OnMeasureMediaDimensions>(
    (mediaId, signature, width, height, authoritative) => {
      if (
        !Number.isFinite(width) ||
        !Number.isFinite(height) ||
        width <= 0 ||
        height <= 0
      ) {
        return;
      }
      const cache = measuredDimensionsRef.current;
      const existing = cache.get(mediaId);
      const nextRatio = width / height;
      if (existing && existing.signature === signature) {
        if (existing.authoritative && !authoritative) {
          return;
        }
        const existingRatio = existing.width / existing.height;
        if (
          existing.authoritative === authoritative &&
          Math.abs(nextRatio - existingRatio) / Math.max(existingRatio, 0.01) <
            MEASURED_RATIO_CHANGE_EPSILON
        ) {
          return;
        }
      }
      cache.delete(mediaId);
      cache.set(mediaId, { signature, width, height, authoritative });
      if (cache.size > MAX_MEASURED_DIMENSIONS_CACHE) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) {
          cache.delete(oldestKey);
        }
      }
      const currentLayoutMode = layoutModeRef.current;
      if (currentLayoutMode !== "adaptive" && currentLayoutMode !== "waterfall") {
        return;
      }
      const currentResolved = resolvedRatioByIdRef.current.get(mediaId);
      if (currentResolved !== undefined) {
        const clampedCandidate =
          resolveMediaAspectRatio(
            undefined,
            undefined,
            currentLayoutMode,
            { width, height, authoritative: true }
          ) ?? nextRatio;
        if (
          Math.abs(clampedCandidate - currentResolved) / Math.max(currentResolved, 0.01) <
          MEASURED_RATIO_CHANGE_EPSILON
        ) {
          return;
        }
      }
      const element = parentRef.current;
      const geometrySnapshot = latestGeometryRef.current;
      if (element && geometrySnapshot && isGridScrolledDown(element.scrollTop, geometrySnapshot.mediaOffset)) {
        const placementIndex =
          geometrySnapshot.windowedMedia || geometrySnapshot.justifiedFullTotal
            ? geometrySnapshot.slotIndexById.get(mediaId)
            : geometrySnapshot.layoutItemIndexById.get(mediaId);
        const placement =
          placementIndex === undefined
            ? undefined
            : geometrySnapshot.windowedMedia
              ? geometrySnapshot.mediaWindow.resolvePlacement(placementIndex)
              : geometrySnapshot.layout.placements[placementIndex];
        if (placement) {
          const currentLogical = geometrySnapshot.windowedMedia
            ? resolveWindowedMediaScrollCoordinates({
                geometry: geometrySnapshot.mediaWindow,
                mediaOffset: geometrySnapshot.mediaOffset,
                scrollTop: element.scrollTop,
                viewportHeight: element.clientHeight
              }).logicalMediaScrollTop
            : Math.max(0, element.scrollTop - geometrySnapshot.mediaOffset);
          if (
            isStrictlyAboveViewport({
              placementBottom: placement.top + placement.frameHeight,
              logicalScrollTop: currentLogical,
              scrolledDown: true
            })
          ) {
            aboveViewportDimensionsPendingRef.current = true;
            lastFrozenScrollTopRef.current =
              lastFrozenScrollTopRef.current === null
                ? element.scrollTop
                : Math.min(lastFrozenScrollTopRef.current, element.scrollTop);
            return;
          }
        }
      }
      scheduleMeasuredDimensionsFlush();
    },
    [scheduleMeasuredDimensionsFlush]
  );

  const aspectRatioCacheRef = useRef<{
    byMediaId: Map<number, number>;
    bySlotIndex: Map<number, number>;
  }>({
    byMediaId: EMPTY_NUMBER_MAP,
    bySlotIndex: EMPTY_NUMBER_MAP
  });
  const aspectContextKey = `${scrollPositionKey ?? ""}::${layoutMode}::${thumbnailWidth}`;
  const aspectRatioState = useMemo(() => {
    if (layoutMode !== "adaptive" && layoutMode !== "waterfall") {
      resolvedRatioByIdRef.current = EMPTY_NUMBER_MAP;
      if (aspectRatioCacheRef.current.byMediaId.size > 0 || aspectRatioCacheRef.current.bySlotIndex.size > 0) {
        aspectRatioCacheRef.current = {
          byMediaId: EMPTY_NUMBER_MAP,
          bySlotIndex: EMPTY_NUMBER_MAP
        };
      }
      return aspectRatioCacheRef.current;
    }

    const measuredCache = measuredDimensionsRef.current;
    const previous = aspectRatioCacheRef.current;
    const nextByMediaId = new Map<number, number>();
    const nextBySlotIndex = new Map<number, number>();

    const element = parentRef.current;
    const geometrySnapshot = latestGeometryRef.current;
    const freezeAboveViewport = Boolean(
      element &&
        geometrySnapshot &&
        geometrySnapshot.contextKey === aspectContextKey &&
        isGridScrolledDown(element.scrollTop, geometrySnapshot.mediaOffset)
    );
    if (!freezeAboveViewport) {
      aboveViewportDimensionsPendingRef.current = false;
      lastFrozenScrollTopRef.current = null;
    }
    const currentLogicalForFreeze =
      freezeAboveViewport && element && geometrySnapshot
        ? geometrySnapshot.windowedMedia
          ? resolveWindowedMediaScrollCoordinates({
              geometry: geometrySnapshot.mediaWindow,
              mediaOffset: geometrySnapshot.mediaOffset,
              scrollTop: element.scrollTop,
              viewportHeight: element.clientHeight
            }).logicalMediaScrollTop
          : Math.max(0, element.scrollTop - geometrySnapshot.mediaOffset)
        : 0;

    const isPlacementStrictlyAbove = (placementIndex: number): boolean => {
      if (!freezeAboveViewport || !geometrySnapshot) return false;
      const placement = geometrySnapshot.windowedMedia
        ? geometrySnapshot.mediaWindow.resolvePlacement(placementIndex)
        : geometrySnapshot.layout.placements[placementIndex];
      if (!placement) return false;
      return isStrictlyAboveViewport({
        placementBottom: placement.top + placement.frameHeight,
        logicalScrollTop: currentLogicalForFreeze,
        scrolledDown: true
      });
    };

    const resolveRatioForItem = (item: MediaRecord): number | null => {
      const thumb = thumbnailStatesByMediaId[item.id];
      const signature = mediaThumbnailContentSignature(item);
      const cachedMeasured = measuredCache.get(item.id);
      let measured: MeasuredMediaDimensions | null =
        cachedMeasured && cachedMeasured.signature === signature ? cachedMeasured : null;

      if (
        !measured &&
        (Boolean(item.customThumbnailVersion) ||
          !(item.width && item.width > 0 && item.height && item.height > 0))
      ) {
        const thumbUrl = readCachedThumbnailObjectUrl(
          thumbnailObjectUrlCacheKey(item.id, signature, null)
        );
        const decodedFromThumb = thumbUrl ? readDecodedImageDimensions(thumbUrl) : null;
        if (decodedFromThumb) {
          measured = {
            signature,
            width: decodedFromThumb.width,
            height: decodedFromThumb.height,
            authoritative: true
          };
        } else {
          const fallbackUrl = readCachedOriginalFallbackObjectUrl(
            captureOriginalFallbackObjectUrlToken(item)
          );
          const decodedFromFallback = fallbackUrl ? readDecodedImageDimensions(fallbackUrl) : null;
          if (decodedFromFallback) {
            measured = {
              signature,
              width: decodedFromFallback.width,
              height: decodedFromFallback.height,
              authoritative: true
            };
          }
        }
      }

      return resolveMediaAspectRatio(item, thumb, layoutMode, measured);
    };

    const commitItemRatio = (slotIndex: number, item: MediaRecord) => {
      if (isPlacementStrictlyAbove(slotIndex)) {
        const previousRatio = previous.bySlotIndex.get(slotIndex) ?? previous.byMediaId.get(item.id);
        if (previousRatio !== undefined) {
          nextBySlotIndex.set(slotIndex, previousRatio);
          nextByMediaId.set(item.id, previousRatio);
        }
        const latestRatio = resolveRatioForItem(item);
        if (
          latestRatio !== null &&
          (previousRatio === undefined ||
            Math.abs(latestRatio - previousRatio) / Math.max(previousRatio, 0.01) >=
              MEASURED_RATIO_CHANGE_EPSILON)
        ) {
          aboveViewportDimensionsPendingRef.current = true;
          if (element) {
            lastFrozenScrollTopRef.current =
              lastFrozenScrollTopRef.current === null
                ? element.scrollTop
                : Math.min(lastFrozenScrollTopRef.current, element.scrollTop);
          }
        }
        return;
      }
      const ratio = resolveRatioForItem(item);
      if (ratio !== null) {
        nextBySlotIndex.set(slotIndex, ratio);
        nextByMediaId.set(item.id, ratio);
      }
    };

    if (mediaSlots !== undefined) {
      for (const [slotIndex, item] of mediaSlots) {
        if (!item) continue;
        commitItemRatio(slotIndex, item);
      }
    } else {
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index];
        if (!item) continue;
        commitItemRatio(index, item);
      }
    }

    const sameBySlot = numberMapsNearlyEqual(previous.bySlotIndex, nextBySlotIndex);
    const sameByMedia = numberMapsNearlyEqual(previous.byMediaId, nextByMediaId);
    if (sameBySlot && sameByMedia) {
      resolvedRatioByIdRef.current = previous.byMediaId;
      return previous;
    }
    const nextState = {
      byMediaId: sameByMedia ? previous.byMediaId : nextByMediaId,
      bySlotIndex: sameBySlot ? previous.bySlotIndex : nextBySlotIndex
    };
    aspectRatioCacheRef.current = nextState;
    resolvedRatioByIdRef.current = nextState.byMediaId;
    return nextState;
  }, [aspectContextKey, items, layoutMode, mediaSlots, measuredDimensionsVersion, thumbnailStatesByMediaId]);

  const orderedLoadedMedia = useMemo(
    () =>
      mediaSlots !== undefined && !windowedMedia && !justifiedFullTotal
        ? compactMediaSlots(mediaSlots)
        : items,
    [items, mediaSlots, windowedMedia, justifiedFullTotal]
  );
  const layoutItems = windowedMedia || justifiedFullTotal ? EMPTY_MEDIA_ITEMS : orderedLoadedMedia;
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
        getItemAspectRatio: (index: number, item: MediaRecord | undefined) => {
          if (item) {
            const ratio = aspectRatioState.byMediaId.get(item.id);
            if (ratio !== undefined) {
              return ratio;
            }
          }
          return justifiedFullTotal ? stableWindowedAspectRatio(index) : 1;
        },
        ...(justifiedFullTotal
          ? {
              totalCount: mediaItemCount,
              getItemAt: (index: number) => mediaSlots?.get(index)
            }
          : {})
      }),
    [
      aspectRatioState.byMediaId,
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
  const windowedAspectRatios =
    windowedMedia && (layoutMode === "adaptive" || layoutMode === "waterfall")
      ? aspectRatioState.bySlotIndex
      : undefined;
  const mediaWindow = useMemo(
    () =>
      buildWindowedMediaGeometry({
        aspectRatios: windowedAspectRatios,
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
      viewportSize.width,
      windowedAspectRatios
    ]
  );
  const activeMediaEstimatedSegmentSize = windowedMedia
    ? mediaWindow.estimatedSegmentSize
    : layout.estimatedSegmentSize;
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
  latestGeometryRef.current = {
    contextKey: aspectContextKey,
    mediaOffset,
    windowedMedia,
    justifiedFullTotal,
    mediaWindow,
    layout,
    slotIndexById,
    layoutItemIndexById
  };
  const placementSegmentIndexByPlacementIndex = useMemo(() => {
    if (layout.placementSegmentIndexes) {
      return null;
    }
    const map = new Map<number, number>();
    layout.segments.forEach((segment, segmentIndex) => {
      segment.itemIndexes.forEach((placementIndex) => {
        if (!map.has(placementIndex)) {
          map.set(placementIndex, segmentIndex);
        }
      });
    });
    return map;
  }, [layout.placementSegmentIndexes, layout.segments]);
  const segmentIndexForPlacement = useCallback(
    (placementIndex: number): number | undefined => {
      if (layout.placementSegmentIndexes) {
        return placementIndex >= 0 && placementIndex < layout.placementSegmentIndexes.length
          ? layout.placementSegmentIndexes[placementIndex]
          : undefined;
      }
      return placementSegmentIndexByPlacementIndex?.get(placementIndex);
    },
    [layout.placementSegmentIndexes, placementSegmentIndexByPlacementIndex]
  );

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
        const folderSegmentIndex = index - virtualSectionLayout.folderRowStartIndex;
        const isLastFolderRow = folderSegmentIndex === folderWindow.rowCount - 1;
        return {
          type: "folder-row",
          folderSegmentIndex,
          size: isLastFolderRow ? folderWindow.lastRowHeight : folderWindow.rowStep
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
      folderWindow.lastRowHeight,
      folderWindow.rowCount,
      folderWindow.rowStep,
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
      scrollTop: effectiveScrollTop,
      scrollViewportHeight: viewportSize.height > 0 ? viewportSize.height : activeMediaEstimatedSegmentSize,
      viewportHeight: Math.max(viewportSize.height, activeMediaEstimatedSegmentSize)
    }),
    [
      activeMediaEstimatedSegmentSize,
      effectiveScrollTop,
      mediaOffset,
      mediaOverscanSegments,
      mediaWindow,
      viewportSize.height,
      virtualSectionLayout.mediaRowStartIndex
    ]
  );
  const effectiveMediaRenderOffset = windowedMedia
    ? windowedVirtualization.mediaRenderOffset
    : mediaOffset;

  const currentFolderLayout = useMemo(() => {
    const collapsed = !folderSection || folderSection.collapsed;
    const indexByFolderKey = new Map<string, number>();
    const keyByIndex: string[] = [];
    const keyParts: string[] = [
      folderSection ? (folderSection.collapsed ? "c" : "o") : "n",
      String(folderWindow.rowCount),
      String(folderWindow.totalSize),
      String(folderWindow.columnCount),
      String(folderWindow.maxStaggerPx)
    ];
    if (folderSection && !folderSection.collapsed) {
      for (let i = 0; i < folderSection.itemCount; i += 1) {
        const key = String(folderSection.getFolderKey ? folderSection.getFolderKey(i) : i);
        indexByFolderKey.set(key, i);
        keyByIndex.push(key);
        const entry = folderSection.entries?.[i];
        keyParts.push(`${key}:${entry?.depth ?? 0}:${entry?.hasExpandedChildren ? 1 : 0}`);
      }
    }
    return {
      collapsed,
      folderLayoutKey: keyParts.join("|"),
      indexByFolderKey,
      keyByIndex
    };
  }, [
    folderSection,
    folderWindow.columnCount,
    folderWindow.maxStaggerPx,
    folderWindow.rowCount,
    folderWindow.totalSize
  ]);

  const mediaVirtualRebaseOffset = windowedVirtualization.mediaRenderOffset - mediaOffset;
  const previousMediaVirtualRebaseOffsetRef = useRef(mediaVirtualRebaseOffset);
  const mediaRenderOffsetChanged =
    windowedMedia &&
    Math.abs(previousMediaVirtualRebaseOffsetRef.current - mediaVirtualRebaseOffset) > 0.5;

  useLayoutEffect(() => {
    previousMediaVirtualRebaseOffsetRef.current = mediaVirtualRebaseOffset;
  }, [mediaVirtualRebaseOffset]);

  useLayoutEffect(() => {
    setLayoutAnimateReady(false);
    if (previewCovered) {
      return undefined;
    }
    let innerFrame = 0;
    const outerFrame = window.requestAnimationFrame(() => {
      innerFrame = window.requestAnimationFrame(() => {
        setLayoutAnimateReady(true);
      });
    });
    return () => {
      window.cancelAnimationFrame(outerFrame);
      if (innerFrame) {
        window.cancelAnimationFrame(innerFrame);
      }
    };
  }, [layoutMode, previewCovered, scrollPositionKey]);

  const layoutAnimate =
    layoutAnimateReady && !previewCovered && !fastScrolling && !mediaRenderOffsetChanged;

  const exactSpacerSize =
    mediaOffset +
    (mediaItemCount === 0 && emptyContent !== undefined
      ? EMPTY_ROW_HEIGHT
      : layout.totalSize);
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
  const awaitingVirtualScrollSync =
    pendingScrollKeyReset ||
    (!windowedMedia &&
      restoringScrollRef.current &&
      virtualRows.scrollOffset !== null &&
      Math.abs(virtualRows.scrollOffset - effectiveScrollTop) > 2);

  useLayoutEffect(() => {
    const previousKey = lastCenteredLayoutTransitionKeyRef.current;
    if (
      sidebarLayoutTransitionKey === undefined ||
      previousKey === sidebarLayoutTransitionKey
    ) {
      return;
    }
    lastCenteredLayoutTransitionKeyRef.current = sidebarLayoutTransitionKey;
    const element = parentRef.current;
    if (!element) {
      return;
    }
    const existingRoundTrip = sidebarRoundTripRef.current;
    if (
      existingRoundTrip &&
      !sidebarRoundTripMatchedRef.current &&
      existingRoundTrip.returnKey === sidebarLayoutTransitionKey &&
      existingRoundTrip.scrollPositionKey === scrollPositionKey &&
      existingRoundTrip.layoutMode === layoutMode &&
      existingRoundTrip.thumbnailWidth === thumbnailWidth &&
      existingRoundTrip.windowedMedia === windowedMedia
    ) {
      if (existingRoundTrip.anchor) {
        pinnedResizeAnchorRef.current = {
          scrollPositionKey: existingRoundTrip.scrollPositionKey,
          layoutMode: existingRoundTrip.layoutMode,
          thumbnailWidth: existingRoundTrip.thumbnailWidth,
          windowedMedia: existingRoundTrip.windowedMedia,
          ...existingRoundTrip.anchor
        };
      }
      markViewportResizingRef.current(380);
      return;
    }
    if (previousKey !== undefined) {
      const anchor = geometryScrollAnchorRef.current;
      sidebarRoundTripMatchedRef.current = false;
      sidebarRoundTripRef.current = {
        returnKey: previousKey,
        scrollPositionKey,
        layoutMode,
        thumbnailWidth,
        windowedMedia,
        viewportWidth: viewportSize.width,
        scrollTop: element.scrollTop,
        anchor: {
          anchorIndex: anchor?.anchorIndex ?? null,
          anchorTop: anchor?.anchorTop ?? 0,
          anchorViewportOffset: anchor?.anchorViewportOffset ?? 0,
          mediaOffset: anchor?.mediaOffset ?? mediaOffset,
          scrollTop: element.scrollTop
        }
      };
      pinnedResizeAnchorRef.current = {
        scrollPositionKey,
        layoutMode,
        thumbnailWidth,
        windowedMedia,
        anchorIndex: anchor?.anchorIndex ?? null,
        anchorTop: anchor?.anchorTop ?? 0,
        anchorViewportOffset: anchor?.anchorViewportOffset ?? 0,
        mediaOffset: anchor?.mediaOffset ?? mediaOffset,
        scrollTop: element.scrollTop
      };
      markViewportResizingRef.current(380);
    }
  }, [
    layoutMode,
    mediaOffset,
    scrollPositionKey,
    sidebarLayoutTransitionKey,
    thumbnailWidth,
    viewportSize.width,
    windowedMedia
  ]);

  useLayoutEffect(() => {
    const wasCovered = previousPreviewCoveredRef.current;
    previousPreviewCoveredRef.current = previewCovered;
    if (!wasCovered || previewCovered) {
      return;
    }
    const element = parentRef.current;
    setFastScrolling(false);
    if (element) {
      setViewportSize(measureVirtualGridViewport(element));
      liveScrollTopRef.current = element.scrollTop;
      setScrollTop(element.scrollTop);
    }
    virtualRows.measure();
    setVisibilityRecoveryToken((token) => token + 1);
  }, [previewCovered, virtualRows]);

  useLayoutEffect(() => {
    if (
      !locateRequest ||
      loading ||
      previewCovered ||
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
        : segmentIndexForPlacement(placementIndex);
      if (placementIndex !== undefined) {
        exactPlacement = layout.placements[placementIndex];
      }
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
    let detachInterruptListeners: (() => void) | null = null;
    const clearInterruptListeners = () => {
      detachInterruptListeners?.();
      detachInterruptListeners = null;
    };
    const syncGridAfterScroll = (top: number) => {
      liveScrollTopRef.current = top;
      setScrollTop(top);
      saveScrollPosition(scrollPositionKey, top);
    };
    const settle = (ok: boolean) => {
      if (cancelled) return;
      animatingLocateScrollRef.current = false;
      clearInterruptListeners();
      setFastScrolling(false);
      virtualRows.measure();
      refreshGeometryScrollAnchorRef.current();
      setVisibilityRecoveryToken((token) => token + 1);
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

    const resolveTargetPhysicalScrollTop = () => {
      if (!exactPlacement) {
        return null;
      }
      const totalMediaSize = windowedMedia ? mediaWindow.totalSize : layout.totalSize;
      const preserveIfVisible =
        !locateRequest.animated || locateRequest.requestId.startsWith("preview-exit-locate-");

      if (!windowedMedia) {
        return resolvePhysicalLocateScrollTop({
          placement: {
            top: exactPlacement.top,
            height: exactPlacement.frameHeight
          },
          mediaOffset,
          currentScrollTop: element.scrollTop,
          viewportHeight: element.clientHeight,
          totalMediaSize,
          animated: Boolean(locateRequest.animated),
          preserveIfVisible
        });
      }

      const coords = resolveWindowedMediaScrollCoordinates({
        geometry: mediaWindow,
        mediaOffset,
        scrollTop: element.scrollTop,
        viewportHeight: element.clientHeight
      });
      const currentPhysicalTop = coords.mediaRenderOffset + exactPlacement.top;
      const currentPhysicalBottom = currentPhysicalTop + exactPlacement.frameHeight;
      const alreadyVisible =
        (currentPhysicalTop >= element.scrollTop - 1 &&
          currentPhysicalBottom <= element.scrollTop + element.clientHeight + 1) ||
        (currentPhysicalTop <= element.scrollTop + 1 &&
          currentPhysicalBottom >= element.scrollTop + element.clientHeight - 1);
      if (preserveIfVisible && alreadyVisible) {
        return element.scrollTop;
      }

      const physicalTopFromOrigin = mediaOffset + exactPlacement.top;
      const physicalBottomFromOrigin = physicalTopFromOrigin + exactPlacement.frameHeight;
      if (physicalBottomFromOrigin <= element.clientHeight) {
        return locateRequest.animated
          ? Math.max(
              0,
              physicalTopFromOrigin + exactPlacement.frameHeight / 2 - element.clientHeight / 2
            )
          : 0;
      }

      const targetMediaScrollTop = locateRequest.animated
        ? resolveCenteredMediaScrollTop(
            {
              top: exactPlacement.top,
              height: exactPlacement.frameHeight
            },
            element.clientHeight,
            totalMediaSize
          )
        : resolveScrollTopForPlacement(
            exactPlacement,
            element.clientHeight,
            coords.logicalMediaScrollTop,
            totalMediaSize
          );
      return windowedPhysicalScrollTopForLogicalMediaScroll({
        geometry: mediaWindow,
        logicalMediaScrollTop: targetMediaScrollTop,
        mediaOffset,
        viewportHeight: element.clientHeight
      });
    };

    frame = window.requestAnimationFrame(() => {
      if (cancelled) return;
      const targetPhysicalScrollTop = resolveTargetPhysicalScrollTop();
      if (targetPhysicalScrollTop !== null) {
        scrollPersistenceUnlockedRef.current = true;
        const reducedMotion =
          typeof window.matchMedia === "function" &&
          window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        if (locateRequest.animated) {
          const plan = resolveAnimatedLocateScrollPlan({
            currentScrollTop: element.scrollTop,
            targetScrollTop: targetPhysicalScrollTop,
            viewportHeight: element.clientHeight,
            reducedMotion
          });
          if (plan.durationMs > 0) {
            animatingLocateScrollRef.current = true;
            setFastScrolling(false);
            const interrupt = () => {
              if (cancelled) return;
              window.cancelAnimationFrame(frame);
              syncGridAfterScroll(element.scrollTop);
              settle(true);
            };
            element.addEventListener("wheel", interrupt, { passive: true, once: true });
            element.addEventListener("pointerdown", interrupt, { passive: true, once: true });
            element.addEventListener("keydown", interrupt, { once: true });
            detachInterruptListeners = () => {
              element.removeEventListener("wheel", interrupt);
              element.removeEventListener("pointerdown", interrupt);
              element.removeEventListener("keydown", interrupt);
            };
            if (Math.abs(element.scrollTop - plan.from) > 0.5) {
              element.scrollTop = plan.from;
              syncGridAfterScroll(element.scrollTop);
            }
            const startedAt = performance.now();
            const step = (now: number) => {
              if (cancelled) return;
              const nextFrame = resolveFolderLocationScrollFrame({
                from: plan.from,
                to: plan.to,
                elapsedMs: now - startedAt,
                durationMs: plan.durationMs
              });
              element.scrollTop = nextFrame.top;
              syncGridAfterScroll(element.scrollTop);
              if (nextFrame.done) {
                animatingLocateScrollRef.current = false;
                clearInterruptListeners();
                virtualRows.measure();
                frame = window.requestAnimationFrame(() => verifyVisible(3));
                return;
              }
              frame = window.requestAnimationFrame(step);
            };
            frame = window.requestAnimationFrame(step);
            return;
          }
        }
        if (Math.abs(targetPhysicalScrollTop - element.scrollTop) >= 0.5) {
          animatingLocateScrollRef.current = true;
          element.scrollTop = targetPhysicalScrollTop;
          syncGridAfterScroll(element.scrollTop);
          animatingLocateScrollRef.current = false;
        } else {
          syncGridAfterScroll(element.scrollTop);
        }
      } else {
        virtualRows.scrollToIndex(virtualSegmentIndex, { align: "center" });
        syncGridAfterScroll(element.scrollTop);
      }
      virtualRows.measure();
      frame = window.requestAnimationFrame(() => verifyVisible(3));
    });
    return () => {
      cancelled = true;
      animatingLocateScrollRef.current = false;
      clearInterruptListeners();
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
    segmentIndexForPlacement,
    previewCovered,
    resolveMediaVirtualSegmentIndex,
    scrollPositionKey,
    selectedMediaId,
    slotIndexById,
    virtualRows,
    virtualSectionLayout.mediaRowCount,
    virtualSectionLayout.mediaRowStartIndex,
    windowedMedia
  ]);

  useLayoutEffect(() => {
    const element = parentRef.current;
    const prev = prevFolderLayoutRef.current;

    if (prev && prev.scrollPositionKey !== scrollPositionKey) {
      pendingFolderToggleAnchorRef.current = null;
    }

    const incomingToggleAnchor = folderSection?.toggleAnchor ?? null;
    if (
      incomingToggleAnchor &&
      incomingToggleAnchor.token !== lastSeenFolderToggleTokenRef.current
    ) {
      lastSeenFolderToggleTokenRef.current = incomingToggleAnchor.token;
      pendingFolderToggleAnchorRef.current = {
        folderKey: String(incomingToggleAnchor.folderKey),
        token: incomingToggleAnchor.token
      };
    }

    const nextSnapshot = {
      scrollPositionKey,
      viewportWidth: viewportSize.width,
      thumbnailWidth,
      layoutMode,
      folderLayoutMode,
      folderCoverStacked,
      gap: gridPreferences.tileGap,
      folderLayoutKey: currentFolderLayout.folderLayoutKey,
      folderWindow,
      folderGridOffset,
      contentHeaderOffset,
      mediaOffset,
      effectiveMediaRenderOffset,
      indexByFolderKey: currentFolderLayout.indexByFolderKey,
      collapsed: currentFolderLayout.collapsed
    };

    const sameContext =
      prev !== null &&
      prev.scrollPositionKey === scrollPositionKey &&
      prev.viewportWidth === viewportSize.width &&
      prev.viewportWidth > 0 &&
      viewportSize.width > 0 &&
      prev.thumbnailWidth === thumbnailWidth &&
      prev.layoutMode === layoutMode &&
      prev.folderLayoutMode === folderLayoutMode &&
      prev.folderCoverStacked === folderCoverStacked &&
      prev.gap === gridPreferences.tileGap;

    if (!element || !sameContext) {
      if (prev !== null) {
        cancelFolderFlipAnimations();
      }
      prevFolderLayoutRef.current = nextSnapshot;
      return;
    }

    if (prev.folderLayoutKey === currentFolderLayout.folderLayoutKey) {
      prevFolderLayoutRef.current = nextSnapshot;
      return;
    }

    if (
      previewCovered ||
      isViewportResizingRef.current ||
      (viewTransition !== null &&
        viewTransition.phase !== "idle" &&
        viewTransition.scope !== "content")
    ) {
      pendingFolderToggleAnchorRef.current = null;
      cancelFolderFlipAnimations();
      prevFolderLayoutRef.current = nextSnapshot;
      return;
    }

    // Snapshot live mid-flight WAAPI offsets before cancelling prior animations.
    const wasAnimating = folderFlipAnimationsRef.current.length > 0;
    const interruptedFolderOffsets = new Map<string, { x: number; y: number }>();
    let interruptedContentHeaderOffsetY = 0;
    let interruptedEmptyRowOffsetY = 0;
    const interruptedMediaOffsets = new Map<HTMLElement, number>();
    if (wasAnimating) {
      const folderCells = element.querySelectorAll<HTMLElement>(
        ".folder-gridcell[data-folder-key]"
      );
      for (const cell of folderCells) {
        const key = cell.dataset.folderKey;
        if (!key) continue;
        interruptedFolderOffsets.set(key, readLiveElementTranslateOffset(cell));
      }
      const headerEl = element.querySelector<HTMLElement>(".virtual-grid-content-header");
      if (headerEl) {
        interruptedContentHeaderOffsetY = readLiveElementTranslateOffset(headerEl).y;
      }
      const emptyEl = element.querySelector<HTMLElement>(".virtual-grid-empty-row");
      if (emptyEl) {
        interruptedEmptyRowOffsetY = readLiveElementTranslateOffset(emptyEl).y;
      }
      const mediaCells = element.querySelectorAll<HTMLElement>(".media-gridcell");
      for (const cell of mediaCells) {
        interruptedMediaOffsets.set(cell, readLiveElementTranslateOffset(cell).y);
      }
      cancelFolderFlipAnimations(false);
    }

    // Disable CSS left/top transitions before forcing layout via scrollHeight so
    // layout property changes never fight WAAPI transforms.
    element.dataset.folderAnimating = "true";

    const anchorFolderKey = pendingFolderToggleAnchorRef.current?.folderKey ?? null;
    pendingFolderToggleAnchorRef.current = null;

    const scrollBefore = liveScrollTopRef.current;
    const maxScrollTop = Math.max(0, element.scrollHeight - element.clientHeight);

    const prevFolderDocTopByKey = new Map<string, number>();
    for (const [key, prevIndex] of prev.indexByFolderKey) {
      const prevPlacement = resolveFolderWindowPlacement(
        prevIndex,
        prev.folderWindow,
        prev.gap
      );
      prevFolderDocTopByKey.set(key, prev.folderGridOffset + prevPlacement.top);
    }

    const nextFolderDocTopByKey = new Map<string, number>();
    for (const [key, nextIndex] of currentFolderLayout.indexByFolderKey) {
      const nextPlacement = resolveFolderWindowPlacement(
        nextIndex,
        folderWindow,
        gridPreferences.tileGap
      );
      nextFolderDocTopByKey.set(key, folderGridOffset + nextPlacement.top);
    }

    const scrollAfter = resolveFolderToggleScrollTop({
      scrollBefore,
      viewportHeight: element.clientHeight || viewportSize.height,
      prevMediaOffset: prev.mediaOffset,
      mediaOffset,
      maxScrollTop,
      anchorFolderKey,
      prevFolderDocTopByKey,
      nextFolderDocTopByKey,
      prevFolderHeight: prev.folderWindow.frameHeight
    });

    folderScrollCompensatingUntilRef.current =
      performance.now() + FOLDER_SCROLL_COMPENSATION_MS;
    if (Math.abs(element.scrollTop - scrollAfter) >= 0.5) {
      element.scrollTop = scrollAfter;
    }
    const appliedScrollTop = element.scrollTop;
    liveScrollTopRef.current = appliedScrollTop;
    if (Math.abs(appliedScrollTop - scrollBefore) >= 0.5) {
      scrollPersistenceUnlockedRef.current = true;
    }
    setScrollTop(appliedScrollTop);
    saveScrollPosition(scrollPositionKey, appliedScrollTop);

    // Keep media offset and geometry scroll anchor in sync so downstream effects
    // do not overwrite scrollTop or set data-anchor-rebasing="true".
    previousMediaOffsetRef.current = mediaOffset;
    refreshGeometryScrollAnchorRef.current();
    cardMotionRef.current?.clearAll();

    if (!prefersReducedMotion()) {
      const animations: Animation[] = [];
      const viewportHeight = element.clientHeight || viewportSize.height || 800;
      const entries = folderSection?.entries;

      const resolveBeforeFolderViewportPos = (
        folderKey: string
      ): { x: number; y: number } | null => {
        const prevIndex = prev.indexByFolderKey.get(folderKey);
        if (prevIndex === undefined) return null;
        const prevPlacement = resolveFolderWindowPlacement(
          prevIndex,
          prev.folderWindow,
          prev.gap
        );
        const liveOffset = interruptedFolderOffsets.get(folderKey) ?? { x: 0, y: 0 };
        return {
          x: prevPlacement.left + liveOffset.x,
          y: prev.folderGridOffset + prevPlacement.top - scrollBefore + liveOffset.y
        };
      };

      const folderCells = element.querySelectorAll<HTMLElement>(
        ".folder-gridcell[data-folder-key]"
      );
      for (const cell of folderCells) {
        if (typeof cell.animate !== "function") continue;
        const key = cell.dataset.folderKey;
        if (!key) continue;
        const nextIndex = currentFolderLayout.indexByFolderKey.get(key);
        if (nextIndex === undefined) continue;
        const nextPlacement = resolveFolderWindowPlacement(
          nextIndex,
          folderWindow,
          gridPreferences.tileGap
        );
        const afterViewportX = nextPlacement.left;
        const afterViewportY = folderGridOffset + nextPlacement.top - appliedScrollTop;

        if (
          afterViewportY + nextPlacement.height < -viewportHeight * 0.5 ||
          afterViewportY > viewportHeight * 1.5
        ) {
          continue;
        }

        const beforePos = resolveBeforeFolderViewportPos(key);
        if (beforePos) {
          const dx = beforePos.x - afterViewportX;
          const dy = beforePos.y - afterViewportY;
          if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) {
            continue;
          }
          animations.push(
            cell.animate(
              [
                { transform: `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0)` },
                { transform: "translate3d(0px, 0px, 0)" }
              ],
              {
                duration: FOLDER_FLIP_DURATION_MS,
                easing: MOTION_EASE_OUT
              }
            )
          );
        } else {
          const entryDepth = entries?.[nextIndex]?.depth ?? 0;
          let parentIndex = -1;
          if (entryDepth > 0 && entries) {
            for (let probe = nextIndex - 1; probe >= 0; probe -= 1) {
              if ((entries[probe]?.depth ?? 0) < entryDepth) {
                parentIndex = probe;
                break;
              }
            }
          }

          let fromX = 0;
          let fromY = -18;
          if (parentIndex >= 0) {
            const parentKey = currentFolderLayout.keyByIndex[parentIndex];
            const parentAfterPlacement = resolveFolderWindowPlacement(
              parentIndex,
              folderWindow,
              gridPreferences.tileGap
            );
            const parentAfterX = parentAfterPlacement.left;
            const parentAfterY =
              folderGridOffset + parentAfterPlacement.top - appliedScrollTop;

            let ancestorIndex = parentIndex;
            let ancestorBeforePos = parentKey
              ? resolveBeforeFolderViewportPos(parentKey)
              : null;
            let ancestorAfterY = parentAfterY;
            while (!ancestorBeforePos && ancestorIndex > 0 && entries) {
              const curDepth = entries[ancestorIndex]?.depth ?? 0;
              let nextAncestor = -1;
              for (let probe = ancestorIndex - 1; probe >= 0; probe -= 1) {
                if ((entries[probe]?.depth ?? 0) < curDepth) {
                  nextAncestor = probe;
                  break;
                }
              }
              if (nextAncestor < 0) break;
              ancestorIndex = nextAncestor;
              const ancestorKey = currentFolderLayout.keyByIndex[ancestorIndex];
              ancestorBeforePos = ancestorKey
                ? resolveBeforeFolderViewportPos(ancestorKey)
                : null;
              if (ancestorBeforePos) {
                const ancPlacement = resolveFolderWindowPlacement(
                  ancestorIndex,
                  folderWindow,
                  gridPreferences.tileGap
                );
                ancestorAfterY =
                  folderGridOffset + ancPlacement.top - appliedScrollTop;
              }
            }

            const parentDy = ancestorBeforePos
              ? Math.max(
                  -viewportHeight,
                  Math.min(viewportHeight, ancestorBeforePos.y - ancestorAfterY)
                )
              : 0;
            const relX = afterViewportX - parentAfterX;
            const relY = afterViewportY - parentAfterY;
            fromX =
              Math.abs(relX) > 1
                ? -Math.sign(relX) * Math.min(36, Math.max(14, Math.abs(relX) * 0.14))
                : relY <= 1
                  ? -14
                  : 0;
            fromY = parentDy + (relY > 1 ? -Math.min(24, relY * 0.12) : 0);
          }

          animations.push(
            cell.animate(
              [
                {
                  opacity: 0,
                  transform: `translate3d(${fromX.toFixed(2)}px, ${fromY.toFixed(2)}px, 0) scale(0.95)`
                },
                {
                  opacity: 1,
                  transform: "translate3d(0px, 0px, 0) scale(1)"
                }
              ],
              {
                duration: FOLDER_FLIP_DURATION_MS,
                easing: MOTION_EASE_OUT
              }
            )
          );
        }
      }

      const prevContentHeaderViewportTop =
        prev.contentHeaderOffset - scrollBefore + interruptedContentHeaderOffsetY;
      const nextContentHeaderViewportTop = contentHeaderOffset - appliedScrollTop;
      const headerDy = prevContentHeaderViewportTop - nextContentHeaderViewportTop;
      if (Math.abs(headerDy) >= 0.5) {
        const headerEl = element.querySelector<HTMLElement>(".virtual-grid-content-header");
        if (headerEl && typeof headerEl.animate === "function") {
          animations.push(
            headerEl.animate(
              [
                { transform: `translate3d(0px, ${headerDy.toFixed(2)}px, 0)` },
                { transform: "translate3d(0px, 0px, 0)" }
              ],
              {
                duration: FOLDER_FLIP_DURATION_MS,
                easing: MOTION_EASE_OUT
              }
            )
          );
        }
      }

      const prevEmptyViewportTop =
        prev.mediaOffset - scrollBefore + interruptedEmptyRowOffsetY;
      const nextEmptyViewportTop = mediaOffset - appliedScrollTop;
      const emptyDy = prevEmptyViewportTop - nextEmptyViewportTop;
      if (Math.abs(emptyDy) >= 0.5) {
        const emptyEl = element.querySelector<HTMLElement>(".virtual-grid-empty-row");
        if (emptyEl && typeof emptyEl.animate === "function") {
          animations.push(
            emptyEl.animate(
              [
                { transform: `translate3d(0px, ${emptyDy.toFixed(2)}px, 0)` },
                { transform: "translate3d(0px, 0px, 0)" }
              ],
              {
                duration: FOLDER_FLIP_DURATION_MS,
                easing: MOTION_EASE_OUT
              }
            )
          );
        }
      }

      const sharedInterruptedMediaOffsetY =
        interruptedMediaOffsets.values().next().value ?? 0;
      const prevMediaViewportBase =
        prev.effectiveMediaRenderOffset - scrollBefore;
      const nextMediaViewportBase =
        effectiveMediaRenderOffset - appliedScrollTop;
      const mediaCells = element.querySelectorAll<HTMLElement>(".media-gridcell");
      for (const cell of mediaCells) {
        if (typeof cell.animate !== "function") continue;
        const liveMediaOffsetY =
          interruptedMediaOffsets.get(cell) ?? sharedInterruptedMediaOffsetY;
        const mediaDy =
          prevMediaViewportBase + liveMediaOffsetY - nextMediaViewportBase;
        if (Math.abs(mediaDy) < 0.5) continue;
        animations.push(
          cell.animate(
            [
              { transform: `translate3d(0px, ${mediaDy.toFixed(2)}px, 0)` },
              { transform: "translate3d(0px, 0px, 0)" }
            ],
            {
              duration: FOLDER_FLIP_DURATION_MS,
              easing: MOTION_EASE_OUT
            }
          )
        );
      }

      if (animations.length > 0) {
        folderFlipAnimationsRef.current = animations;
        let remaining = animations.length;
        const onAnimationSettled = () => {
          remaining -= 1;
          if (remaining > 0) return;
          if (folderFlipAnimationsRef.current === animations) {
            folderFlipAnimationsRef.current = [];
            if (folderAnimatingTimerRef.current !== undefined) {
              window.clearTimeout(folderAnimatingTimerRef.current);
              folderAnimatingTimerRef.current = undefined;
            }
            delete element.dataset.folderAnimating;
          }
        };
        for (const anim of animations) {
          anim.onfinish = onAnimationSettled;
          anim.oncancel = onAnimationSettled;
        }
        folderAnimatingTimerRef.current = window.setTimeout(() => {
          if (folderFlipAnimationsRef.current === animations) {
            folderFlipAnimationsRef.current = [];
            folderAnimatingTimerRef.current = undefined;
            delete element.dataset.folderAnimating;
          }
        }, FOLDER_FLIP_DURATION_MS + 60);
      } else {
        void element.offsetHeight;
        delete element.dataset.folderAnimating;
      }
    } else {
      void element.offsetHeight;
      delete element.dataset.folderAnimating;
    }

    prevFolderLayoutRef.current = nextSnapshot;
  }, [
    cancelFolderFlipAnimations,
    cardMotionRef,
    contentHeaderOffset,
    currentFolderLayout,
    effectiveMediaRenderOffset,
    folderCoverStacked,
    folderGridOffset,
    folderLayoutMode,
    folderSection,
    folderWindow,
    gridPreferences.tileGap,
    layoutMode,
    mediaOffset,
    previewCovered,
    scrollPositionKey,
    thumbnailWidth,
    viewportSize.height,
    viewportSize.width
  ]);

  useLayoutEffect(() => {
    const element = parentRef.current;
    const previousMediaOffset = previousMediaOffsetRef.current;
    previousMediaOffsetRef.current = mediaOffset;
    if (
      !element ||
      previousMediaOffset === mediaOffset ||
      lastRestoredScrollKeyRef.current !== scrollPositionKey
    ) {
      return;
    }

    const mediaOffsetDelta = mediaOffset - previousMediaOffset;
    if (
      Math.abs(mediaOffsetDelta) < 1 ||
      element.scrollTop <= previousMediaOffset + 1 ||
      isViewportResizingRef.current
    ) {
      return;
    }

    const nextScrollTop = Math.max(0, element.scrollTop + mediaOffsetDelta);
    const appliedScrollTop = applyCompensatingScrollTop(element, nextScrollTop);
    liveScrollTopRef.current = appliedScrollTop;
    setScrollTop(appliedScrollTop);
    saveScrollPosition(scrollPositionKey, appliedScrollTop);
  }, [applyCompensatingScrollTop, mediaOffset, scrollPositionKey]);

  useLayoutEffect(() => {
    const element = parentRef.current;
    if (!element) return;
    const scrollKeyChanged = lastRestoredScrollKeyRef.current !== scrollPositionKey;
    lastRestoredScrollKeyRef.current = scrollPositionKey;
    if (scrollKeyChanged) {
      scrollPersistenceUnlockedRef.current = false;
    }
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
    let scrollSyncCancelled = false;
    if (Math.abs((virtualRows.scrollOffset ?? 0) - element.scrollTop) > 1) {
      queueMicrotask(() => {
        if (
          !scrollSyncCancelled &&
          Math.abs((virtualRows.scrollOffset ?? 0) - element.scrollTop) > 1
        ) {
          element.dispatchEvent(new Event("scroll"));
        }
      });
    }
    liveScrollTopRef.current = element.scrollTop;
    setScrollTop(savedScrollTop);
    saveScrollPosition(scrollPositionKey, savedScrollTop);

    const restoreFrame = window.requestAnimationFrame(() => {
      restoringScrollRef.current = false;
    });
    return () => {
      scrollSyncCancelled = true;
      window.cancelAnimationFrame(restoreFrame);
      restoringScrollRef.current = false;
    };
  }, [folderSection?.itemCount, mediaItemCount, savedScrollTop, scrollPositionKey, virtualRows]);

  useLayoutEffect(() => {
    virtualRows.measure();
  }, [
    folderCoverStacked,
    folderLayoutMode,
    folderWindow.lastRowHeight,
    folderWindow.rowCount,
    folderWindow.rowStep,
    folderWindow.totalSize,
    gridPreferences.labelGap,
    gridPreferences.labelLineHeight,
    gridPreferences.tileGap,
    layout.totalSize,
    layoutMode,
    thumbnailWidth,
    viewportSize.width,
    virtualRows,
    windowedMedia
  ]);

  useEffect(() => {
    return () => {
      cancelZoomCellAnimations();
      cancelFolderFlipAnimations();
      viewSwitchAnimRef.current?.cancel();
      viewSwitchAnimRef.current = null;
      enteringCardAnimRef.current?.cancel();
      enteringCardAnimRef.current = null;
      for (const anim of viewEnterTileAnimsRef.current) {
        try {
          anim.cancel();
        } catch {
          // Ignore already-finished animation cancellation errors.
        }
      }
      viewEnterTileAnimsRef.current = [];
      outgoingViewTilePosRef.current = null;
      if (viewTransitionTimerRef.current !== undefined) {
        window.clearTimeout(viewTransitionTimerRef.current);
        viewTransitionTimerRef.current = undefined;
      }
      if (zoomSettleTimerRef.current !== undefined) {
        window.clearTimeout(zoomSettleTimerRef.current);
        zoomSettleTimerRef.current = undefined;
      }
    };
  }, [cancelFolderFlipAnimations, cancelZoomCellAnimations]);

  useLayoutEffect(() => {
    const gridEl = parentRef.current;
    const spacer = gridEl?.querySelector<HTMLElement>(".virtual-grid-spacer") ?? null;
    const contentLayer = gridEl?.querySelector<HTMLElement>(".virtual-grid-content-layer") ?? null;

    if (viewTransition) {
      const isContentOnly = viewTransition.scope === "content";
      const targetEl = isContentOnly ? (contentLayer ?? spacer) : spacer;
      const clearElementStyles = (el: HTMLElement | null) => {
        if (!el) return;
        el.style.opacity = "";
        el.style.transform = "";
        el.style.transformOrigin = "";
      };
      const clearTimer = () => {
        if (viewTransitionTimerRef.current !== undefined) {
          window.clearTimeout(viewTransitionTimerRef.current);
          viewTransitionTimerRef.current = undefined;
        }
      };
      const cancelRunning = () => {
        clearTimer();
        viewSwitchAnimRef.current?.cancel();
        viewSwitchAnimRef.current = null;
        enteringCardAnimRef.current?.cancel();
        enteringCardAnimRef.current = null;
        for (const tileAnim of viewEnterTileAnimsRef.current) {
          try {
            tileAnim.cancel();
          } catch {
            // Ignore already-finished animation cancellation errors.
          }
        }
        viewEnterTileAnimsRef.current = [];
      };

      const captureOutgoingTilePositions = () => {
        if (!gridEl) return;
        const viewportH = gridEl.clientHeight || 800;
        const currentScrollTop = gridEl.scrollTop;
        const media = new Map<string, { x: number; y: number }>();
        const folders = new Map<string, { x: number; y: number }>();
        const mediaCells = gridEl.querySelectorAll<HTMLElement>(".media-gridcell[data-media-id]");
        for (const cell of mediaCells) {
          const id = cell.dataset.mediaId;
          if (!id) continue;
          const x = Number.parseFloat(cell.style.left);
          const y = Number.parseFloat(cell.style.top) - currentScrollTop;
          const h = Number.parseFloat(cell.style.height) || 0;
          if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
          if (y + h < -viewportH * 0.4 || y > viewportH * 1.4) continue;
          media.set(id, { x, y });
        }
        if (!isContentOnly) {
          const folderCells = gridEl.querySelectorAll<HTMLElement>(".folder-gridcell[data-folder-key]");
          for (const cell of folderCells) {
            const key = cell.dataset.folderKey;
            if (!key) continue;
            const x = Number.parseFloat(cell.style.left);
            const y = Number.parseFloat(cell.style.top) - currentScrollTop;
            const h = Number.parseFloat(cell.style.height) || 0;
            if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
            if (y + h < -viewportH * 0.4 || y > viewportH * 1.4) continue;
            folders.set(key, { x, y });
          }
        }
        outgoingViewTilePosRef.current = { media, folders };
      };

      if (viewTransition.phase === "idle") {
        cancelRunning();
        activeViewExitTokenRef.current = null;
        activeViewEnterTokenRef.current = null;
        clearElementStyles(spacer);
        clearElementStyles(contentLayer);
        return;
      }

      if (previewCovered || prefersReducedMotion() || !gridEl || !targetEl || typeof targetEl.animate !== "function") {
        cancelRunning();
        clearElementStyles(spacer);
        clearElementStyles(contentLayer);
        if (viewTransition.phase === "exiting") {
          viewTransition.onExitComplete?.(viewTransition.token);
        } else if (viewTransition.phase === "entering") {
          viewTransition.onEnterComplete?.(viewTransition.token);
        }
        return;
      }

      if (isContentOnly) {
        clearElementStyles(spacer);
      } else {
        clearElementStyles(contentLayer);
      }

      if (viewTransition.phase === "waiting") {
        clearTimer();
        viewSwitchAnimRef.current?.cancel();
        viewSwitchAnimRef.current = null;
        enteringCardAnimRef.current?.cancel();
        enteringCardAnimRef.current = null;
        targetEl.style.opacity = "0";
        targetEl.style.transform = "";
        return;
      }

      if (viewTransition.phase === "exiting") {
        if (activeViewExitTokenRef.current === viewTransition.token) {
          return;
        }
        activeViewExitTokenRef.current = viewTransition.token;
        activeViewEnterTokenRef.current = null;

        const computedOpacity = Number.parseFloat(window.getComputedStyle(targetEl).opacity);
        const startOpacity = Number.isFinite(computedOpacity)
          ? Math.max(0, Math.min(1, computedOpacity))
          : 1;

        cancelRunning();
        captureOutgoingTilePositions();

        if (startOpacity <= 0.02) {
          targetEl.style.opacity = "0";
          targetEl.style.transform = "";
          viewTransition.onExitComplete?.(viewTransition.token);
          return;
        }

        const isCoverEnter = !isContentOnly && viewTransition.source === "folder-cover";
        const baseDuration = isCoverEnter ? 80 : 68;
        const duration = Math.max(36, Math.round(baseDuration * Math.max(0.35, startOpacity)));
        const originY = Math.round(gridEl.scrollTop + Math.max(120, gridEl.clientHeight) / 2);
        targetEl.style.transformOrigin = `50% ${originY}px`;
        targetEl.style.opacity = "";

        const anim = targetEl.animate(
          [
            { opacity: startOpacity, transform: "scale(1)" },
            { opacity: 0, transform: isCoverEnter ? "scale(1.018)" : "scale(0.99)" }
          ],
          {
            duration,
            easing: MOTION_EASE_SHEET,
            fill: "forwards"
          }
        );
        viewSwitchAnimRef.current = anim;

        if (isCoverEnter && viewTransition.enteringFolderId != null) {
          const cardBody = gridEl.querySelector<HTMLElement>(
            `.subfolder-card[data-folder-id="${viewTransition.enteringFolderId}"] .subfolder-card-motion-body`
          );
          if (cardBody && typeof cardBody.animate === "function") {
            const cardAnim = cardBody.animate(
              [{ transform: "scale(1)" }, { transform: "scale(1.038)" }],
              {
                duration,
                easing: MOTION_EASE_SHEET,
                fill: "forwards"
              }
            );
            enteringCardAnimRef.current = cardAnim;
          }
        }

        let settled = false;
        const finishExit = () => {
          if (settled) return;
          settled = true;
          clearTimer();
          if (viewSwitchAnimRef.current === anim) {
            viewSwitchAnimRef.current = null;
          }
          enteringCardAnimRef.current?.cancel();
          enteringCardAnimRef.current = null;
          targetEl.style.opacity = "0";
          targetEl.style.transform = "";
          anim.cancel();
          viewTransition.onExitComplete?.(viewTransition.token);
        };
        anim.onfinish = finishExit;
        viewTransitionTimerRef.current = window.setTimeout(finishExit, duration + 24);
        return;
      }

      if (viewTransition.phase === "entering") {
        if (activeViewEnterTokenRef.current === viewTransition.token) {
          return;
        }
        activeViewEnterTokenRef.current = viewTransition.token;
        activeViewExitTokenRef.current = null;
        cancelRunning();

        const isCoverEnter = !isContentOnly && viewTransition.source === "folder-cover";
        const duration = isCoverEnter ? 145 : 125;
        const originY = Math.round(gridEl.scrollTop + Math.max(120, gridEl.clientHeight) / 2);
        targetEl.style.transformOrigin = `50% ${originY}px`;
        targetEl.style.opacity = "";
        targetEl.style.transform = "";

        const outgoing = outgoingViewTilePosRef.current;
        outgoingViewTilePosRef.current = null;
        const viewportH = gridEl.clientHeight || 800;
        const currentScrollTop = gridEl.scrollTop;
        const tileAnims: Animation[] = [];

        const animateEnteringCell = (
          cell: HTMLElement,
          prevPos: { x: number; y: number } | undefined,
          fallbackOffsetY: number,
          tileDuration: number
        ) => {
          if (typeof cell.animate !== "function") return;
          const curX = Number.parseFloat(cell.style.left);
          const curY = Number.parseFloat(cell.style.top) - currentScrollTop;
          const h = Number.parseFloat(cell.style.height) || 0;
          if (!Number.isFinite(curX) || !Number.isFinite(curY)) return;
          if (curY + h < -viewportH * 0.25 || curY > viewportH * 1.25) return;

          let dx = 0;
          let dy = fallbackOffsetY;
          if (prevPos) {
            dx = Math.max(-140, Math.min(140, prevPos.x - curX));
            dy = Math.max(-180, Math.min(180, prevPos.y - curY));
            if (Math.abs(dx) < 1 && Math.abs(dy) < 1) {
              dy = fallbackOffsetY;
            }
          }
          tileAnims.push(
            cell.animate(
              [
                { transform: `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0)` },
                { transform: "translate3d(0px, 0px, 0)" }
              ],
              {
                duration: tileDuration,
                easing: MOTION_EASE_OUT
              }
            )
          );
        };

        if (!isContentOnly) {
          const folderCells = gridEl.querySelectorAll<HTMLElement>(".folder-gridcell[data-folder-key]");
          for (const cell of folderCells) {
            const key = cell.dataset.folderKey;
            animateEnteringCell(
              cell,
              key ? outgoing?.folders.get(key) : undefined,
              8,
              duration + 18
            );
          }
        }
        const mediaCells = gridEl.querySelectorAll<HTMLElement>(".media-gridcell[data-media-id]");
        for (const cell of mediaCells) {
          const id = cell.dataset.mediaId;
          const prevPos = id ? outgoing?.media.get(id) : undefined;
          animateEnteringCell(
            cell,
            prevPos,
            10,
            prevPos ? duration + 45 : duration + 20
          );
        }
        viewEnterTileAnimsRef.current = tileAnims;

        const anim = targetEl.animate(
          [
            { opacity: 0, transform: isCoverEnter ? "scale(0.982)" : "scale(0.992)" },
            { opacity: 1, transform: "scale(1)" }
          ],
          {
            duration,
            easing: MOTION_EASE_OUT
          }
        );
        viewSwitchAnimRef.current = anim;

        let settled = false;
        const finishEnter = () => {
          if (settled) return;
          settled = true;
          clearTimer();
          if (viewSwitchAnimRef.current === anim) {
            viewSwitchAnimRef.current = null;
          }
          clearElementStyles(spacer);
          clearElementStyles(contentLayer);
          viewTransition.onEnterComplete?.(viewTransition.token);
        };
        anim.onfinish = finishEnter;
        viewTransitionTimerRef.current = window.setTimeout(finishEnter, duration + 28);
        return;
      }
    }

    const keyChanged = scrollPositionKey !== previousViewSwitchKeyRef.current;
    const nextToken = folderEnterTransition?.token ?? null;
    const tokenChanged =
      nextToken !== null && nextToken !== lastFolderEnterTokenRef.current;

    if (keyChanged || tokenChanged) {
      previousViewSwitchKeyRef.current = scrollPositionKey;
      if (tokenChanged) {
        lastFolderEnterTokenRef.current = nextToken;
      }

      const sameAsActiveTransition =
        !keyChanged &&
        tokenChanged &&
        folderEnterTransition !== null &&
        folderEnterTransition.key === lastPlayedEnterKeyRef.current &&
        !loading;

      if (!sameAsActiveTransition) {
        const source: "folder-cover" | "sidebar" | "view-switch" = tokenChanged
          ? folderEnterTransition!.source
          : pendingViewEnterRef.current &&
              pendingViewEnterRef.current.source !== "view-switch" &&
              pendingViewEnterRef.current.scrollKey !== scrollPositionKey
            ? pendingViewEnterRef.current.source
            : "view-switch";
        pendingViewEnterRef.current = {
          scrollKey: scrollPositionKey,
          transitionKey: tokenChanged ? folderEnterTransition!.key : undefined,
          source
        };
      }
    }

    const pending = pendingViewEnterRef.current;
    if (!pending) {
      return;
    }

    const folderCount = folderSection?.itemCount ?? 0;
    const hasGridContent = mediaItemCount > 0 || folderCount > 0;
    const folderSectionLoading = Boolean(folderSection?.loading);

    // Wait until incoming folder data commits so the animation never runs on outgoing items.
    if (loading || (!hasGridContent && folderSectionLoading)) {
      return;
    }

    pendingViewEnterRef.current = null;
    lastPlayedEnterKeyRef.current = pending.transitionKey ?? pending.scrollKey;

    if (
      previewCovered ||
      prefersReducedMotion() ||
      (!hasGridContent && emptyContent === undefined && contentHeader === undefined)
    ) {
      return;
    }

    if (!gridEl || !spacer || typeof spacer.animate !== "function") return;

    viewSwitchAnimRef.current?.cancel();
    viewSwitchAnimRef.current = null;

    const anim = spacer.animate(
      [
        { opacity: 0 },
        { opacity: 1 }
      ],
      {
        duration: 125,
        easing: MOTION_EASE_OUT
      }
    );
    viewSwitchAnimRef.current = anim;
    const clearAnimRef = () => {
      if (viewSwitchAnimRef.current === anim) {
        viewSwitchAnimRef.current = null;
      }
    };
    anim.onfinish = clearAnimRef;
    anim.oncancel = clearAnimRef;
  }, [
    contentHeader,
    emptyContent,
    folderEnterTransition,
    folderSection?.itemCount,
    folderSection?.loading,
    loading,
    mediaItemCount,
    previewCovered,
    scrollPositionKey,
    viewTransition
  ]);

  useLayoutEffect(() => {
    if (lastZoom.current === thumbnailWidth) return;
    lastZoom.current = thumbnailWidth;
    storeThumbnailWidth(thumbnailWidth);
    cardMotionRef.current?.clearAll();
    virtualRows.measure();
    const element = parentRef.current;
    const anchor = zoomAnchor.current;
    zoomAnchor.current = null;
    const beforeRects = zoomBeforeRectsRef.current;
    zoomBeforeRectsRef.current = null;
    if (!element) return;

    if (anchor) {
      const placement = anchor.folder
        ? resolveFolderWindowPlacement(anchor.index, folderWindow, gridPreferences.tileGap)
        : windowedMedia ? mediaWindow.resolvePlacement(anchor.index) : layout.placements[anchor.index];
      if (placement) {
        const top = placement.top + anchor.ratio * placement.height - anchor.y;
        const targetScrollTop = !anchor.folder && windowedMedia && top >= 0
          ? windowedPhysicalScrollTopForLogicalMediaScroll({
              geometry: mediaWindow, logicalMediaScrollTop: top, mediaOffset, viewportHeight: element.clientHeight
            })
          : (anchor.folder ? folderGridOffset : mediaOffset) + top;
        const maxScrollTop = Math.max(0, element.scrollHeight - element.clientHeight);
        const clampedScrollTop = Math.max(0, Math.min(maxScrollTop, targetScrollTop));
        if (Math.abs(clampedScrollTop - element.scrollTop) >= 0.5) {
          const appliedScrollTop = applyCompensatingScrollTop(element, clampedScrollTop);
          liveScrollTopRef.current = appliedScrollTop;
          setScrollTop(appliedScrollTop);
        }
      }
    }

    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (beforeRects && beforeRects.size > 0 && !reducedMotion) {
      const viewportRect = element.getBoundingClientRect();
      const renderedCells = element.querySelectorAll<HTMLElement>("[data-zoom-index], [data-zoom-part]");
      const animations: Animation[] = [];
      for (const cell of renderedCells) {
        if (typeof cell.animate !== "function") continue;
        const after = cell.getBoundingClientRect();
        if (after.bottom < viewportRect.top - 120 || after.top > viewportRect.bottom + 120) continue;
        const key = cell.dataset.zoomPart
          ? `p:${cell.dataset.zoomPart}`
          : `${cell.classList.contains("folder-gridcell") ? "f" : "m"}:${cell.dataset.zoomIndex}`;
        const before = beforeRects.get(key);
        if (before) {
          const flip = resolveZoomFlipTransform(before, after, viewportRect);
          if (
            Math.abs(flip.dx) < 0.5 &&
            Math.abs(flip.dy) < 0.5 &&
            Math.abs(flip.sx - 1) < 0.005 &&
            Math.abs(flip.sy - 1) < 0.005
          ) {
            continue;
          }
          const isPart = Boolean(cell.dataset.zoomPart);
          const anim = cell.animate(
            [
              {
                transformOrigin: "0 0",
                transform: isPart
                  ? `translate3d(${flip.dx.toFixed(2)}px, ${flip.dy.toFixed(2)}px, 0)`
                  : `translate3d(${flip.dx.toFixed(2)}px, ${flip.dy.toFixed(2)}px, 0) scale(${flip.sx.toFixed(4)}, ${flip.sy.toFixed(4)})`,
                ...(flip.softFade ? { opacity: 0.72 } : {})
              },
              {
                transformOrigin: "0 0",
                transform: isPart ? "translate3d(0px, 0px, 0)" : "translate3d(0px, 0px, 0) scale(1, 1)",
                ...(flip.softFade ? { opacity: 1 } : {})
              }
            ],
            {
              duration: 240,
              easing: "cubic-bezier(0.22, 1, 0.36, 1)"
            }
          );
          animations.push(anim);
        } else if (!cell.dataset.zoomPart) {
          const anim = cell.animate(
            [
              { opacity: 0.38, transform: "scale(0.94)" },
              { opacity: 1, transform: "scale(1)" }
            ],
            {
              duration: 200,
              easing: "cubic-bezier(0.22, 1, 0.36, 1)"
            }
          );
          animations.push(anim);
        }
      }
      zoomCellAnimationsRef.current = animations;
    }

    liveScrollTopRef.current = element.scrollTop;
    setScrollTop(element.scrollTop);
    saveScrollPosition(scrollPositionKey, element.scrollTop);
  }, [cardMotionRef, layoutAnimate, thumbnailWidth, virtualRows, folderGridOffset, folderWindow, gridPreferences.tileGap, layout,
    mediaOffset, mediaWindow, scrollPositionKey, windowedMedia]);

  // Keep the topmost visible tile pinned when real aspect ratios arrive above the viewport.
  const geometryScrollAnchorRef = useRef<{
    geometry: unknown;
    scrollPositionKey: string | undefined;
    layoutMode: LibraryLayoutMode;
    thumbnailWidth: number;
    viewportWidth: number;
    mediaOffset: number;
    scrollTop: number;
    windowedMedia: boolean;
    anchorIndex: number | null;
    anchorTop: number;
    anchorViewportOffset: number;
  } | null>(null);

  const selectedMediaIdRef = useRef(selectedMediaId);
  selectedMediaIdRef.current = selectedMediaId;
  const slotIndexByIdRef = useRef(slotIndexById);
  slotIndexByIdRef.current = slotIndexById;
  const layoutItemIndexByIdRef = useRef(layoutItemIndexById);
  layoutItemIndexByIdRef.current = layoutItemIndexById;

  const captureGeometryScrollAnchor = useCallback(() => {
    const element = parentRef.current;
    const currentGeometry = windowedMedia ? mediaWindow : layout;
    if (!element) {
      geometryScrollAnchorRef.current = null;
      return;
    }
    const currentPhysical = element.scrollTop;
    const currentLogical = windowedMedia
      ? resolveWindowedMediaScrollCoordinates({
          geometry: mediaWindow,
          mediaOffset,
          scrollTop: currentPhysical,
          viewportHeight: element.clientHeight
        }).logicalMediaScrollTop
      : Math.max(0, currentPhysical - mediaOffset);
    const viewportHeight = Math.max(element.clientHeight, activeMediaEstimatedSegmentSize);
    const viewEnd = currentLogical + viewportHeight;

    // Prefer the selected media item when it is already visible inside the viewport
    // so sidebar toggles and window resizes keep the active subject rock-steady.
    let picked: { index: number; top: number } | null = null;
    const currentSelectedMediaId = selectedMediaIdRef.current;
    if (currentSelectedMediaId !== null) {
      const selectedIndex = windowedMedia || justifiedFullTotal
        ? slotIndexByIdRef.current.get(currentSelectedMediaId)
        : layoutItemIndexByIdRef.current.get(currentSelectedMediaId);
      if (selectedIndex !== undefined) {
        const selectedPlacement = windowedMedia
          ? mediaWindow.resolvePlacement(selectedIndex)
          : layout.placements[selectedIndex];
        if (
          selectedPlacement &&
          selectedPlacement.top + selectedPlacement.frameHeight > currentLogical &&
          selectedPlacement.top < viewEnd
        ) {
          picked = { index: selectedIndex, top: selectedPlacement.top };
        }
      }
    }

    if (picked === null) {
      const candidates: Array<{ index: number; placement: { top: number; frameHeight: number } }> = [];
      if (windowedMedia) {
        const indexes = mediaWindow.itemIndexesInRange(currentLogical, viewEnd);
        for (const index of indexes) {
          const placement = mediaWindow.resolvePlacement(index);
          if (!placement) continue;
          candidates.push({ index, placement });
          if (candidates.length >= 24) break;
        }
      } else if (layout.placements.length > 0 && layout.segments.length > 0) {
        let low = 0;
        let high = layout.segments.length;
        while (low < high) {
          const middle = (low + high) >>> 1;
          const segment = layout.segments[middle]!;
          if (segment.start + segment.size <= currentLogical) low = middle + 1;
          else high = middle;
        }
        for (let segmentIndex = low; segmentIndex < layout.segments.length; segmentIndex += 1) {
          const segment = layout.segments[segmentIndex]!;
          if (segment.start >= viewEnd) break;
          for (const index of segment.itemIndexes) {
            const placement = layout.placements[index];
            if (!placement) continue;
            candidates.push({ index, placement });
          }
          if (candidates.length >= 24) break;
        }
      }
      picked = pickViewportAnchorCandidate(candidates, currentLogical);
    }

    geometryScrollAnchorRef.current =
      picked !== null
        ? {
            geometry: currentGeometry,
            scrollPositionKey,
            layoutMode,
            thumbnailWidth,
            viewportWidth: viewportSize.width,
            mediaOffset,
            scrollTop: currentPhysical,
            windowedMedia,
            anchorIndex: picked.index,
            anchorTop: picked.top,
            anchorViewportOffset: picked.top - currentLogical
          }
        : mediaOffset > 0
          ? {
              geometry: currentGeometry,
              scrollPositionKey,
              layoutMode,
              thumbnailWidth,
              viewportWidth: viewportSize.width,
              mediaOffset,
              scrollTop: currentPhysical,
              windowedMedia,
              anchorIndex: null,
              anchorTop: 0,
              anchorViewportOffset: 0
            }
          : null;
  }, [
    activeMediaEstimatedSegmentSize,
    justifiedFullTotal,
    layout,
    layoutMode,
    mediaOffset,
    mediaWindow,
    scrollPositionKey,
    thumbnailWidth,
    viewportSize.width,
    windowedMedia
  ]);
  refreshGeometryScrollAnchorRef.current = captureGeometryScrollAnchor;

  useLayoutEffect(() => {
    const element = parentRef.current;
    const currentGeometry = windowedMedia ? mediaWindow : layout;
    if (!element) {
      geometryScrollAnchorRef.current = null;
      return;
    }

    const previous = geometryScrollAnchorRef.current;
    const pinnedAnchor = pinnedResizeAnchorRef.current;
    const roundTrip = sidebarRoundTripRef.current;
    const roundTripReturnMatch =
      roundTrip !== null &&
      roundTrip.returnKey === sidebarLayoutTransitionKey &&
      roundTrip.scrollPositionKey === scrollPositionKey &&
      roundTrip.layoutMode === layoutMode &&
      roundTrip.thumbnailWidth === thumbnailWidth &&
      roundTrip.windowedMedia === windowedMedia &&
      Math.abs(viewportSize.width - roundTrip.viewportWidth) <= 1;

    const activeAnchor =
      pinnedAnchor &&
      pinnedAnchor.scrollPositionKey === scrollPositionKey &&
      pinnedAnchor.layoutMode === layoutMode &&
      pinnedAnchor.thumbnailWidth === thumbnailWidth &&
      pinnedAnchor.windowedMedia === windowedMedia
        ? pinnedAnchor
        : previous;

    const viewportWidthChanged =
      previous !== null && previous.viewportWidth !== viewportSize.width;
    const viewportOrOffsetChanged =
      previous !== null &&
      (viewportWidthChanged || previous.mediaOffset !== mediaOffset);
    const sameWidthRatioReflow =
      previous !== null &&
      !viewportOrOffsetChanged &&
      previous.geometry !== currentGeometry &&
      (layoutMode === "adaptive" || layoutMode === "waterfall");

    if (
      roundTripReturnMatch &&
      !fastScrolling &&
      !isScrollingRef.current &&
      !restoringScrollRef.current &&
      !animatingLocateScrollRef.current &&
      zoomAnchor.current === null
    ) {
      const maxScrollTop = Math.max(0, element.scrollHeight - element.clientHeight);
      const restoredPhysical = Math.max(0, Math.min(maxScrollTop, roundTrip.scrollTop));
      if (isViewportResizingRef.current) {
        sidebarRoundTripMatchedRef.current = true;
      } else {
        sidebarRoundTripRef.current = null;
        sidebarRoundTripMatchedRef.current = false;
      }
      if (Math.abs(restoredPhysical - element.scrollTop) >= 1) {
        element.dataset.anchorRebasing = "true";
        if (anchorRebaseFrameRef.current !== 0) {
          window.cancelAnimationFrame(anchorRebaseFrameRef.current);
        }
        compensatingScrollRef.current = false;
        const appliedRestored = applyCompensatingScrollTop(element, restoredPhysical);
        liveScrollTopRef.current = appliedRestored;
        void element.offsetHeight;
        anchorRebaseFrameRef.current = window.requestAnimationFrame(() => {
          anchorRebaseFrameRef.current = 0;
          delete element.dataset.anchorRebasing;
        });
        setScrollTop(appliedRestored);
        saveScrollPosition(scrollPositionKey, appliedRestored);
      }
      if (!isViewportResizingRef.current && !previewCovered) {
        captureGeometryScrollAnchor();
      }
      return;
    }

    if (
      previous &&
      activeAnchor &&
      (viewportOrOffsetChanged || sameWidthRatioReflow) &&
      !fastScrolling &&
      !isScrollingRef.current &&
      !restoringScrollRef.current &&
      !animatingLocateScrollRef.current &&
      zoomAnchor.current === null &&
      previous.scrollPositionKey === scrollPositionKey &&
      previous.layoutMode === layoutMode &&
      previous.thumbnailWidth === thumbnailWidth &&
      previous.windowedMedia === windowedMedia &&
      (element.scrollTop > 1 || activeAnchor.scrollTop > 1)
    ) {
      const nextPlacement =
        activeAnchor.anchorIndex !== null
          ? windowedMedia
            ? mediaWindow.resolvePlacement(activeAnchor.anchorIndex)
            : layout.placements[activeAnchor.anchorIndex]
          : undefined;
      const totalMediaSize = windowedMedia ? mediaWindow.totalSize : layout.totalSize;
      const maxLogical = Math.max(0, totalMediaSize - element.clientHeight);
      const maxPhysical = Math.max(0, element.scrollHeight - element.clientHeight);
      let nextPhysical: number | null = null;

      if (viewportOrOffsetChanged) {
        const baseScrollTop = pinnedAnchor ? activeAnchor.scrollTop : element.scrollTop;
        if (baseScrollTop > activeAnchor.mediaOffset + 1 && nextPlacement) {
          const targetLogical = Math.max(
            0,
            Math.min(maxLogical, nextPlacement.top - activeAnchor.anchorViewportOffset)
          );
          nextPhysical = windowedMedia
            ? windowedPhysicalScrollTopForLogicalMediaScroll({
                geometry: mediaWindow,
                logicalMediaScrollTop: targetLogical,
                mediaOffset,
                viewportHeight: element.clientHeight
              })
            : mediaOffset + targetLogical;
        } else if (baseScrollTop > 1 && activeAnchor.mediaOffset !== mediaOffset) {
          const delta = mediaOffset - activeAnchor.mediaOffset;
          if (
            activeAnchor.mediaOffset > 0 &&
            baseScrollTop >= activeAnchor.mediaOffset - element.clientHeight * 0.5
          ) {
            nextPhysical = Math.max(0, Math.min(maxPhysical, baseScrollTop + delta));
          } else if (viewportWidthChanged && activeAnchor.mediaOffset > 0) {
            nextPhysical = Math.max(
              0,
              Math.min(maxPhysical, Math.round((baseScrollTop / activeAnchor.mediaOffset) * mediaOffset))
            );
          } else if (activeAnchor.mediaOffset === 0) {
            nextPhysical = Math.max(0, Math.min(maxPhysical, baseScrollTop + delta));
          }
        }
      } else if (sameWidthRatioReflow && nextPlacement && element.scrollTop > mediaOffset + 1) {
        const currentLogicalBeforeShift = windowedMedia
          ? resolveWindowedMediaScrollCoordinates({
              geometry: previous.geometry as WindowedMediaGeometry,
              mediaOffset,
              scrollTop: element.scrollTop,
              viewportHeight: element.clientHeight
            }).logicalMediaScrollTop
          : Math.max(0, element.scrollTop - mediaOffset);
        const compensation = computeScrollAnchorCompensation({
          anchorTopBefore: previous.anchorTop,
          anchorTopAfter: nextPlacement.top,
          logicalScrollTopBefore: currentLogicalBeforeShift,
          totalMediaSize,
          viewportHeight: element.clientHeight
        });
        if (compensation.needsCoordinateRebase) {
          nextPhysical = windowedMedia
            ? windowedPhysicalScrollTopForLogicalMediaScroll({
                geometry: mediaWindow,
                logicalMediaScrollTop: compensation.targetLogicalScrollTop,
                mediaOffset,
                viewportHeight: element.clientHeight
              })
            : mediaOffset + compensation.targetLogicalScrollTop;
        }
      }

      if (nextPhysical !== null && Math.abs(nextPhysical - element.scrollTop) >= 1) {
        element.dataset.anchorRebasing = "true";
        if (anchorRebaseFrameRef.current !== 0) {
          window.cancelAnimationFrame(anchorRebaseFrameRef.current);
        }
        const appliedNextPhysical = applyCompensatingScrollTop(element, nextPhysical);
        liveScrollTopRef.current = appliedNextPhysical;
        // Flush styles synchronously while anchorRebasing disables top transition so
        // scrollTop and cell top coordinates rebase on the exact same frame with 0px shift.
        void element.offsetHeight;
        anchorRebaseFrameRef.current = window.requestAnimationFrame(() => {
          anchorRebaseFrameRef.current = 0;
          delete element.dataset.anchorRebasing;
        });
        setScrollTop(appliedNextPhysical);
        saveScrollPosition(scrollPositionKey, appliedNextPhysical);
      }
    }

    if (!isScrollingRef.current && !isViewportResizingRef.current && !previewCovered) {
      captureGeometryScrollAnchor();
    }
  }, [
    captureGeometryScrollAnchor,
    fastScrolling,
    layout,
    layoutMode,
    mediaOffset,
    mediaWindow,
    previewCovered,
    scrollPositionKey,
    sidebarLayoutTransitionKey,
    thumbnailWidth,
    viewportSize.width,
    windowedMedia
  ]);

  const mediaScrollTop = windowedMedia
    ? windowedVirtualization.logicalMediaScrollTop
    : Math.max(0, effectiveScrollTop - mediaOffset);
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
    if (!windowedMedia || !visibleMediaIndexRange || previewCovered || awaitingVirtualScrollSync) {
      return;
    }
    requestViewportWindow(
      aheadMediaIndexRange?.start ?? visibleMediaIndexRange.start,
      aheadMediaIndexRange?.end ?? visibleMediaIndexRange.end
    );
  }, [
    aheadMediaIndexRange?.start,
    aheadMediaIndexRange?.end,
    awaitingVirtualScrollSync,
    previewCovered,
    requestViewportWindow,
    visibilityRecoveryToken,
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

  const selectedMediaPending = useMemo(() => {
    if (selectedMediaId === null) return false;
    const item = loadedMediaById.get(selectedMediaId);
    return item ? shouldRefreshThumbnailState(item, thumbnailStatesByMediaId[selectedMediaId]) : false;
  }, [loadedMediaById, selectedMediaId, thumbnailStatesByMediaId]);

  const hasVisiblePending = useMemo(
    () =>
      selectedMediaPending ||
      visiblePriorityMediaIds.some((mediaId) => {
        const item = loadedMediaById.get(mediaId);
        return item ? shouldRefreshThumbnailState(item, thumbnailStatesByMediaId[mediaId]) : false;
      }),
    [loadedMediaById, selectedMediaPending, thumbnailStatesByMediaId, visiblePriorityMediaIds]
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

  const selectedMediaLoaded = selectedMediaId !== null && loadedMediaById.has(selectedMediaId);

  useEffect(() => {
    if (fastScrolling || previewCovered) return;
    if (selectedMediaLoaded && selectedMediaId !== null) {
      onRequestThumbnailStates([selectedMediaId], "selected");
    }
    if (visiblePriorityMediaIds.length === 0) return;
    onRequestThumbnailStates(visiblePriorityMediaIds, "visible");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    fastScrolling,
    onRequestThumbnailStates,
    previewCovered,
    selectedMediaId,
    selectedMediaLoaded,
    visibilityRecoveryToken,
    visiblePriorityMediaKey,
    visibleMediaSignatureKey
  ]);

  useEffect(() => {
    if (fastScrolling || previewCovered) return;
    const timer = window.setTimeout(() => {
      onRequestThumbnailStates(aheadPriorityMediaIds, "ahead");
    }, AHEAD_REQUEST_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [
    fastScrolling,
    previewCovered,
    visibilityRecoveryToken,
    aheadPriorityMediaKey,
    aheadMediaSignatureKey,
    onRequestThumbnailStates
  ]);

  // Decode neighbors at lower priority while the viewport is stable.
  useEffect(() => {
    if (fastScrolling || previewCovered || aheadPriorityMediaIds.length === 0) return;
    for (const mediaId of aheadPriorityMediaIds) {
      const item = loadedMediaById.get(mediaId);
      if (!item) {
        continue;
      }
      const polledReady = thumbnailStatesByMediaId[mediaId]?.state === "ready";
      prefetchThumbnailBlob(item, { resourcePriority: "ahead", assumeReady: polledReady });
    }
  }, [fastScrolling, previewCovered, visibilityRecoveryToken, aheadPriorityMediaKey, aheadMediaSignatureKey, aheadReadyStateKey]);

  useEffect(() => {
    if (fastScrolling || previewCovered || (!hasVisiblePending && !hasAheadPending)) {
      return;
    }

    const baseDelayMs = hasVisiblePending
      ? VISIBLE_THUMBNAIL_REPOLL_MS
      : AHEAD_THUMBNAIL_REPOLL_MS;
    let attempt = 0;
    // Check the first visible batch promptly, then gently back off while items
    // remain queued (getThumbnailStates already performs server-side waitMs=200).
    const poll = () => {
      if (!document.hidden) {
        if (hasVisiblePending) {
          if (selectedMediaPending && selectedMediaId !== null) {
            onRequestThumbnailStates([selectedMediaId], "selected");
          }
          if (visiblePriorityMediaIds.length > 0) {
            onRequestThumbnailStates(visiblePriorityMediaIds, "visible");
          }
        } else if (hasAheadPending) {
          onRequestThumbnailStates(aheadPriorityMediaIds, "ahead");
        }
      }
      attempt += 1;
      const nextDelayMs = hasVisiblePending
        ? Math.min(1500, Math.round(baseDelayMs * Math.pow(1.4, Math.min(attempt, 4))))
        : baseDelayMs;
      timer = window.setTimeout(poll, nextDelayMs);
    };
    let timer = window.setTimeout(poll, hasVisiblePending ? Math.round(baseDelayMs * 0.6) : baseDelayMs);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    aheadPriorityMediaKey,
    aheadMediaSignatureKey,
    fastScrolling,
    hasAheadPending,
    hasVisiblePending,
    onRequestThumbnailStates,
    previewCovered,
    selectedMediaId,
    selectedMediaPending,
    visibilityRecoveryToken,
    visiblePriorityMediaKey,
    visibleMediaSignatureKey
  ]);

  const gridStyle = useMemo<MediaGridCssVariables>(
    () => ({
      "--library-tile-label-gap": `${gridPreferences.labelGap}px`,
      "--library-tile-label-height": `${labelBlockHeight}px`,
      "--library-tile-label-line-height": `${gridPreferences.labelLineHeight}px`,
      "--subfolder-edge-shadow-alpha": `${gridPreferences.folderEdgeShadowAlpha / 100}`,
      "--subfolder-label-gap": "0px",
      "--subfolder-label-line-height": `${gridPreferences.labelLineHeight}px`,
      "--subfolder-label-height": "0px",
      "--subfolder-cover-height": `${folderWindow.coverHeight}px`,
      "--subfolder-row-gap": "0px",
      "--subfolder-tile-gap": `${gridPreferences.tileGap}px`
    }),
    [
      labelBlockHeight,
      folderWindow.coverHeight,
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
    if (
      !previewCovered &&
      !awaitingVirtualScrollSync &&
      exactRenderedStart !== null &&
      exactRenderedEnd !== null
    ) {
      requestViewportWindow(exactRenderedStart, exactRenderedEnd);
    }
  }, [
    exactRenderedStart,
    exactRenderedEnd,
    awaitingVirtualScrollSync,
    previewCovered,
    requestViewportWindow,
    visibilityRecoveryToken
  ]);
  // Justified/masonry full-total prefetch: the rendered placement indices are
  // absolute slot indices, so request the media window covering the visible
  // range plus an ahead overscan. This loads real thumbnails before they scroll
  // into view, so the estimated-ratio placeholders are replaced without a
  // visible reflow.
  const justifiedPrefetchRange = useMemo(() => {
    if (!justifiedFullTotal || awaitingVirtualScrollSync || renderedPlacementIndexes.length === 0) {
      return null;
    }
    let min = Infinity;
    let max = -Infinity;
    let firstMissing = Infinity;
    for (const index of renderedPlacementIndexes) {
      if (index < min) min = index;
      if (index > max) max = index;
      if (!mediaSlots?.has(index) && index < firstMissing) {
        firstMissing = index;
      }
    }
    if (min === Infinity) return null;
    const span = Math.max(1, max - min + 1);
    const start = firstMissing !== Infinity ? firstMissing : min;
    return {
      start: Math.max(0, start),
      end: Math.min(mediaItemCount, Math.max(start + 1, max + 1 + span))
    };
  }, [justifiedFullTotal, awaitingVirtualScrollSync, renderedPlacementIndexes, mediaItemCount, mediaSlots]);
  const justifiedPrefetchKey = justifiedPrefetchRange
    ? `${justifiedPrefetchRange.start}:${justifiedPrefetchRange.end}`
    : null;
  useEffect(() => {
    if (!justifiedFullTotal || !justifiedPrefetchRange || previewCovered || awaitingVirtualScrollSync) {
      return;
    }
    requestViewportWindow(justifiedPrefetchRange.start, justifiedPrefetchRange.end);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    justifiedFullTotal,
    awaitingVirtualScrollSync,
    previewCovered,
    requestViewportWindow,
    justifiedPrefetchKey,
    visibilityRecoveryToken
  ]);
  const renderedFolderSegmentIndexes = virtualItems
    .map((item) => resolveVirtualSegment(item.index))
    .filter((segment): segment is Extract<VirtualSegment, { type: "folder-row" }> =>
      segment?.type === "folder-row"
    )
    .map((segment) => segment.folderSegmentIndex);
  const renderedFolderIndexes =
    renderedFolderSegmentIndexes.length > 0
      ? renderedFolderSegmentIndexes.flatMap((rowIndex) =>
          resolveFolderWindowRowItems(rowIndex, folderWindow, folderSection?.itemCount ?? 0)
        )
      : [];
  const visibleFolderIndexes = useMemo(() => {
    if (
      !folderSection ||
      folderSection.collapsed ||
      folderWindow.rowStep <= 0 ||
      folderWindow.columnCount <= 0 ||
      folderWindow.rowCount <= 0 ||
      folderWindow.totalSize <= 0
    ) {
      return [];
    }

    const folderVisibleStart = Math.max(0, effectiveScrollTop - folderGridOffset);
    const folderVisibleEnd = Math.min(
      folderWindow.totalSize,
      Math.max(0, effectiveScrollTop + viewportSize.height - folderGridOffset)
    );
    if (folderVisibleEnd <= folderVisibleStart) {
      return [];
    }

    const rowOverhang = Math.max(0, folderWindow.frameHeight - folderWindow.rowStep);
    const startRow = Math.max(
      0,
      Math.floor(Math.max(0, folderVisibleStart - rowOverhang) / folderWindow.rowStep)
    );
    const endRow = Math.min(
      folderWindow.rowCount - 1,
      Math.floor(Math.max(folderVisibleStart, folderVisibleEnd - 1) / folderWindow.rowStep)
    );
    const indexes: number[] = [];
    for (let rowIndex = startRow; rowIndex <= endRow; rowIndex += 1) {
      indexes.push(...resolveFolderWindowRowItems(rowIndex, folderWindow, folderSection.itemCount));
    }
    return indexes;
  }, [
    effectiveScrollTop,
    folderGridOffset,
    folderSection,
    folderWindow,
    viewportSize.height
  ]);
  const prioritizedRenderedFolderIndexes = useMemo(
    () => folderCoverWindow(visibleFolderIndexes, renderedFolderIndexes, folderWindow.columnCount, fastScrolling),
    [visibleFolderIndexes, renderedFolderIndexes, folderWindow.columnCount, fastScrolling]
  );
  const renderedFolderIndexKey = prioritizedRenderedFolderIndexes.join(":");

  useEffect(() => {
    if (
      awaitingVirtualScrollSync ||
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
    awaitingVirtualScrollSync,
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

    const totalPlacements = justifiedFullTotal ? layout.placements.length : layoutItems.length;
    if (totalPlacements === 0) return;
    const currentIndex =
      selectedMediaId !== null
        ? (justifiedFullTotal
            ? slotIndexById.get(selectedMediaId)
            : layoutItemIndexById.get(selectedMediaId)) ?? 0
        : 0;
    const nextIndex =
      layoutMode !== "waterfall" && (direction === "left" || direction === "right")
        ? Math.max(
            0,
            Math.min(totalPlacements - 1, currentIndex + (direction === "right" ? 1 : -1))
          )
        : findDirectionalNeighborIndex(layout.placements, currentIndex, direction);
    selectIndex(nextIndex);
  }

  function selectIndex(index: number) {
    const placement = layout.placements[index];
    if (!placement) return;
    const item = justifiedFullTotal
      ? (placement.item ?? mediaSlots?.get(index))
      : layoutItems[index];

    if (item) {
      onSelect(item.id);
    } else if (justifiedFullTotal) {
      onRequestMediaWindow?.(index, Math.min(mediaItemCount, index + 24));
    } else {
      return;
    }
    const segmentIndex = segmentIndexForPlacement(index);
    const virtualSegmentIndex =
      segmentIndex !== undefined ? resolveMediaVirtualSegmentIndex(segmentIndex) : undefined;
    if (virtualSegmentIndex !== undefined) {
      virtualRows.scrollToIndex(virtualSegmentIndex, { align: "auto" });
    }
    const element = parentRef.current;
    if (!element) {
      return;
    }
    const nextScrollTop = resolvePhysicalLocateScrollTop({
      placement: { top: placement.top, height: placement.frameHeight },
      mediaOffset,
      currentScrollTop: element.scrollTop,
      viewportHeight: element.clientHeight,
      totalMediaSize: layout.totalSize,
      animated: false,
      preserveIfVisible: true
    });
    if (Math.abs(nextScrollTop - element.scrollTop) >= 0.5) {
      scrollPersistenceUnlockedRef.current = true;
      element.scrollTop = nextScrollTop;
      liveScrollTopRef.current = element.scrollTop;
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
    const coords = resolveWindowedMediaScrollCoordinates({
      geometry: mediaWindow,
      mediaOffset,
      scrollTop: element.scrollTop,
      viewportHeight: element.clientHeight
    });
    const currentPhysicalTop = coords.mediaRenderOffset + placement.top;
    const currentPhysicalBottom = currentPhysicalTop + placement.frameHeight;
    const alreadyVisible =
      currentPhysicalTop >= element.scrollTop - 1 &&
      currentPhysicalBottom <= element.scrollTop + element.clientHeight + 1;
    if (alreadyVisible) {
      return;
    }
    const logicalScrollTop = resolveScrollTopForPlacement(
      placement,
      element.clientHeight,
      coords.logicalMediaScrollTop,
      mediaWindow.totalSize
    );
    const nextScrollTop = windowedPhysicalScrollTopForLogicalMediaScroll({
      geometry: mediaWindow,
      logicalMediaScrollTop: logicalScrollTop,
      mediaOffset,
      viewportHeight: element.clientHeight
    });
    if (Math.abs(nextScrollTop - element.scrollTop) >= 0.5) {
      scrollPersistenceUnlockedRef.current = true;
      element.scrollTop = nextScrollTop;
      liveScrollTopRef.current = element.scrollTop;
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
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
    } else if (
      event.key === "Home" &&
      (windowedMedia ? mediaItemCount > 0 : justifiedFullTotal ? layout.placements.length > 0 : Boolean(layoutItems[0]))
    ) {
      event.preventDefault();
      if (windowedMedia) selectWindowedIndex(0);
      else selectIndex(0);
    } else if (
      event.key === "End" &&
      (windowedMedia
        ? mediaItemCount > 0
        : justifiedFullTotal
          ? layout.placements.length > 0
          : Boolean(layoutItems[layoutItems.length - 1]))
    ) {
      event.preventDefault();
      if (windowedMedia) selectWindowedIndex(mediaItemCount - 1);
      else selectIndex((justifiedFullTotal ? layout.placements.length : layoutItems.length) - 1);
    } else if ((event.key === "Enter" || event.key === " ") && selectedMediaId !== null) {
      event.preventDefault();
      onOpenPreview(selectedMediaId);
    }
  }

  const sectionHeaderOverscanPx = Math.max(viewportSize.height, 600);
  const contentHeaderVisible =
    Boolean(contentHeader) &&
    contentHeaderOffset + contentHeaderHeight >= effectiveScrollTop - sectionHeaderOverscanPx &&
    contentHeaderOffset <= effectiveScrollTop + Math.max(viewportSize.height, 600) + sectionHeaderOverscanPx;
  const emptyRowVisible =
    mediaItemCount === 0 &&
    emptyContent !== undefined &&
    mediaOffset + EMPTY_ROW_HEIGHT >= effectiveScrollTop - sectionHeaderOverscanPx &&
    mediaOffset <= effectiveScrollTop + Math.max(viewportSize.height, 600) + sectionHeaderOverscanPx;

  const handleGridBackgroundClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (!onBackgroundClick || event.defaultPrevented || event.button !== 0) {
        return;
      }
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      if (
        target.closest(
          '.media-tile, .subfolder-card, .virtual-grid-section-header, button, a, input, select, textarea, label, [role="button"], [contenteditable="true"]'
        )
      ) {
        return;
      }
      onBackgroundClick();
    },
    [onBackgroundClick]
  );

  return (
    <div
      aria-label={`Media ${layoutMode} view`}
      aria-description="按住 Ctrl 滚动滚轮可调整缩略图大小"
      data-layout-animate={layoutAnimate ? "true" : "false"}
      data-thumbnail-width={thumbnailWidth}
      aria-busy={loading || loadingMore}
      className={`virtual-grid virtual-grid--${layoutMode}${mediaItemCount === 0 ? " media-grid-empty-shell" : ""}`}
      ref={parentRef}
      role="grid"
      style={gridStyle}
      tabIndex={0}
      onClick={handleGridBackgroundClick}
      onKeyDown={handleKeyDown}
    >
      <div
        className="virtual-grid-spacer"
        data-view-transition={
          viewTransition && viewTransition.scope !== "content" ? viewTransition.phase : "idle"
        }
        style={{
          height: windowedMedia
            ? windowedVirtualization.spacerSize
            : exactSpacerSize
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
            const slot = resolveFolderWindowCellSlot(
              placement.itemIndex,
              folderWindow,
              folderSection?.itemCount ?? 0
            );
            const folderRowIndex = slot.rowIndex;
            const rowStart = slot.isRowStart;
            const rowEnd = slot.isRowEnd;
              const folderKey = folderSection.getFolderKey
                ? folderSection.getFolderKey(placement.itemIndex)
                : placement.itemIndex;
              return (
                <div
                  className={`folder-gridcell${rowStart ? " folder-gridcell--row-start" : ""}${rowEnd ? " folder-gridcell--row-end" : ""}`}
                  key={`folder-${folderKey}`}
                  data-folder-key={String(folderKey)}
                  data-folder-row={folderRowIndex}
                  data-folder-stacked={folderCoverStacked ? "true" : undefined}
                  data-newly-expanded={
                    folderSection.isNewlyExpanded?.(placement.itemIndex) ? "true" : undefined
                  }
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

        <div
          className="virtual-grid-content-layer"
          data-view-transition={
            viewTransition?.scope === "content" ? viewTransition.phase : "idle"
          }
        >
        {contentHeaderVisible ? (
          <div
            className="virtual-grid-section-header virtual-grid-content-header"
            data-zoom-part="content-header"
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

        {emptyRowVisible ? (
          <div
            className="virtual-grid-empty-row"
            data-zoom-part="empty-row"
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
              data-media-id={item ? item.id : undefined}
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
                    animatedPlaybackAllowed={!previewCovered && !fastScrolling}
                    hoverPlaybackEnabled={hoverPlaybackEnabled}
                    inlineRename={
                      inlineRename &&
                      inlineRename.surface === "grid" &&
                      inlineRename.target.kind === "file" &&
                      inlineRename.target.file.id === item.id
                        ? inlineRename
                        : null
                    }
                    item={item}
                    layoutMode={layoutMode}
                    mediaIndex={mediaIndex}
                    onContextMenu={onContextMenu}
                    onLocateFolder={onLocateFolder}
                    onMeasureDimensions={handleMeasureMediaDimensions}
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
              data-media-id={item.id}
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
                  animatedPlaybackAllowed={!previewCovered && !fastScrolling}
                  hoverPlaybackEnabled={hoverPlaybackEnabled}
                  inlineRename={
                    inlineRename &&
                    inlineRename.surface === "grid" &&
                    inlineRename.target.kind === "file" &&
                    inlineRename.target.file.id === item.id
                      ? inlineRename
                      : null
                  }
                  item={item}
                  layoutMode={layoutMode}
                  mediaIndex={placement.itemIndex}
                  onContextMenu={onContextMenu}
                  onLocateFolder={onLocateFolder}
                  onMeasureDimensions={handleMeasureMediaDimensions}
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
    </div>
  );
}

interface MediaTileProps {
  animatedPlaybackAllowed: boolean;
  hoverPlaybackEnabled: boolean;
  inlineRename?: InlineRenameSession | null;
  item: MediaRecord;
  layoutMode: LibraryLayoutMode;
  mediaIndex: number;
  onSelect: (mediaId: number) => void;
  onOpenPreview: (mediaId: number) => void;
  onRequestThumbnailStates: (mediaIds: number[], priority: ThumbnailRequestPriority) => void;
  onContextMenu?: (event: { item: MediaRecord; x: number; y: number; shiftKey: boolean }) => void;
  onLocateFolder: (folderId: number) => void;
  onMeasureDimensions: OnMeasureMediaDimensions;
  placement: { frameHeight: number; thumbHeight: number; thumbWidth: number; width: number };
  selected: boolean;
  thumbnail?: ThumbnailResponse;
  thumbnailLoadPriority: TileThumbnailPriority;
}

function areMediaTilePropsEqual(previous: MediaTileProps, next: MediaTileProps): boolean {
  const animatedCandidate = isAnimatedThumbnailCandidate(next.item);
  if (
    animatedCandidate &&
    (previous.animatedPlaybackAllowed !== next.animatedPlaybackAllowed ||
      previous.thumbnailLoadPriority !== next.thumbnailLoadPriority)
  ) {
    return false;
  }
  const priorityChanged = previous.thumbnailLoadPriority !== next.thumbnailLoadPriority;
  if (priorityChanged) {
    const readyAndWarm =
      previous.selected === next.selected &&
      previous.thumbnail === next.thumbnail &&
      previous.item === next.item &&
      previous.thumbnailLoadPriority !== "deferred" &&
      next.thumbnailLoadPriority !== "deferred" &&
      (next.thumbnail?.state === "ready" ||
        normalizeMediaThumbnailState(next.item.thumbnailState) === "ready");
    if (!readyAndWarm) {
      return false;
    }
  }
  return (
    previous.hoverPlaybackEnabled === next.hoverPlaybackEnabled &&
    previous.inlineRename === next.inlineRename &&
    previous.item === next.item &&
    previous.layoutMode === next.layoutMode &&
    previous.mediaIndex === next.mediaIndex &&
    previous.onSelect === next.onSelect &&
    previous.onOpenPreview === next.onOpenPreview &&
    previous.onRequestThumbnailStates === next.onRequestThumbnailStates &&
    previous.onContextMenu === next.onContextMenu &&
    previous.onLocateFolder === next.onLocateFolder &&
    previous.onMeasureDimensions === next.onMeasureDimensions &&
    previous.selected === next.selected &&
    previous.thumbnail === next.thumbnail &&
    previous.placement.frameHeight === next.placement.frameHeight &&
    previous.placement.thumbHeight === next.placement.thumbHeight &&
    previous.placement.thumbWidth === next.placement.thumbWidth &&
    previous.placement.width === next.placement.width
  );
}

const MediaTile = memo(function MediaTile({
  animatedPlaybackAllowed,
  hoverPlaybackEnabled,
  inlineRename = null,
  item,
  layoutMode,
  mediaIndex,
  onSelect,
  onOpenPreview,
  onRequestThumbnailStates,
  onContextMenu,
  onLocateFolder,
  onMeasureDimensions,
  placement,
  selected,
  thumbnail,
  thumbnailLoadPriority
}: MediaTileProps) {
  const listMode = layoutMode === "list";
  const isRenaming = Boolean(inlineRename);
  const thumbnailState = thumbnail?.state ?? normalizeMediaThumbnailState(item.thumbnailState);
  const mediaDrag = useContext(MediaDrag);
  const libraryDrag = useLibraryDrag();
  const usesPluginDrag = Boolean(mediaDrag?.accepts(item));
  const usesLibraryDrag = !usesPluginDrag && Boolean(libraryDrag);
  const draggable = (usesPluginDrag || usesLibraryDrag) && !isRenaming;
  const dragging = usesLibraryDrag && Boolean(libraryDrag?.isDraggingFile(item.id));
  const prioritizeSelectedMedia = () => {
    onRequestThumbnailStates([item.id], "selected");
  };

  return (
    <div
      aria-label={`Select ${item.name}; press Enter or Space, or double-click, to open preview`}
      className={selected ? `media-tile media-tile--${layoutMode} selected` : `media-tile media-tile--${layoutMode}`}
      data-media-id={item.id}
      data-media-index={mediaIndex}
      data-thumb-state={thumbnailState}
      data-dragging={dragging ? "true" : undefined}
      data-interactive-pointer-target-selector=".tile-thumb"
      draggable={draggable || undefined}
      onPointerDown={usesLibraryDrag ? () => libraryDrag?.warmFilePath(item) : undefined}
      onDragStart={
        usesPluginDrag && mediaDrag
          ? (event) => {
              if (
                event.target instanceof Element &&
                event.target.closest("[data-card-overlay-button='true']")
              ) {
                event.preventDefault();
                return;
              }
              stopVideoHover();
              mediaDrag.start(item, event.dataTransfer);
            }
          : usesLibraryDrag && libraryDrag
            ? (event) => {
                if (
                  event.target instanceof Element &&
                  event.target.closest("[data-card-overlay-button='true']")
                ) {
                  event.preventDefault();
                  return;
                }
                stopVideoHover();
                libraryDrag.beginFileDrag(item, event, event.currentTarget);
              }
            : undefined
      }
      onDragEnd={usesLibraryDrag && libraryDrag ? () => libraryDrag.endDrag() : undefined}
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
              gap: 0,
              height: placement.frameHeight,
              padding: 0,
              width: "100%"
            }
      }
    >
      <div
        className="media-tile-thumb-shell"
        style={{
          height: placement.thumbHeight,
          width: listMode ? placement.thumbWidth : "100%",
          maxWidth: "100%"
        }}
      >
        <ThumbnailStateView
          key={mediaThumbnailContentSignature(item)}
          item={item}
          layoutMode={layoutMode}
          onMeasureDimensions={onMeasureDimensions}
          selected={selected}
          thumbnail={thumbnail}
          thumbnailLoadPriority={thumbnailLoadPriority}
          thumbHeight={placement.thumbHeight}
          thumbWidth={placement.thumbWidth}
        />
        {isAnimatedThumbnailCandidate(item) && (
          <AnimatedThumbnailPlayback
            active={
              animatedPlaybackAllowed &&
              (thumbnailLoadPriority === "visible" || thumbnailLoadPriority === "selected")
            }
            item={item}
            onMeasureDimensions={(width, height) =>
              onMeasureDimensions(
                item.id,
                mediaThumbnailContentSignature(item),
                width,
                height,
                true
              )
            }
          />
        )}
        {hoverPlaybackEnabled && mediaPreviewKind(item) === "original-video" && (
          <VideoThumbnailHover
            item={item}
            onMeasureDimensions={(width, height) =>
              onMeasureDimensions(
                item.id,
                mediaThumbnailContentSignature(item),
                width,
                height,
                true
              )
            }
          />
        )}
        {!listMode && <span aria-hidden="true" className="thumbnail-card-sheen" />}
        <FileFormatBadge file={item} />
        <button
          aria-label={`Locate ${item.name} in folder`}
          className="media-tile-locate-button"
          data-card-overlay-button="true"
          data-interactive-pointer-target="true"
          draggable={false}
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
          onDragStart={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onMouseDown={(event) => {
            event.stopPropagation();
          }}
          onPointerDown={(event) => {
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
          {isRenaming && inlineRename ? (
            <InlineRenameInput
              busy={inlineRename.busy}
              currentName={item.name}
              kind="file"
              onCancel={inlineRename.onCancel}
              onSubmit={inlineRename.onSubmit}
              serverError={inlineRename.serverError}
              variant="list"
            />
          ) : (
            <div
              className="tile-label tile-label--list"
              style={{
                height: "auto",
                marginTop: 0,
                textAlign: "left",
                whiteSpace: "nowrap"
              }}
            >
              {item.name}
            </div>
          )}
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
          >
            {mediaMetadataSummary(item)}
          </div>
        </div>
      ) : (
        <div className="tile-caption">
          {isRenaming && inlineRename ? (
            <InlineRenameInput
              busy={inlineRename.busy}
              currentName={item.name}
              kind="file"
              onCancel={inlineRename.onCancel}
              onSubmit={inlineRename.onSubmit}
              serverError={inlineRename.serverError}
              variant="grid"
            />
          ) : (
            <div className="tile-label">
              {item.name}
            </div>
          )}
        </div>
      )}
    </div>
  );
}, areMediaTilePropsEqual);

function MediaTileSkeleton({
  layoutMode,
  placement
}: {
  layoutMode: LibraryLayoutMode;
  placement: { frameHeight: number; thumbHeight: number; thumbWidth: number; width: number };
}) {
  const listMode = layoutMode === "list";
  return (
    <div
      aria-hidden="true"
      className={`media-tile media-tile--${layoutMode} skeleton`}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 0,
        height: placement.frameHeight,
        width: "100%"
      }}
    >
      <div
        className="tile-thumb tile-thumb-loading"
        style={{
          height: placement.thumbHeight,
          width: listMode ? placement.thumbWidth : "100%"
        }}
      />
      <div className="tile-caption">
        <span className="tile-label" />
      </div>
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
  onMeasureDimensions,
  selected,
  thumbnail,
  thumbnailLoadPriority,
  thumbHeight,
  thumbWidth
}: {
  item: MediaRecord;
  layoutMode: LibraryLayoutMode;
  onMeasureDimensions: OnMeasureMediaDimensions;
  selected: boolean;
  thumbnail?: ThumbnailResponse;
  thumbnailLoadPriority: TileThumbnailPriority;
  thumbHeight: number;
  thumbWidth: number;
}) {
  const contentSignature = mediaThumbnailContentSignature(item);
  const rowState = normalizeMediaThumbnailState(item.thumbnailState);
  const state = thumbnail?.state ?? rowState;
  const previewPlaceholderUrl = previewPlaceholderDataUrl(item);
  const hasLiveReadyThumbnail = thumbnail?.state === "ready" && thumbnail.updatedAt !== null;
  // Decoded images remain available during fast scrolling, even before a state refresh.
  const hasCachedThumbnailBlob =
    readCachedThumbnailObjectUrl(
      thumbnailObjectUrlCacheKey(item.id, contentSignature, null)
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
        contentSignature={contentSignature}
        onMeasureDimensions={onMeasureDimensions}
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
        contentSignature={contentSignature}
        fileId={item.id}
        onMeasureDimensions={onMeasureDimensions}
        src={previewPlaceholderUrl}
        style={presentationStyle}
      />
    );
  }

  const isEmptyWithoutCover = item.size === 0 && !item.customThumbnailVersion;

  if (
    allowOriginalFallback &&
    !isEmptyWithoutCover &&
    isLikelyImageMedia(item) &&
    state !== "failed" &&
    state !== "unavailable"
  ) {
    return (
      <OriginalFallbackThumbnail
        alt={item.name}
        className={`tile-thumb tile-thumb--${layoutMode}`}
        contentSignature={contentSignature}
        fallbackUrl={previewPlaceholderUrl}
        onMeasureDimensions={onMeasureDimensions}
        skippedSmall={state === "skipped_small"}
        item={item}
        requestPriority={requestPriority}
        resourcePriority={originalFallbackResourcePriority}
        style={presentationStyle}
      />
    );
  }

  if (state === "failed" || isEmptyWithoutCover) {
    return (
      <div
        className={`tile-thumb tile-thumb-failed tile-thumb--${layoutMode}`}
        data-thumb-failure-reason={isEmptyWithoutCover ? "empty" : "corrupt"}
        style={presentationStyle}
        title={isEmptyWithoutCover ? "空文件 (0 B)" : "文件已损坏或无法生成缩略图"}
      >
        <FileFormatArtwork file={item} />
        <ThumbnailInteractionRing />
      </div>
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
    aspectRatio: "auto",
    height: "100%",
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
  const parts = [fileTypeLabel(item)];
  if (item.width && item.height) parts.push(`${item.width} × ${item.height}`);
  parts.push(formatByteSize(item.size));
  return parts.join(" · ");
}

function PlaceholderThumbnail({
  alt,
  className,
  contentSignature,
  fileId,
  onMeasureDimensions,
  src,
  style
}: {
  alt: string;
  className: string;
  contentSignature: string;
  fileId: number;
  onMeasureDimensions: OnMeasureMediaDimensions;
  src: string;
  style: CSSProperties;
}) {
  return (
    <div className={className} data-preview-placeholder="grid" style={style}>
      <img
        alt={alt}
        className="tile-thumb-image"
        decoding="async"
        draggable={false}
        loading="eager"
        onLoad={(event) => {
          const img = event.currentTarget;
          if (img.naturalWidth >= 8 && img.naturalHeight >= 8) {
            onMeasureDimensions(fileId, contentSignature, img.naturalWidth, img.naturalHeight, false);
          }
        }}
        src={src}
      />
      <ThumbnailInteractionRing />
    </div>
  );
}

function OriginalFallbackThumbnail({
  alt,
  className,
  contentSignature,
  fallbackUrl,
  onMeasureDimensions,
  skippedSmall,
  item,
  requestPriority,
  resourcePriority,
  style
}: {
  alt: string;
  className: string;
  contentSignature: string;
  fallbackUrl: string | null;
  onMeasureDimensions: OnMeasureMediaDimensions;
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
  const onMeasureRef = useRef(onMeasureDimensions);
  const contentSignatureRef = useRef(contentSignature);
  const objectUrlRef = useRef<string | null>(src);
  const renderedEpochRef = useRef(fallbackToken.epoch);
  itemRef.current = item;
  onMeasureRef.current = onMeasureDimensions;
  contentSignatureRef.current = contentSignature;
  // Fade in only when the image was NOT already available at mount. During a scan
  // most visible tiles render through this original-decode fallback (the WebP
  // thumbnail is still pending), so without this the "pale -> image" appearance
  // never fades. A tile scrolling back in with its object URL still cached renders
  // instantly (no re-flash); the later fallback -> ready WebP swap does not re-fade
  // because ReadyThumbnail seeds its src from this same cached original URL.
  const shouldFadeInRef = useRef(src === null);
  const fade = useThumbnailFade(Boolean(src) && !error, shouldFadeInRef.current);

  useEffect(() => {
    const img = fade.imgRef.current;
    if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      onMeasureRef.current(
        itemRef.current.id,
        contentSignatureRef.current,
        img.naturalWidth,
        img.naturalHeight,
        true
      );
    }
  }, [src, contentSignature, fade.imgRef]);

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

        void preloadImageObjectUrl(nextObjectUrl)
          .then(() => {
            const dimensions = readDecodedImageDimensions(nextObjectUrl);
            if (!revoked && dimensions && dimensions.width > 0 && dimensions.height > 0) {
              onMeasureRef.current(
                itemRef.current.id,
                contentSignatureRef.current,
                dimensions.width,
                dimensions.height,
                true
              );
            }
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
      return (
        <PlaceholderThumbnail
          alt={alt}
          className={className}
          contentSignature={contentSignature}
          fileId={item.id}
          onMeasureDimensions={onMeasureDimensions}
          src={fallbackUrl}
          style={style}
        />
      );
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
      return (
        <PlaceholderThumbnail
          alt={alt}
          className={className}
          contentSignature={contentSignature}
          fileId={item.id}
          onMeasureDimensions={onMeasureDimensions}
          src={fallbackUrl}
          style={style}
        />
      );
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
      <ThumbnailFadeUnderlay active={fade.fadeActive} fallbackUrl={fallbackUrl} file={item} />
      <img
        alt={alt}
        className={
          shouldFadeInRef.current ? "tile-thumb-image tile-thumb-image--fade" : "tile-thumb-image"
        }
        decoding="async"
        draggable={false}
        loading="eager"
        onAnimationEnd={fade.onAnimationEnd}
        onError={() => setError(true)}
        onLoad={(event) => {
          const img = event.currentTarget;
          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
            onMeasureRef.current(
              itemRef.current.id,
              contentSignatureRef.current,
              img.naturalWidth,
              img.naturalHeight,
              true
            );
          }
          fade.onLoad();
        }}
        ref={fade.imgRef}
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
  onMeasureDimensions,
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
  onMeasureDimensions: OnMeasureMediaDimensions;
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
  const originalBridgeToken = captureOriginalFallbackObjectUrlToken(file);
  const originalBridgeUrl = readCachedOriginalFallbackObjectUrl(originalBridgeToken);
  const [src, setSrc] = useState<string | null>(
    () => readCachedThumbnailObjectUrl(cacheKey) ?? originalBridgeUrl
  );
  const [error, setError] = useState(false);
  const [retryToken, setRetryToken] = useState(0);
  const onMeasureRef = useRef(onMeasureDimensions);
  onMeasureRef.current = onMeasureDimensions;
  const objectUrlRef = useRef<string | null>(src);
  const cacheOwnsObjectUrlRef = useRef(src !== null);
  const renderedEpochRef = useRef(originalBridgeToken.epoch);
  // Fade in only when the image was NOT already available at mount. A tile that
  // scrolls back into view with its object URL still cached renders instantly
  // (no fade, no placeholder re-flash); a freshly fetched thumbnail fades in.
  const shouldFadeInRef = useRef(src === null);
  const fade = useThumbnailFade(Boolean(src) && !error, shouldFadeInRef.current);

  useEffect(() => {
    const img = fade.imgRef.current;
    if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      onMeasureRef.current(fileId, contentSignature, img.naturalWidth, img.naturalHeight, true);
    }
  }, [src, fileId, contentSignature, fade.imgRef]);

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

        void preloadImageObjectUrl(nextObjectUrl)
          .then(() => {
            if (revoked) {
              adoptThumbnailObjectUrl(cacheKey, nextObjectUrl, blob.size);
              objectUrl = null;
              return;
            }
            const dimensions = readDecodedImageDimensions(nextObjectUrl);
            if (dimensions && dimensions.width > 0 && dimensions.height > 0) {
              onMeasureRef.current(
                fileId,
                contentSignature,
                dimensions.width,
                dimensions.height,
                true
              );
            }
            commitObjectUrl();
          })
          .catch(() => {
            if (objectUrl && objectUrlRef.current !== objectUrl) {
              URL.revokeObjectURL(objectUrl);
              objectUrl = null;
            }
            if (!revoked) {
              setError(true);
            }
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
        <PlaceholderThumbnail
          alt={alt}
          className={className}
          contentSignature={contentSignature}
          fileId={fileId}
          onMeasureDimensions={onMeasureDimensions}
          src={previewPlaceholderUrl}
          style={style}
        />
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
      <ThumbnailFadeUnderlay active={fade.fadeActive} fallbackUrl={previewPlaceholderUrl} file={file} />
      <img
        alt={alt}
        className={
          shouldFadeInRef.current ? "tile-thumb-image tile-thumb-image--fade" : "tile-thumb-image"
        }
        decoding="async"
        draggable={false}
        loading="eager"
        onAnimationEnd={fade.onAnimationEnd}
        onError={() => setError(true)}
        onLoad={(event) => {
          const img = event.currentTarget;
          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
            onMeasureRef.current(fileId, contentSignature, img.naturalWidth, img.naturalHeight, true);
          }
          fade.onLoad();
        }}
        ref={fade.imgRef}
        src={src}
      />
      <ThumbnailInteractionRing />
    </div>
  );
}
