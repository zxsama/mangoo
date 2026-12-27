export interface AnchorPlacementLike {
  top: number;
  frameHeight: number;
}

export interface ScrollAnchorCompensationInput {
  anchorTopBefore: number;
  anchorTopAfter: number;
  logicalScrollTopBefore: number;
  totalMediaSize: number;
  viewportHeight: number;
}

export interface ScrollAnchorCompensationResult {
  topDelta: number;
  targetLogicalScrollTop: number;
  needsCoordinateRebase: boolean;
}

const SCROLLED_DOWN_THRESHOLD_PX = 24;
const ABOVE_VIEWPORT_EPSILON_PX = 2;
const REBASE_DELTA_THRESHOLD_PX = 1;

/**
 * Returns true when a tile sits strictly above the visible viewport while the
 * user is scrolled down into the grid. Deferring dimension-driven layout
 * flushes for these off-screen tiles prevents slow/video thumbnails above the
 * fold from continuously pushing visible items downward.
 */
export function isStrictlyAboveViewport({
  placementBottom,
  logicalScrollTop,
  scrolledDown
}: {
  placementBottom: number;
  logicalScrollTop: number;
  scrolledDown: boolean;
}): boolean {
  if (!scrolledDown) return false;
  return placementBottom <= logicalScrollTop + ABOVE_VIEWPORT_EPSILON_PX;
}

export function isGridScrolledDown(scrollTop: number, mediaOffset: number): boolean {
  return scrollTop > mediaOffset + SCROLLED_DOWN_THRESHOLD_PX;
}

/**
 * Selects the best visible tile to pin during vertical geometry reflows:
 * prefers the topmost tile whose top edge is already inside the viewport (so a
 * partially clipped tile sticking out from above does not pull the screen),
 * falling back to the topmost intersecting tile.
 */
export function pickViewportAnchorCandidate<T extends AnchorPlacementLike>(
  candidates: ReadonlyArray<{ index: number; placement: T }>,
  logicalScrollTop: number
): { index: number; top: number } | null {
  let bestFullIndex: number | null = null;
  let bestFullTop = Number.POSITIVE_INFINITY;
  let bestIntersectingIndex: number | null = null;
  let bestIntersectingTop = Number.POSITIVE_INFINITY;

  for (const { index, placement } of candidates) {
    if (placement.top + placement.frameHeight <= logicalScrollTop) {
      continue;
    }
    if (placement.top >= logicalScrollTop - 4) {
      if (placement.top < bestFullTop) {
        bestFullTop = placement.top;
        bestFullIndex = index;
      }
    } else if (placement.top < bestIntersectingTop) {
      bestIntersectingTop = placement.top;
      bestIntersectingIndex = index;
    }
  }

  if (bestFullIndex !== null && Number.isFinite(bestFullTop)) {
    return { index: bestFullIndex, top: bestFullTop };
  }
  if (bestIntersectingIndex !== null && Number.isFinite(bestIntersectingTop)) {
    return { index: bestIntersectingIndex, top: bestIntersectingTop };
  }
  return null;
}

/**
 * Computes the compensated logical scroll position that keeps a pinned tile at
 * the exact same viewport Y coordinate when geometry shifts above it.
 */
export function computeScrollAnchorCompensation({
  anchorTopBefore,
  anchorTopAfter,
  logicalScrollTopBefore,
  totalMediaSize,
  viewportHeight
}: ScrollAnchorCompensationInput): ScrollAnchorCompensationResult {
  const topDelta = anchorTopAfter - anchorTopBefore;
  const maxLogical = Math.max(0, totalMediaSize - Math.max(0, viewportHeight));
  const targetLogicalScrollTop = Math.max(
    0,
    Math.min(maxLogical, logicalScrollTopBefore + topDelta)
  );
  return {
    topDelta,
    targetLogicalScrollTop,
    needsCoordinateRebase: Math.abs(topDelta) >= REBASE_DELTA_THRESHOLD_PX
  };
}

export interface ResolveFolderToggleScrollTopInput {
  scrollBefore: number;
  viewportHeight: number;
  prevMediaOffset: number;
  mediaOffset: number;
  maxScrollTop: number;
  anchorFolderKey?: string | number | null;
  prevFolderDocTopByKey: ReadonlyMap<string, number>;
  nextFolderDocTopByKey: ReadonlyMap<string, number>;
  prevFolderHeight?: number;
}

/**
 * Computes the post-toggle scrollTop when the subfolder cover region expands or
 * collapses, keeping the media grid pinned when scrolled past folders and
 * preserving the toggled (or topmost visible surviving) folder's viewport Y
 * when scrolled within the folder cover region.
 */
export function resolveFolderToggleScrollTop({
  scrollBefore,
  viewportHeight,
  prevMediaOffset,
  mediaOffset,
  maxScrollTop,
  anchorFolderKey,
  prevFolderDocTopByKey,
  nextFolderDocTopByKey,
  prevFolderHeight = 1
}: ResolveFolderToggleScrollTopInput): number {
  const safeMax = Math.max(0, Number.isFinite(maxScrollTop) ? maxScrollTop : 0);
  const clampScroll = (value: number) => Math.max(0, Math.min(safeMax, value));

  if (!Number.isFinite(scrollBefore) || scrollBefore <= 1) {
    return 0;
  }

  if (scrollBefore > prevMediaOffset + 1) {
    return clampScroll(scrollBefore + (mediaOffset - prevMediaOffset));
  }

  if (anchorFolderKey !== undefined && anchorFolderKey !== null) {
    const normalizedKey = String(anchorFolderKey);
    const oldDocTop = prevFolderDocTopByKey.get(normalizedKey);
    const newDocTop = nextFolderDocTopByKey.get(normalizedKey);
    if (
      oldDocTop !== undefined &&
      newDocTop !== undefined &&
      Number.isFinite(oldDocTop) &&
      Number.isFinite(newDocTop)
    ) {
      return clampScroll(scrollBefore + (newDocTop - oldDocTop));
    }
  }

  const safeFolderHeight = Math.max(1, Number.isFinite(prevFolderHeight) ? prevFolderHeight : 1);
  const safeViewportHeight = Math.max(
    safeFolderHeight,
    Number.isFinite(viewportHeight) ? viewportHeight : 0
  );
  const viewportBottom = scrollBefore + safeViewportHeight;

  let bestFullDelta: number | null = null;
  let bestFullTop = Number.POSITIVE_INFINITY;
  let bestIntersectingDelta: number | null = null;
  let bestIntersectingTop = Number.POSITIVE_INFINITY;
  let anyPrevBelowScrollTop = false;

  for (const [key, oldDocTop] of prevFolderDocTopByKey) {
    if (!Number.isFinite(oldDocTop)) continue;
    if (oldDocTop + safeFolderHeight > scrollBefore) {
      anyPrevBelowScrollTop = true;
    }
    const newDocTop = nextFolderDocTopByKey.get(key);
    if (newDocTop === undefined || !Number.isFinite(newDocTop)) continue;
    if (oldDocTop + safeFolderHeight <= scrollBefore || oldDocTop >= viewportBottom) {
      continue;
    }
    if (oldDocTop >= scrollBefore - 4) {
      if (oldDocTop < bestFullTop) {
        bestFullTop = oldDocTop;
        bestFullDelta = newDocTop - oldDocTop;
      }
    } else if (oldDocTop < bestIntersectingTop) {
      bestIntersectingTop = oldDocTop;
      bestIntersectingDelta = newDocTop - oldDocTop;
    }
  }

  if (bestFullDelta !== null) {
    return clampScroll(scrollBefore + bestFullDelta);
  }
  if (bestIntersectingDelta !== null) {
    return clampScroll(scrollBefore + bestIntersectingDelta);
  }

  if (
    (prevFolderDocTopByKey.size > 0 && nextFolderDocTopByKey.size === 0) ||
    (prevFolderDocTopByKey.size > 0 && !anyPrevBelowScrollTop)
  ) {
    return clampScroll(scrollBefore + (mediaOffset - prevMediaOffset));
  }

  return clampScroll(scrollBefore);
}
