import type { MediaRecord, ThumbnailResponse } from "@mangoo/core-client";
import { mediaContentSignature } from "../../core/mediaContentSignature.ts";
import {
  DEFAULT_FOLDER_COVER_STACKED,
  DEFAULT_FOLDER_LAYOUT_MODE,
  type FolderLayoutMode,
  type LibraryLayoutMode
} from "./layoutMode.ts";
import { listThumbnailMetrics } from "./gridZoom.ts";
import { resolveGridRowGap } from "./gridPreferences.ts";

const ADAPTIVE_TARGET_ROW_HEIGHT_SCALE = 1;
const ADAPTIVE_MIN_ROW_HEIGHT_PX = 112;
const ADAPTIVE_LAST_ROW_MAX_SCALE = 1.16;
const ADAPTIVE_ROW_FILL_THRESHOLD = 0.88;
const WATERFALL_BAND_SCALE = 0.9;
const WATERFALL_MIN_BAND_PX = 120;
const ADAPTIVE_ASPECT_RATIO_RANGE = { min: 0.35, max: 3.5 } as const;
const WATERFALL_ASPECT_RATIO_RANGE = { min: 0.25, max: 3.5 } as const;
const DEFAULT_ASPECT_RATIO_RANGE = { min: 0.25, max: 4.0 } as const;
const MEASURED_RATIO_OVERRIDE_TOLERANCE = 0.05;

function validPositiveRatio(width: number | null | undefined, height: number | null | undefined): number | null {
  if (
    width &&
    height &&
    width > 0 &&
    height > 0 &&
    Number.isFinite(width) &&
    Number.isFinite(height)
  ) {
    return width / height;
  }
  return null;
}

export function resolveMediaAspectRatio(
  item: Pick<MediaRecord, "width" | "height" | "customThumbnailVersion"> | undefined,
  thumbnail?: Pick<ThumbnailResponse, "width" | "height" | "sourceWidth" | "sourceHeight"> | null,
  layoutMode?: LibraryLayoutMode,
  measured?: { width: number; height: number; authoritative?: boolean } | null
): number | null {
  const itemRatio = validPositiveRatio(item?.width, item?.height);
  const sourceThumbRatio = validPositiveRatio(thumbnail?.sourceWidth, thumbnail?.sourceHeight);
  const thumbRatio = validPositiveRatio(thumbnail?.width, thumbnail?.height);
  const measuredRatio = validPositiveRatio(measured?.width, measured?.height);

  let rawRatio: number | null;
  if (item?.customThumbnailVersion) {
    rawRatio = measuredRatio ?? thumbRatio ?? itemRatio ?? sourceThumbRatio;
  } else {
    const metadataRatio = itemRatio ?? sourceThumbRatio;
    if (metadataRatio !== null && measuredRatio !== null && measured?.authoritative !== false) {
      const relativeDiff = Math.abs(measuredRatio - metadataRatio) / metadataRatio;
      rawRatio = relativeDiff > MEASURED_RATIO_OVERRIDE_TOLERANCE ? measuredRatio : metadataRatio;
    } else {
      rawRatio = metadataRatio ?? measuredRatio ?? thumbRatio;
    }
  }

  if (rawRatio === null) {
    return null;
  }
  const range =
    layoutMode === "adaptive"
      ? ADAPTIVE_ASPECT_RATIO_RANGE
      : layoutMode === "waterfall"
        ? WATERFALL_ASPECT_RATIO_RANGE
        : DEFAULT_ASPECT_RATIO_RANGE;
  return clamp(rawRatio, range.min, range.max);
}

export interface LayoutPlacement {
  // undefined when this slot's media has not been loaded yet: adaptive/waterfall
  // lay out over the full folder total using a stable estimated aspect ratio for
  // unloaded slots, so the scroll height is correct immediately and unloaded
  // positions render a placeholder that fades into the real thumbnail on load.
  item: MediaRecord | undefined;
  itemIndex: number;
  left: number;
  top: number;
  width: number;
  height: number;
  frameHeight: number;
  thumbWidth: number;
  thumbHeight: number;
}

export interface LayoutSegment {
  index: number;
  start: number;
  size: number;
  itemIndexes: number[];
}

export interface LayoutGeometry {
  estimatedSegmentSize: number;
  placements: LayoutPlacement[];
  placementSegmentIndexes?: Int32Array;
  segments: LayoutSegment[];
  totalSize: number;
}

export interface FolderCoverLayoutPlacement {
  itemIndex: number;
  left: number;
  top: number;
  width: number;
  height: number;
  frameHeight: number;
  coverHeight: number;
}

export interface FolderCoverLayoutGeometry {
  estimatedSegmentSize: number;
  placements: FolderCoverLayoutPlacement[];
  segments: LayoutSegment[];
  totalSize: number;
}

export interface ScopedMedia {
  ids: number[];
  key: string;
  signatureKey: string;
}

interface LayoutBuildOptions {
  listScale?: number;
  gap: number;
  items: MediaRecord[];
  labelHeight: number;
  layoutMode: LibraryLayoutMode;
  viewportWidth: number;
  tileMinWidth: number;
  // When provided, adaptive/waterfall lay out over the full folder total instead
  // of only the loaded `items`: slot `index` uses `getItemAt(index)` when loaded
  // (real aspect ratio) and a stable estimated ratio otherwise. This gives the
  // correct scroll height + placeholder slots up front and avoids the
  // reorder-on-load reflow of laying out only the loaded prefix.
  totalCount?: number;
  getItemAt?: (index: number) => MediaRecord | undefined;
  getItemAspectRatio?: (index: number, item: MediaRecord | undefined) => number;
  estimatedRatio?: number;
}

export function buildLayoutGeometry(options: LayoutBuildOptions): LayoutGeometry {
  switch (options.layoutMode) {
    case "list":
      return buildListLayout(options);
    case "adaptive":
      return buildAdaptiveLayout(options);
    case "waterfall":
      return buildWaterfallLayout(options);
    case "grid":
    default:
      return buildGridLayout(options);
  }
}

export const FOLDER_PORTRAIT_STACK_OVERLAP_RATIO = 0.2;
export const FOLDER_LANDSCAPE_STACK_OVERLAP_RATIO = 0.12;
export const FOLDER_STACK_ROW_STAGGER_CYCLE = [0, 0.65, 1, 0.35] as const;

export interface FolderWindowEntry {
  depth: number;
  hasExpandedChildren?: boolean;
}

export interface FolderWindowRow {
  rowIndex: number;
  itemIndexes: number[];
  isExpandedParentRow?: boolean;
  wrappedContinuationIndex?: number;
  staggerCycleIndex?: number;
}

export interface FolderWindowCellSlot {
  rowIndex: number;
  columnIndex: number;
  isRowStart: boolean;
  isRowEnd: boolean;
}

export interface FolderWindowGeometry {
  cellSlots?: FolderWindowCellSlot[];
  columnCount: number;
  coverHeight: number;
  frameHeight: number;
  lastRowHeight: number;
  maxStaggerPx: number;
  overlapPx: number;
  rowCount: number;
  rowGap: number;
  rowHeight: number;
  rowStep: number;
  rows?: FolderWindowRow[];
  stacked: boolean;
  tileWidth: number;
  totalSize: number;
}

export function resolveFolderCoverHeight(
  tileWidth: number,
  folderLayoutMode: FolderLayoutMode = DEFAULT_FOLDER_LAYOUT_MODE
): number {
  const aspectHeight =
    folderLayoutMode === "landscape" ? (tileWidth * 3) / 4 : (tileWidth * 4) / 3;
  return Math.max(48, Math.round(aspectHeight));
}

export function resolveFolderRowHorizontalOffset(
  rowIndex: number,
  geometry: Pick<FolderWindowGeometry, "maxStaggerPx" | "rowCount" | "stacked"> & {
    rows?: readonly FolderWindowRow[];
  }
): number {
  if (!geometry.stacked || geometry.rowCount <= 1 || geometry.maxStaggerPx <= 0 || rowIndex < 0) {
    return 0;
  }
  const row = geometry.rows?.[rowIndex];
  if (row?.isExpandedParentRow) {
    return 0;
  }
  if (row?.wrappedContinuationIndex !== undefined && row.wrappedContinuationIndex >= 1) {
    const cycleIndex = row.wrappedContinuationIndex % FOLDER_STACK_ROW_STAGGER_CYCLE.length;
    const factor = FOLDER_STACK_ROW_STAGGER_CYCLE[cycleIndex] ?? 0;
    return Math.min(geometry.maxStaggerPx, Math.max(0, Math.round(geometry.maxStaggerPx * factor)));
  }
  const cycleStep = row?.staggerCycleIndex ?? rowIndex;
  const factor =
    FOLDER_STACK_ROW_STAGGER_CYCLE[cycleStep % FOLDER_STACK_ROW_STAGGER_CYCLE.length] ?? 0;
  return Math.min(geometry.maxStaggerPx, Math.max(0, Math.round(geometry.maxStaggerPx * factor)));
}

function computeFolderWindowRows(
  entries: readonly FolderWindowEntry[],
  columnCount: number
): { rows: FolderWindowRow[]; cellSlots: FolderWindowCellSlot[] } {
  const safeCols = Math.max(1, Math.floor(columnCount));
  const rows: FolderWindowRow[] = [];
  const cellSlots: FolderWindowCellSlot[] = new Array(entries.length);
  let currentRow: number[] = [];
  let inExpandedGroup = false;
  let expandedGroupRowOffset = 0;
  let ordinaryStaggerIndex = 0;

  const flushRow = () => {
    if (currentRow.length === 0) return;
    const rowIndex = rows.length;
    if (inExpandedGroup) {
      if (expandedGroupRowOffset === 0) {
        rows.push({ rowIndex, itemIndexes: currentRow, isExpandedParentRow: true });
      } else {
        rows.push({
          rowIndex,
          itemIndexes: currentRow,
          wrappedContinuationIndex: expandedGroupRowOffset
        });
      }
      expandedGroupRowOffset += 1;
    } else {
      rows.push({
        rowIndex,
        itemIndexes: currentRow,
        staggerCycleIndex: ordinaryStaggerIndex++
      });
    }
    const lastCol = currentRow.length - 1;
    for (let col = 0; col < currentRow.length; col += 1) {
      const itemIndex = currentRow[col];
      cellSlots[itemIndex] = {
        rowIndex,
        columnIndex: col,
        isRowStart: col === 0,
        isRowEnd: col === lastCol
      };
    }
    currentRow = [];
  };

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const isRoot = entry.depth === 0;
    const isExpandedRoot = isRoot && Boolean(entry.hasExpandedChildren);

    if (isRoot && inExpandedGroup) {
      flushRow();
      inExpandedGroup = false;
      expandedGroupRowOffset = 0;
      ordinaryStaggerIndex = 0;
    }

    if (isExpandedRoot) {
      if (currentRow.length > 0) {
        flushRow();
      }
      inExpandedGroup = true;
      expandedGroupRowOffset = 0;
    }

    if (currentRow.length >= safeCols) {
      flushRow();
    }

    currentRow.push(index);
  }

  flushRow();
  return { rows, cellSlots };
}

function hasExpandedFolderGroup(
  entries: readonly FolderWindowEntry[] | undefined,
  count: number
): entries is readonly FolderWindowEntry[] {
  if (!entries || entries.length !== count || count === 0) {
    return false;
  }
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry.depth === 0 && entry.hasExpandedChildren) {
      return true;
    }
  }
  return false;
}

function computeFolderGridMetrics({
  baseStaggerPx,
  columnCount,
  contentWidth,
  count,
  entries,
  folderCoverStacked,
  folderLayoutMode,
  gap,
  labelHeight
}: {
  baseStaggerPx: number;
  columnCount: number;
  contentWidth: number;
  count: number;
  entries?: readonly FolderWindowEntry[];
  folderCoverStacked: boolean;
  folderLayoutMode: FolderLayoutMode;
  gap: number;
  labelHeight: number;
}): FolderWindowGeometry {
  const safeCols = Math.max(1, Math.floor(columnCount));
  const grouped = hasExpandedFolderGroup(entries, count)
    ? computeFolderWindowRows(entries, safeCols)
    : null;
  const rowCount = grouped ? grouped.rows.length : Math.ceil(count / safeCols);
  const maxStaggerPx =
    folderCoverStacked && safeCols >= 2 && rowCount > 1 ? baseStaggerPx : 0;
  const usableWidth = Math.max(1, contentWidth - maxStaggerPx);
  const tileWidth = Math.max(
    1,
    Math.floor((usableWidth - gap * (safeCols - 1)) / safeCols)
  );
  const coverHeight = resolveFolderCoverHeight(tileWidth, folderLayoutMode);
  const frameHeight = coverHeight + labelHeight;
  const rowGap = folderCoverStacked
    ? Math.max(12, Math.round(gap))
    : resolveGridRowGap(gap);
  const overlapRatio =
    folderLayoutMode === "landscape"
      ? FOLDER_LANDSCAPE_STACK_OVERLAP_RATIO
      : FOLDER_PORTRAIT_STACK_OVERLAP_RATIO;
  const overlapPx = folderCoverStacked
    ? Math.max(10, Math.round(coverHeight * overlapRatio))
    : 0;
  const rowStep = folderCoverStacked
    ? Math.max(40, frameHeight - overlapPx)
    : frameHeight + rowGap;
  const lastRowHeight = frameHeight + rowGap;
  const totalSize = rowCount === 0 ? 0 : (rowCount - 1) * rowStep + lastRowHeight;

  return {
    ...(grouped ? { cellSlots: grouped.cellSlots, rows: grouped.rows } : {}),
    columnCount: safeCols,
    coverHeight,
    frameHeight,
    lastRowHeight,
    maxStaggerPx,
    overlapPx,
    rowCount,
    rowGap,
    rowHeight: rowStep,
    rowStep,
    stacked: folderCoverStacked,
    tileWidth,
    totalSize
  };
}

export function buildFolderWindowGeometry({
  count,
  entries,
  folderCoverStacked = DEFAULT_FOLDER_COVER_STACKED,
  folderLayoutMode = DEFAULT_FOLDER_LAYOUT_MODE,
  gap,
  labelHeight,
  tileMinWidth,
  viewportWidth
}: {
  count: number;
  entries?: readonly FolderWindowEntry[];
  folderCoverStacked?: boolean;
  folderLayoutMode?: FolderLayoutMode;
  gap: number;
  labelHeight: number;
  tileMinWidth: number;
  viewportWidth: number;
}): FolderWindowGeometry {
  const safeCount = Math.max(0, Math.floor(count));
  const contentWidth = Math.max(tileMinWidth, Math.floor(viewportWidth || tileMinWidth));
  const baseStaggerPx = folderCoverStacked
    ? Math.min(26, Math.max(12, Math.round(tileMinWidth * 0.13)))
    : 0;
  const fullPortraitCols = Math.max(1, Math.floor((contentWidth + gap) / (tileMinWidth + gap)));
  const fullPortraitRows = hasExpandedFolderGroup(entries, safeCount)
    ? computeFolderWindowRows(entries, fullPortraitCols).rows.length
    : Math.ceil(safeCount / fullPortraitCols);
  const portraitHasMultiRowStack =
    folderCoverStacked && fullPortraitCols >= 2 && fullPortraitRows > 1;
  const portraitUsableWidth = Math.max(
    tileMinWidth,
    contentWidth - (portraitHasMultiRowStack ? baseStaggerPx : 0)
  );
  const portraitCols = Math.max(
    1,
    Math.floor((portraitUsableWidth + gap) / (tileMinWidth + gap))
  );
  const portraitMetrics = computeFolderGridMetrics({
    baseStaggerPx,
    columnCount: portraitCols,
    contentWidth,
    count: safeCount,
    entries,
    folderCoverStacked,
    folderLayoutMode: "cover",
    gap,
    labelHeight
  });

  if (folderLayoutMode !== "landscape") {
    return portraitMetrics;
  }

  const preferredCols = Math.max(1, Math.min(portraitCols, Math.round(portraitCols * 0.78)));
  if (safeCount === 0) {
    return computeFolderGridMetrics({
      baseStaggerPx,
      columnCount: preferredCols,
      contentWidth,
      count: safeCount,
      entries,
      folderCoverStacked,
      folderLayoutMode: "landscape",
      gap,
      labelHeight
    });
  }

  // Choose the landscape column count whose overall subfolder section height
  // stays closest to the portrait baseline while keeping a unified 4:3 ratio.
  const minLandscapeCols = Math.max(1, Math.min(portraitCols, Math.floor(portraitCols * 0.5)));
  let bestMetrics = computeFolderGridMetrics({
    baseStaggerPx,
    columnCount: preferredCols,
    contentWidth,
    count: safeCount,
    entries,
    folderCoverStacked,
    folderLayoutMode: "landscape",
    gap,
    labelHeight
  });
  let bestDiff = Math.abs(bestMetrics.totalSize - portraitMetrics.totalSize);

  for (let candidateCols = minLandscapeCols; candidateCols <= portraitCols; candidateCols += 1) {
    const candidate = computeFolderGridMetrics({
      baseStaggerPx,
      columnCount: candidateCols,
      contentWidth,
      count: safeCount,
      entries,
      folderCoverStacked,
      folderLayoutMode: "landscape",
      gap,
      labelHeight
    });
    const diff = Math.abs(candidate.totalSize - portraitMetrics.totalSize);
    if (
      diff < bestDiff - 1 ||
      (Math.abs(diff - bestDiff) <= 1 &&
        Math.abs(candidateCols - preferredCols) < Math.abs(bestMetrics.columnCount - preferredCols))
    ) {
      bestMetrics = candidate;
      bestDiff = diff;
    }
  }

  return bestMetrics;
}

export function resolveFolderWindowCellSlot(
  folderIndex: number,
  geometry: FolderWindowGeometry,
  itemCount = 0
): FolderWindowCellSlot {
  const slot = geometry.cellSlots?.[folderIndex];
  if (slot) {
    return slot;
  }
  const rowIndex = Math.floor(folderIndex / geometry.columnCount);
  const columnIndex = folderIndex % geometry.columnCount;
  return {
    rowIndex,
    columnIndex,
    isRowStart: columnIndex === 0,
    isRowEnd:
      columnIndex === geometry.columnCount - 1 ||
      (itemCount > 0 && folderIndex === itemCount - 1)
  };
}

export function resolveFolderWindowRowItems(
  rowIndex: number,
  geometry: FolderWindowGeometry,
  itemCount: number
): number[] {
  if (rowIndex < 0 || rowIndex >= geometry.rowCount || itemCount <= 0) {
    return [];
  }
  const row = geometry.rows?.[rowIndex];
  if (row) {
    return row.itemIndexes;
  }
  const start = rowIndex * geometry.columnCount;
  const end = Math.min(itemCount, start + geometry.columnCount);
  return Array.from({ length: Math.max(0, end - start) }, (_, offset) => start + offset);
}

export function resolveFolderWindowPlacement(
  folderIndex: number,
  geometry: FolderWindowGeometry,
  gap: number
): FolderCoverLayoutPlacement {
  const { rowIndex, columnIndex } = resolveFolderWindowCellSlot(folderIndex, geometry);
  const rowOffsetX = resolveFolderRowHorizontalOffset(rowIndex, geometry);
  return {
    coverHeight: geometry.coverHeight,
    frameHeight: geometry.frameHeight,
    height: geometry.frameHeight,
    itemIndex: folderIndex,
    left: rowOffsetX + columnIndex * (geometry.tileWidth + gap),
    top: rowIndex * geometry.rowStep,
    width: geometry.tileWidth
  };
}

export function buildFolderCoverLayout({
  count,
  folderLayoutMode = DEFAULT_FOLDER_LAYOUT_MODE,
  gap,
  labelHeight,
  tileMinWidth,
  viewportWidth
}: {
  count: number;
  folderLayoutMode?: FolderLayoutMode;
  gap: number;
  labelHeight: number;
  tileMinWidth: number;
  viewportWidth: number;
}): FolderCoverLayoutGeometry {
  const contentWidth = normalizeViewportWidth(viewportWidth, tileMinWidth);
  const columnCount = resolveColumnCount(contentWidth, tileMinWidth, gap);
  const tileWidth = resolveColumnWidth(contentWidth, columnCount, gap);
  const coverHeight = resolveFolderCoverHeight(tileWidth, folderLayoutMode);
  const rowGap = resolveGridRowGap(gap);
  const rowHeight = coverHeight + labelHeight + rowGap;
  const placements: FolderCoverLayoutPlacement[] = [];
  const segments: LayoutSegment[] = [];

  for (let index = 0; index < count; index += 1) {
    const rowIndex = Math.floor(index / columnCount);
    const columnIndex = index % columnCount;
    const top = rowIndex * rowHeight;
    const left = columnIndex * (tileWidth + gap);
    placements.push({
      itemIndex: index,
      left,
      top,
      width: tileWidth,
      height: rowHeight,
      frameHeight: coverHeight + labelHeight,
      coverHeight
    });
  }

  const rowCount = Math.ceil(count / columnCount);
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
    const startIndex = rowIndex * columnCount;
    const endIndex = Math.min(count, startIndex + columnCount);
    segments.push({
      index: rowIndex,
      start: rowIndex * rowHeight,
      size: rowHeight,
      itemIndexes: createSequentialIndexes(startIndex, endIndex)
    });
  }

  return {
    estimatedSegmentSize: rowHeight,
    placements,
    segments,
    totalSize: rowCount * rowHeight
  };
}

export function collectScopedMediaInViewport(
  geometry: LayoutGeometry,
  rangeStart: number,
  rangeEnd: number,
  options: {
    excludeMediaId?: number | null;
  } = {}
): ScopedMedia {
  if (rangeEnd <= rangeStart || geometry.placements.length === 0 || geometry.segments.length === 0) {
    return emptyScopedMedia();
  }

  const segmentRange = findSegmentRange(geometry.segments, rangeStart, rangeEnd);
  if (!segmentRange) {
    return emptyScopedMedia();
  }

  const candidateIndexes = collectPlacementIndexesFromSegmentRange(
    geometry,
    segmentRange.startIndex,
    segmentRange.endIndex
  );
  if (candidateIndexes.length === 0) {
    return emptyScopedMedia();
  }

  const ids: number[] = [];
  const signatures: string[] = [];
  const seenMediaIds = new Set<number>();
  for (const placementIndex of candidateIndexes) {
    const placement = geometry.placements[placementIndex];
    if (!placement) {
      continue;
    }
    const item = placement.item;
    // Skip placeholder slots (unloaded media in the full-total justified layout):
    // scoped media is used for thumbnail-state requests, which only apply to
    // loaded records.
    if (!item) {
      continue;
    }
    if (options.excludeMediaId === item.id) {
      continue;
    }
    if (!intersectsRange(placement.top, placement.height, rangeStart, rangeEnd)) {
      continue;
    }
    if (seenMediaIds.has(item.id)) {
      continue;
    }
    seenMediaIds.add(item.id);
    ids.push(item.id);
    signatures.push(mediaContentSignature(item));
  }

  return {
    ids,
    key: ids.join(":"),
    signatureKey: signatures.join("|")
  };
}

export function collectPlacementIndexesFromSegmentRange(
  geometry: { segments: LayoutSegment[] },
  startIndex: number,
  endIndex: number
): number[] {
  if (geometry.segments.length === 0 || startIndex > endIndex) {
    return [];
  }

  const clampedStart = clamp(startIndex, 0, geometry.segments.length - 1);
  const clampedEnd = clamp(endIndex, clampedStart, geometry.segments.length - 1);
  const indexes = new Set<number>();
  for (let segmentIndex = clampedStart; segmentIndex <= clampedEnd; segmentIndex += 1) {
    for (const placementIndex of geometry.segments[segmentIndex]?.itemIndexes ?? []) {
      indexes.add(placementIndex);
    }
  }
  return [...indexes].sort((leftIndex, rightIndex) => leftIndex - rightIndex);
}

export function findDirectionalNeighborIndex(
  placements: LayoutPlacement[],
  currentIndex: number,
  direction: "left" | "right" | "up" | "down"
): number {
  const current = placements[currentIndex];
  if (!current) {
    return currentIndex;
  }

  const isHorizontal = direction === "left" || direction === "right";
  const currentRight = current.left + current.width;
  const currentBottom = current.top + current.frameHeight;
  const currentCenterX = current.left + current.width / 2;
  const currentCenterY = current.top + current.frameHeight / 2;

  const searchRange = (startIndex: number, endIndex: number) => {
    let tier1Winner = currentIndex;
    let tier1Best = Number.POSITIVE_INFINITY;
    let tier2Winner = currentIndex;
    let tier2Best = Number.POSITIVE_INFINITY;

    for (let placementIndex = startIndex; placementIndex < endIndex; placementIndex += 1) {
      if (placementIndex === currentIndex) {
        continue;
      }
      const candidate = placements[placementIndex];
      if (!candidate) {
        continue;
      }

      const candidateRight = candidate.left + candidate.width;
      const candidateBottom = candidate.top + candidate.frameHeight;
      const candidateCenterX = candidate.left + candidate.width / 2;
      const candidateCenterY = candidate.top + candidate.frameHeight / 2;
      const deltaX = candidateCenterX - currentCenterX;
      const deltaY = candidateCenterY - currentCenterY;

      if (direction === "left" && deltaX >= -1) {
        continue;
      }
      if (direction === "right" && deltaX <= 1) {
        continue;
      }
      if (direction === "up" && deltaY >= -1) {
        continue;
      }
      if (direction === "down" && deltaY <= 1) {
        continue;
      }

      const hOverlap = axisOverlap(current.left, currentRight, candidate.left, candidateRight);
      const vOverlap = axisOverlap(current.top, currentBottom, candidate.top, candidateBottom);
      const primaryOverlap = isHorizontal ? hOverlap : vOverlap;
      if (primaryOverlap > 1) {
        continue;
      }

      const primaryGap =
        direction === "right"
          ? Math.max(0, candidate.left - currentRight)
          : direction === "left"
            ? Math.max(0, current.left - candidateRight)
            : direction === "down"
              ? Math.max(0, candidate.top - currentBottom)
              : Math.max(0, current.top - candidateBottom);
      const secondaryDistance = isHorizontal ? Math.abs(deltaY) : Math.abs(deltaX);
      const crossOverlap = isHorizontal ? vOverlap : hOverlap;
      const score = primaryGap * 4 + secondaryDistance - crossOverlap;

      if (crossOverlap > 0) {
        if (score < tier1Best) {
          tier1Best = score;
          tier1Winner = placementIndex;
        }
      } else if (score < tier2Best) {
        tier2Best = score;
        tier2Winner = placementIndex;
      }
    }

    return tier1Winner !== currentIndex ? tier1Winner : tier2Winner;
  };

  if (placements.length > 512) {
    const localStart = Math.max(0, currentIndex - 256);
    const localEnd = Math.min(placements.length, currentIndex + 257);
    const localWinner = searchRange(localStart, localEnd);
    if (localWinner !== currentIndex) {
      return localWinner;
    }
  }

  return searchRange(0, placements.length);
}

export function resolveScrollTopForPlacement(
  placement: Pick<LayoutPlacement, "frameHeight" | "top">,
  viewportHeight: number,
  currentScrollTop: number,
  contentHeight: number
): number {
  if (viewportHeight <= 0) {
    return currentScrollTop;
  }

  const placementTop = placement.top;
  const placementBottom = placement.top + placement.frameHeight;
  const viewportBottom = currentScrollTop + viewportHeight;
  if (placementTop >= currentScrollTop && placementBottom <= viewportBottom) {
    return currentScrollTop;
  }

  if (placementTop < currentScrollTop) {
    return clamp(placementTop, 0, Math.max(0, contentHeight - viewportHeight));
  }

  return clamp(placementBottom - viewportHeight, 0, Math.max(0, contentHeight - viewportHeight));
}

function buildGridLayout({
  gap,
  items,
  labelHeight,
  tileMinWidth,
  viewportWidth
}: Omit<LayoutBuildOptions, "layoutMode">): LayoutGeometry {
  const contentWidth = normalizeViewportWidth(viewportWidth, tileMinWidth);
  const columnCount = resolveColumnCount(contentWidth, tileMinWidth, gap);
  const tileWidth = resolveColumnWidth(contentWidth, columnCount, gap);
  const rowGap = resolveGridRowGap(gap);
  const rowHeight = tileWidth + labelHeight + rowGap;
  const placements: LayoutPlacement[] = [];
  const segments: LayoutSegment[] = [];

  for (let index = 0; index < items.length; index += 1) {
    const rowIndex = Math.floor(index / columnCount);
    const columnIndex = index % columnCount;
    const top = rowIndex * rowHeight;
    const left = columnIndex * (tileWidth + gap);
    placements.push({
      item: items[index],
      itemIndex: index,
      left,
      top,
      width: tileWidth,
      height: rowHeight,
      frameHeight: tileWidth + labelHeight,
      thumbWidth: tileWidth,
      thumbHeight: tileWidth
    });
  }

  const rowCount = Math.ceil(items.length / columnCount);
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
    const startIndex = rowIndex * columnCount;
    const endIndex = Math.min(items.length, startIndex + columnCount);
    segments.push({
      index: rowIndex,
      start: rowIndex * rowHeight,
      size: rowHeight,
      itemIndexes: createSequentialIndexes(startIndex, endIndex)
    });
  }

  return {
    estimatedSegmentSize: rowHeight,
    placements,
    segments,
    totalSize: rowCount * rowHeight
  };
}

function buildListLayout({
  listScale,
  items,
  tileMinWidth,
  viewportWidth
}: Omit<LayoutBuildOptions, "labelHeight" | "layoutMode"> & { labelHeight: number }): LayoutGeometry {
  const contentWidth = normalizeViewportWidth(viewportWidth, tileMinWidth);
  const { rowHeight, frameHeight, thumbWidth, thumbHeight } = listThumbnailMetrics(listScale);
  const placements: LayoutPlacement[] = items.map((item, index) => ({
    item,
    itemIndex: index,
    left: 0,
    top: index * rowHeight,
    width: contentWidth,
    height: rowHeight,
    frameHeight,
    thumbWidth,
    thumbHeight
  }));
  const segments: LayoutSegment[] = placements.map((placement, index) => ({
    index,
    start: placement.top,
    size: rowHeight,
    itemIndexes: [index]
  }));

  return {
    estimatedSegmentSize: rowHeight,
    placements,
    segments,
    totalSize: placements.length * rowHeight
  };
}

function buildAdaptiveLayout({
  gap,
  items,
  labelHeight,
  tileMinWidth,
  viewportWidth,
  totalCount,
  getItemAt,
  getItemAspectRatio,
  estimatedRatio
}: Omit<LayoutBuildOptions, "layoutMode">): LayoutGeometry {
  const contentWidth = normalizeViewportWidth(viewportWidth, tileMinWidth);
  const minimumHeight = Math.min(ADAPTIVE_MIN_ROW_HEIGHT_PX, tileMinWidth);
  const targetRowHeight = Math.max(minimumHeight, tileMinWidth * ADAPTIVE_TARGET_ROW_HEIGHT_SCALE);
  const count = totalCount ?? items.length;
  const itemAt = getItemAt ?? ((index: number) => items[index]);
  const fallbackRatio = estimatedRatio && estimatedRatio > 0 ? estimatedRatio : 1;
  const placements = new Array<LayoutPlacement>(count);
  const placementSegmentIndexes = new Int32Array(count);
  const segments: LayoutSegment[] = [];
  let rowItems: Array<{ item: MediaRecord | undefined; itemIndex: number; ratio: number }> = [];
  let ratioSum = 0;
  let top = 0;
  let rowIndex = 0;

  const flushRow = (justify: boolean) => {
    const rowLength = rowItems.length;
    if (rowLength === 0) {
      return;
    }

    const widthWithoutGaps = Math.max(1, contentWidth - gap * (rowLength - 1));
    const rawHeight = widthWithoutGaps / Math.max(ratioSum, 0.01);
    const maxLastRowHeight = targetRowHeight * ADAPTIVE_LAST_ROW_MAX_SCALE;
    const rowThumbHeight = justify
      ? Math.max(1, rawHeight)
      : Math.min(rawHeight, maxLastRowHeight);
    const frameHeight = rowThumbHeight + labelHeight;
    const rowGap = resolveGridRowGap(gap);
    const rowHeight = frameHeight + rowGap;
    let left = 0;
    let cumulativeRatio = 0;
    let allocatedWidth = 0;
    const itemIndexes = new Array<number>(rowLength);

    for (let entryIndex = 0; entryIndex < rowLength; entryIndex += 1) {
      const entry = rowItems[entryIndex]!;
      const remainingEntries = rowLength - entryIndex - 1;
      const remainingWidth = contentWidth - left - gap * remainingEntries;
      cumulativeRatio += entry.ratio;
      const targetCumulative = Math.round(rowThumbHeight * cumulativeRatio);
      const naturalWidth = Math.max(1, targetCumulative - allocatedWidth);
      const itemWidth = Math.max(1, Math.min(remainingWidth - remainingEntries, naturalWidth));
      placements[entry.itemIndex] = {
        item: entry.item,
        itemIndex: entry.itemIndex,
        left,
        top,
        width: itemWidth,
        height: rowHeight,
        frameHeight,
        thumbWidth: itemWidth,
        thumbHeight: rowThumbHeight
      };
      placementSegmentIndexes[entry.itemIndex] = rowIndex;
      itemIndexes[entryIndex] = entry.itemIndex;
      allocatedWidth += itemWidth;
      left += itemWidth + gap;
    }

    segments.push({
      index: rowIndex,
      start: top,
      size: rowHeight,
      itemIndexes
    });
    top += rowHeight;
    rowIndex += 1;
    rowItems = [];
    ratioSum = 0;
  };

  for (let itemIndex = 0; itemIndex < count; itemIndex += 1) {
    const item = itemAt(itemIndex);
    const ratio = getItemAspectRatio?.(itemIndex, item) ??
      (item ? resolveAspectRatio(item, "adaptive") : fallbackRatio);
    if (rowItems.length > 0) {
      const nextWidthWithoutGaps = Math.max(1, contentWidth - gap * rowItems.length);
      const nextRawHeight = nextWidthWithoutGaps / Math.max(ratioSum + ratio, 0.01);
      if (nextRawHeight < minimumHeight) {
        const currentWidthWithoutGaps = Math.max(1, contentWidth - gap * (rowItems.length - 1));
        const currentRawHeight = currentWidthWithoutGaps / Math.max(ratioSum, 0.01);
        if (currentRawHeight <= targetRowHeight * 1.65) {
          flushRow(true);
        }
      }
    }
    rowItems.push({ item, itemIndex, ratio });
    ratioSum += ratio;
    const projectedWidth = ratioSum * targetRowHeight + gap * Math.max(0, rowItems.length - 1);
    const shouldFlush = projectedWidth >= contentWidth * ADAPTIVE_ROW_FILL_THRESHOLD;
    const isFinalInputItem = itemIndex === count - 1;
    if (shouldFlush && !isFinalInputItem) {
      flushRow(true);
    }
  }

  if (rowItems.length > 0) {
    flushRow(false);
  }

  const estimatedSegmentSize =
    segments.length > 0
      ? top / segments.length
      : targetRowHeight + labelHeight + resolveGridRowGap(gap);

  return {
    estimatedSegmentSize,
    placements,
    placementSegmentIndexes,
    segments,
    totalSize: top
  };
}

function buildWaterfallLayout({
  gap,
  items,
  labelHeight,
  tileMinWidth,
  viewportWidth,
  totalCount,
  getItemAt,
  getItemAspectRatio,
  estimatedRatio
}: Omit<LayoutBuildOptions, "layoutMode">): LayoutGeometry {
  const contentWidth = normalizeViewportWidth(viewportWidth, tileMinWidth);
  const columnCount = resolveColumnCount(contentWidth, tileMinWidth, gap);
  const tileWidth = resolveColumnWidth(contentWidth, columnCount, gap);
  const columnHeights = new Float64Array(columnCount);
  const count = totalCount ?? items.length;
  const itemAt = getItemAt ?? ((index: number) => items[index]);
  const fallbackRatio = estimatedRatio && estimatedRatio > 0 ? estimatedRatio : 1;
  const placements = new Array<LayoutPlacement>(count);
  const placementSegmentIndexes = new Int32Array(count);

  const rowGap = resolveGridRowGap(gap);
  for (let itemIndex = 0; itemIndex < count; itemIndex += 1) {
    const item = itemAt(itemIndex);
    const ratio = getItemAspectRatio?.(itemIndex, item) ??
      (item ? resolveAspectRatio(item, "waterfall") : fallbackRatio);
    const thumbHeight = Math.max(1, Math.round(tileWidth / ratio));
    const frameHeight = thumbHeight + labelHeight;
    const itemHeight = frameHeight + rowGap;
    const columnIndex = indexOfShortestColumn(columnHeights);
    const top = columnHeights[columnIndex]!;
    const left = columnIndex * (tileWidth + gap);
    placements[itemIndex] = {
      item,
      itemIndex,
      left,
      top,
      width: tileWidth,
      height: itemHeight,
      frameHeight,
      thumbWidth: tileWidth,
      thumbHeight
    };
    columnHeights[columnIndex] = top + itemHeight;
  }

  let totalSize = 0;
  for (let columnIndex = 0; columnIndex < columnCount; columnIndex += 1) {
    const height = columnHeights[columnIndex]!;
    if (height > totalSize) totalSize = height;
  }
  const bandSize = Math.max(
    WATERFALL_MIN_BAND_PX,
    Math.round((tileWidth + labelHeight + rowGap) * WATERFALL_BAND_SCALE)
  );
  const bandCount = totalSize === 0 ? 0 : Math.ceil(totalSize / bandSize);
  const bandIndexes: number[][] = new Array(bandCount);
  for (let bandIndex = 0; bandIndex < bandCount; bandIndex += 1) {
    bandIndexes[bandIndex] = [];
  }

  for (let placementIndex = 0; placementIndex < count; placementIndex += 1) {
    const placement = placements[placementIndex]!;
    const startBand = Math.floor(placement.top / bandSize);
    const endBand = Math.min(
      bandCount - 1,
      Math.floor(Math.max(placement.top, placement.top + placement.frameHeight - 1) / bandSize)
    );
    placementSegmentIndexes[placementIndex] = startBand;
    for (let bandIndex = startBand; bandIndex <= endBand; bandIndex += 1) {
      bandIndexes[bandIndex]!.push(placementIndex);
    }
  }

  const segments = new Array<LayoutSegment>(bandCount);
  for (let bandIndex = 0; bandIndex < bandCount; bandIndex += 1) {
    segments[bandIndex] = {
      index: bandIndex,
      start: bandIndex * bandSize,
      size:
        bandIndex === bandCount - 1
          ? Math.max(1, totalSize - bandIndex * bandSize)
          : bandSize,
      itemIndexes: bandIndexes[bandIndex]!
    };
  }

  return {
    estimatedSegmentSize: bandSize,
    placements,
    placementSegmentIndexes,
    segments,
    totalSize
  };
}

function findSegmentRange(
  segments: LayoutSegment[],
  rangeStart: number,
  rangeEnd: number
): { startIndex: number; endIndex: number } | null {
  if (segments.length === 0 || rangeEnd <= rangeStart) {
    return null;
  }

  // Binary search for the first segment whose end exceeds rangeStart.
  let low = 0;
  let high = segments.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const segment = segments[middle]!;
    if (segment.start + segment.size <= rangeStart) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  if (low >= segments.length) {
    return null;
  }
  if (segments[low]!.start >= rangeEnd) {
    return null;
  }

  const startIndex = low;
  let endIndex = startIndex;
  for (let segmentIndex = startIndex + 1; segmentIndex < segments.length; segmentIndex += 1) {
    const segment = segments[segmentIndex]!;
    if (segment.start >= rangeEnd) {
      break;
    }
    endIndex = segmentIndex;
  }

  return { endIndex, startIndex };
}

function normalizeViewportWidth(viewportWidth: number, tileMinWidth: number) {
  return Math.max(tileMinWidth, Math.floor(viewportWidth));
}

function resolveColumnCount(contentWidth: number, tileMinWidth: number, gap: number) {
  return Math.max(1, Math.floor((contentWidth + gap) / (tileMinWidth + gap)));
}

function resolveColumnWidth(contentWidth: number, columnCount: number, gap: number) {
  return Math.max(1, Math.floor((contentWidth - gap * Math.max(0, columnCount - 1)) / columnCount));
}

function resolveAspectRatio(item: MediaRecord, layoutMode?: LibraryLayoutMode) {
  return resolveMediaAspectRatio(item, undefined, layoutMode) ?? 1;
}

function createSequentialIndexes(startIndex: number, endIndex: number) {
  return Array.from({ length: Math.max(0, endIndex - startIndex) }, (_, index) => startIndex + index);
}

function intersectsRange(start: number, size: number, rangeStart: number, rangeEnd: number) {
  const end = start + size;
  return end > rangeStart && start < rangeEnd;
}

function axisOverlap(startA: number, endA: number, startB: number, endB: number) {
  return Math.max(0, Math.min(endA, endB) - Math.max(startA, startB));
}

function indexOfShortestColumn(columnHeights: ArrayLike<number>) {
  let winnerIndex = 0;
  for (let columnIndex = 1; columnIndex < columnHeights.length; columnIndex += 1) {
    if (columnHeights[columnIndex]! < columnHeights[winnerIndex]!) {
      winnerIndex = columnIndex;
    }
  }
  return winnerIndex;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function emptyScopedMedia(): ScopedMedia {
  return {
    ids: [],
    key: "",
    signatureKey: ""
  };
}
