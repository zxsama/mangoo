import type { MediaRecord } from "@mangoo/core-client";

export type PreviewReadingMode = "single" | "manga" | "double-page";
export type DoublePageDirection = "rtl" | "ltr";

export const DEFAULT_PREVIEW_READING_MODE: PreviewReadingMode = "single";
export const DEFAULT_DOUBLE_PAGE_DIRECTION: DoublePageDirection = "ltr";
export const DEFAULT_DOUBLE_PAGE_COVER_SOLO = true;

export const PREVIEW_READING_MODES: ReadonlyArray<{
  value: PreviewReadingMode;
  label: string;
}> = [
  { value: "single", label: "单页模式" },
  { value: "manga", label: "漫画模式（上下滚动）" },
  { value: "double-page", label: "双页模式（左右翻页）" }
];

export const DOUBLE_PAGE_DIRECTIONS: ReadonlyArray<{
  value: DoublePageDirection;
  label: string;
}> = [
  { value: "ltr", label: "从左到右（书籍）" },
  { value: "rtl", label: "从右到左（日漫）" }
];

export const WIDE_SPREAD_ASPECT_THRESHOLD = 1.15;
export const DOUBLE_PAGE_SIMILAR_ASPECT_RATIO_LIMIT = 1.35;
export const DOUBLE_PAGE_MIN_WIDTH_SHARE = 0.38;
export const MANGA_PAGE_GAP_PX = 8;
export const DEFAULT_MANGA_PAGE_ASPECT = 1.42;
export const MAX_MANGA_DOM_SCROLL_HEIGHT = 6_000_000;

export function isPreviewReadingMode(value: unknown): value is PreviewReadingMode {
  return value === "single" || value === "manga" || value === "double-page";
}

export function isDoublePageDirection(value: unknown): value is DoublePageDirection {
  return value === "rtl" || value === "ltr";
}

export function isLandscapeMedia(
  media: Pick<MediaRecord, "width" | "height">,
  measured?: { naturalWidth: number; naturalHeight: number } | null
): boolean {
  const width = measured?.naturalWidth ?? media.width ?? 0;
  const height = measured?.naturalHeight ?? media.height ?? 0;
  if (width <= 0 || height <= 0) {
    return false;
  }
  return width / height >= WIDE_SPREAD_ASPECT_THRESHOLD;
}

export function isDoublePagePairable(
  media: MediaRecord | undefined,
  _measuredSizes?: ReadonlyMap<number, { naturalWidth: number; naturalHeight: number }>
): boolean {
  return Boolean(media && (media.kind === "image" || media.kind === "video"));
}

export interface DoublePageLayoutInputPage {
  naturalWidth: number;
  naturalHeight: number;
}

export interface DoublePageLayoutPageBox {
  naturalWidth: number;
  naturalHeight: number;
  fitWidth: number;
  fitHeight: number;
  fitScale: number;
}

export interface DoublePageSpreadLayout {
  pages: DoublePageLayoutPageBox[];
  spreadWidth: number;
  spreadHeight: number;
  effectiveFitScale: number;
  equalHeight: boolean;
}

function containDoublePageBox(
  naturalWidth: number,
  naturalHeight: number,
  maxWidth: number,
  maxHeight: number
): DoublePageLayoutPageBox {
  const safeW = Math.max(1, naturalWidth);
  const safeH = Math.max(1, naturalHeight);
  const scale = Math.min(Math.max(1, maxWidth) / safeW, Math.max(1, maxHeight) / safeH);
  return {
    naturalWidth: safeW,
    naturalHeight: safeH,
    fitWidth: Math.max(1, safeW * scale),
    fitHeight: Math.max(1, safeH * scale),
    fitScale: Math.max(0.001, scale)
  };
}

export function computeDoublePageSpreadLayout(args: {
  pages: ReadonlyArray<DoublePageLayoutInputPage>;
  stageWidth: number;
  stageHeight: number;
  gapPx?: number;
}): DoublePageSpreadLayout {
  const { pages, stageWidth, stageHeight, gapPx = 8 } = args;
  const W = Math.max(1, stageWidth);
  const H = Math.max(1, stageHeight);

  if (pages.length === 0) {
    return {
      pages: [],
      spreadWidth: 0,
      spreadHeight: 0,
      effectiveFitScale: 1,
      equalHeight: true
    };
  }

  if (pages.length === 1) {
    const box = containDoublePageBox(pages[0].naturalWidth, pages[0].naturalHeight, W, H);
    return {
      pages: [box],
      spreadWidth: box.fitWidth,
      spreadHeight: box.fitHeight,
      effectiveFitScale: box.fitScale,
      equalHeight: true
    };
  }

  const p0 = {
    w: Math.max(1, pages[0].naturalWidth),
    h: Math.max(1, pages[0].naturalHeight)
  };
  const p1 = {
    w: Math.max(1, pages[1].naturalWidth),
    h: Math.max(1, pages[1].naturalHeight)
  };
  const a0 = p0.w / p0.h;
  const a1 = p1.w / p1.h;
  const aspectRatioDiff = Math.max(a0, a1) / Math.min(a0, a1);
  const gap = Math.max(0, gapPx);
  const availW = Math.max(2, W - gap);

  if (aspectRatioDiff <= DOUBLE_PAGE_SIMILAR_ASPECT_RATIO_LIMIT) {
    const h = Math.max(1, Math.min(H, availW / (a0 + a1)));
    const w0 = Math.max(1, h * a0);
    const w1 = Math.max(1, h * a1);
    const box0: DoublePageLayoutPageBox = {
      naturalWidth: p0.w,
      naturalHeight: p0.h,
      fitWidth: w0,
      fitHeight: h,
      fitScale: Math.max(0.001, h / p0.h)
    };
    const box1: DoublePageLayoutPageBox = {
      naturalWidth: p1.w,
      naturalHeight: p1.h,
      fitWidth: w1,
      fitHeight: h,
      fitScale: Math.max(0.001, h / p1.h)
    };
    return {
      pages: [box0, box1],
      spreadWidth: w0 + w1 + gap,
      spreadHeight: h,
      effectiveFitScale: Math.min(box0.fitScale, box1.fitScale),
      equalHeight: true
    };
  }

  const sqrt0 = Math.sqrt(a0);
  const sqrt1 = Math.sqrt(a1);
  const share0 = Math.min(
    1 - DOUBLE_PAGE_MIN_WIDTH_SHARE,
    Math.max(DOUBLE_PAGE_MIN_WIDTH_SHARE, sqrt0 / (sqrt0 + sqrt1))
  );
  const budget0 = availW * share0;
  const budget1 = availW - budget0;

  let box0 = containDoublePageBox(p0.w, p0.h, budget0, H);
  let box1 = containDoublePageBox(p1.w, p1.h, budget1, H);
  const spare0 = Math.max(0, budget0 - box0.fitWidth);
  const spare1 = Math.max(0, budget1 - box1.fitWidth);

  if (spare0 > 0.5 && spare1 <= 0.5) {
    box1 = containDoublePageBox(p1.w, p1.h, budget1 + spare0, H);
  } else if (spare1 > 0.5 && spare0 <= 0.5) {
    box0 = containDoublePageBox(p0.w, p0.h, budget0 + spare1, H);
  }

  return {
    pages: [box0, box1],
    spreadWidth: box0.fitWidth + box1.fitWidth + gap,
    spreadHeight: Math.max(box0.fitHeight, box1.fitHeight),
    effectiveFitScale: Math.min(box0.fitScale, box1.fitScale),
    equalHeight: false
  };
}

export interface DoublePageSpreadResolution {
  /** Logical media indices in folder order (1 or 2 items). */
  indices: number[];
  /** Visual left-to-right display order according to reading direction. */
  visualOrderIndices: number[];
  /** Leading index of the spread. */
  anchorIndex: number;
}

export function resolveDoublePageSpread(args: {
  slots: ReadonlyMap<number, MediaRecord>;
  totalCount: number;
  selectedIndex: number;
  coverSolo: boolean;
  direction: DoublePageDirection;
  measuredSizes?: ReadonlyMap<number, { naturalWidth: number; naturalHeight: number }>;
}): DoublePageSpreadResolution {
  const { slots, totalCount, selectedIndex, coverSolo, direction, measuredSizes } = args;
  if (totalCount <= 0 || selectedIndex < 0 || selectedIndex >= totalCount) {
    return { indices: [], visualOrderIndices: [], anchorIndex: -1 };
  }

  const solo = (index: number): DoublePageSpreadResolution => ({
    indices: [index],
    visualOrderIndices: [index],
    anchorIndex: index
  });

  if (coverSolo && selectedIndex === 0) {
    return solo(0);
  }

  const current = slots.get(selectedIndex);
  if (!current || !isDoublePagePairable(current, measuredSizes)) {
    return solo(selectedIndex);
  }

  const minPairIndex = coverSolo ? 1 : 0;
  let runStart = selectedIndex;
  const maxWalkBack = 64;
  while (runStart > minPairIndex && selectedIndex - runStart < maxWalkBack) {
    const prev = slots.get(runStart - 1);
    if (!prev || !isDoublePagePairable(prev, measuredSizes)) {
      break;
    }
    runStart -= 1;
  }

  const hitUnloadedGap = runStart > minPairIndex && !slots.has(runStart - 1);
  const parityOffset = hitUnloadedGap
    ? (selectedIndex - minPairIndex) % 2
    : (selectedIndex - runStart) % 2;

  let pairIndices: number[];
  if (parityOffset === 1 && selectedIndex - 1 >= minPairIndex) {
    pairIndices = [selectedIndex - 1, selectedIndex];
  } else {
    const nextIndex = selectedIndex + 1;
    if (nextIndex < totalCount) {
      const nextMedia = slots.get(nextIndex);
      if (nextMedia === undefined || isDoublePagePairable(nextMedia, measuredSizes)) {
        pairIndices = [selectedIndex, nextIndex];
      } else {
        pairIndices = [selectedIndex];
      }
    } else {
      pairIndices = [selectedIndex];
    }
  }

  const visualOrderIndices =
    pairIndices.length === 2 && direction === "rtl"
      ? [pairIndices[1], pairIndices[0]]
      : [...pairIndices];

  return {
    indices: pairIndices,
    visualOrderIndices,
    anchorIndex: pairIndices[0]
  };
}

export function stepDoublePageIndex(args: {
  slots: ReadonlyMap<number, MediaRecord>;
  totalCount: number;
  selectedIndex: number;
  direction: "previous" | "next";
  coverSolo: boolean;
  readingDirection: DoublePageDirection;
  measuredSizes?: ReadonlyMap<number, { naturalWidth: number; naturalHeight: number }>;
}): number | null {
  const { slots, totalCount, selectedIndex, direction, coverSolo, readingDirection, measuredSizes } =
    args;
  if (totalCount <= 0 || selectedIndex < 0 || selectedIndex >= totalCount) {
    return null;
  }
  const currentSpread = resolveDoublePageSpread({
    slots,
    totalCount,
    selectedIndex,
    coverSolo,
    direction: readingDirection,
    measuredSizes
  });
  if (currentSpread.indices.length === 0) {
    return null;
  }
  if (direction === "next") {
    const nextIndex = currentSpread.indices[currentSpread.indices.length - 1] + 1;
    return nextIndex < totalCount ? nextIndex : null;
  }
  const prevEnd = currentSpread.indices[0] - 1;
  if (prevEnd < 0) {
    return null;
  }
  const prevSpread = resolveDoublePageSpread({
    slots,
    totalCount,
    selectedIndex: prevEnd,
    coverSolo,
    direction: readingDirection,
    measuredSizes
  });
  return prevSpread.anchorIndex >= 0 ? prevSpread.anchorIndex : prevEnd;
}

export interface MangaStripLayout {
  /** Offset from top of strip for each index i, plus totalHeight at [totalCount]. */
  offsets: Float64Array;
  heights: Float64Array;
  totalHeight: number;
  columnWidth: number;
}

export function estimateMangaPageHeight(
  media: Pick<MediaRecord, "id" | "width" | "height" | "kind"> | undefined,
  columnWidth: number,
  measuredSizes?: ReadonlyMap<number, { naturalWidth: number; naturalHeight: number }>
): number {
  const safeWidth = Math.max(120, columnWidth);
  if (media) {
    const measured = measuredSizes?.get(media.id);
    const width = measured?.naturalWidth ?? media.width ?? 0;
    const height = measured?.naturalHeight ?? media.height ?? 0;
    if (width > 0 && height > 0) {
      const ratio = Math.min(8, Math.max(0.2, height / width));
      return Math.max(120, Math.round(safeWidth * ratio));
    }
    if (media.kind === "video") {
      return Math.max(220, Math.round(safeWidth * 0.5625));
    }
    if (media.kind !== "image") {
      return Math.min(360, Math.max(200, Math.round(safeWidth * 0.42)));
    }
  }
  return Math.max(180, Math.round(safeWidth * DEFAULT_MANGA_PAGE_ASPECT));
}

export function computeMangaStripLayout(args: {
  totalCount: number;
  columnWidth: number;
  slots: ReadonlyMap<number, MediaRecord>;
  measuredSizes?: ReadonlyMap<number, { naturalWidth: number; naturalHeight: number }>;
  gapPx?: number;
}): MangaStripLayout {
  const { totalCount, columnWidth, slots, measuredSizes, gapPx = MANGA_PAGE_GAP_PX } = args;
  const count = Math.max(0, totalCount);
  const offsets = new Float64Array(count + 1);
  const heights = new Float64Array(count);
  let y = 0;
  for (let i = 0; i < count; i += 1) {
    offsets[i] = y;
    const height = estimateMangaPageHeight(slots.get(i), columnWidth, measuredSizes);
    heights[i] = height;
    y += height + (i + 1 < count ? gapPx : 0);
  }
  offsets[count] = y;
  return { offsets, heights, totalHeight: y, columnWidth };
}

export function findMangaIndexAtOffset(layout: MangaStripLayout, offsetY: number): number {
  const count = layout.heights.length;
  if (count === 0) {
    return -1;
  }
  if (offsetY <= 0) {
    return 0;
  }
  if (offsetY >= layout.totalHeight) {
    return count - 1;
  }
  let low = 0;
  let high = count - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (layout.offsets[mid] <= offsetY) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low;
}

export function resolveVisibleMangaRange(args: {
  layout: MangaStripLayout;
  scrollTop: number;
  viewportHeight: number;
  overscanBefore?: number;
  overscanAfter?: number;
}): { start: number; end: number; activeIndex: number } {
  const {
    layout,
    scrollTop,
    viewportHeight,
    overscanBefore = 2,
    overscanAfter = 3
  } = args;
  const count = layout.heights.length;
  if (count === 0) {
    return { start: 0, end: -1, activeIndex: -1 };
  }
  const firstVisible = findMangaIndexAtOffset(layout, scrollTop);
  const lastVisible = findMangaIndexAtOffset(layout, scrollTop + Math.max(1, viewportHeight));
  const focusOffset = scrollTop + Math.max(1, viewportHeight) * 0.35;
  const activeIndex = findMangaIndexAtOffset(layout, focusOffset);
  return {
    start: Math.max(0, firstVisible - overscanBefore),
    end: Math.min(count - 1, lastVisible + overscanAfter),
    activeIndex
  };
}

export interface MangaScrollMetrics {
  virtualHeight: number;
  domHeight: number;
  viewportHeight: number;
  virtualMaxScroll: number;
  domMaxScroll: number;
  compressed: boolean;
}

export function resolveMangaScrollMetrics(args: {
  totalHeight: number;
  viewportHeight: number;
  maxDomHeight?: number;
}): MangaScrollMetrics {
  const maxDomHeight = args.maxDomHeight ?? MAX_MANGA_DOM_SCROLL_HEIGHT;
  const safeViewport = Math.max(1, args.viewportHeight);
  const virtualHeight = Math.max(safeViewport, args.totalHeight);
  const compressed = virtualHeight > maxDomHeight;
  const domHeight = compressed ? maxDomHeight : virtualHeight;
  return {
    virtualHeight,
    domHeight,
    viewportHeight: safeViewport,
    virtualMaxScroll: Math.max(0, virtualHeight - safeViewport),
    domMaxScroll: Math.max(0, domHeight - safeViewport),
    compressed
  };
}

export function mangaDomToVirtualScrollTop(
  domScrollTop: number,
  metrics: MangaScrollMetrics
): number {
  const clampedDom = Math.max(0, Math.min(metrics.domMaxScroll, domScrollTop));
  if (!metrics.compressed || metrics.domMaxScroll <= 0) {
    return Math.max(0, Math.min(metrics.virtualMaxScroll, clampedDom));
  }
  return (clampedDom / metrics.domMaxScroll) * metrics.virtualMaxScroll;
}

export function mangaVirtualToDomScrollTop(
  virtualScrollTop: number,
  metrics: MangaScrollMetrics
): number {
  const clampedVirtual = Math.max(0, Math.min(metrics.virtualMaxScroll, virtualScrollTop));
  if (!metrics.compressed || metrics.virtualMaxScroll <= 0) {
    return Math.max(0, Math.min(metrics.domMaxScroll, clampedVirtual));
  }
  return (clampedVirtual / metrics.virtualMaxScroll) * metrics.domMaxScroll;
}

export function mangaPageDomTop(args: {
  virtualOffset: number;
  virtualScrollTop: number;
  domScrollTop: number;
  compressed: boolean;
}): number {
  if (!args.compressed) {
    return args.virtualOffset;
  }
  return args.domScrollTop + (args.virtualOffset - args.virtualScrollTop);
}

export interface MangaScrollAnchor {
  /** 0-based page index anchored at `viewportY`. */
  index: number;
  /** Normalized vertical progress inside the anchored page (`0..1`). */
  fractionInPage: number;
  /** Distance in CSS px from the top of the viewport where that point sits. */
  viewportY: number;
}

export function captureMangaScrollAnchor(args: {
  layout: MangaStripLayout;
  virtualScrollTop: number;
  viewportY: number;
  preferredIndex?: number;
}): MangaScrollAnchor | null {
  const count = args.layout.heights.length;
  if (count === 0) {
    return null;
  }
  const targetOffset = Math.max(0, args.virtualScrollTop + args.viewportY);
  const index =
    args.preferredIndex !== undefined &&
    args.preferredIndex >= 0 &&
    args.preferredIndex < count
      ? args.preferredIndex
      : findMangaIndexAtOffset(args.layout, targetOffset);
  if (index < 0) {
    return null;
  }
  const pageTop = args.layout.offsets[index] ?? 0;
  const pageHeight = Math.max(1, args.layout.heights[index] ?? 1);
  const fractionInPage = Math.max(0, Math.min(1, (targetOffset - pageTop) / pageHeight));
  return {
    index,
    fractionInPage,
    viewportY: args.viewportY
  };
}

export function resolveVirtualScrollTopForAnchor(args: {
  layout: MangaStripLayout;
  anchor: MangaScrollAnchor;
  virtualMaxScroll: number;
}): number {
  const count = args.layout.heights.length;
  if (count === 0) {
    return 0;
  }
  const safeIndex = Math.max(0, Math.min(count - 1, args.anchor.index));
  const pageTop = args.layout.offsets[safeIndex] ?? 0;
  const pageHeight = args.layout.heights[safeIndex] ?? 0;
  const fraction = Math.max(0, Math.min(1, args.anchor.fractionInPage));
  const raw = pageTop + fraction * pageHeight - args.anchor.viewportY;
  return Math.max(0, Math.min(args.virtualMaxScroll, raw));
}

export function resolveMangaZoomScrollLeft(args: {
  previousColumnWidth: number;
  nextColumnWidth: number;
  viewportWidth: number;
  previousScrollLeft: number;
  pointerViewportX: number;
  horizontalPaddingPx?: number;
}): number {
  const pad = args.horizontalPaddingPx ?? 24;
  const prevCanvasW = Math.max(args.viewportWidth, args.previousColumnWidth + pad);
  const nextCanvasW = Math.max(args.viewportWidth, args.nextColumnWidth + pad);
  const maxNextScrollLeft = Math.max(0, nextCanvasW - args.viewportWidth);
  if (maxNextScrollLeft <= 0) {
    return 0;
  }
  const prevPageLeft = (prevCanvasW - args.previousColumnWidth) / 2;
  const nextPageLeft = (nextCanvasW - args.nextColumnWidth) / 2;
  const safePrevCol = Math.max(1, args.previousColumnWidth);
  const fractionX = Math.max(
    0,
    Math.min(1, (args.previousScrollLeft + args.pointerViewportX - prevPageLeft) / safePrevCol)
  );
  const raw = nextPageLeft + fractionX * args.nextColumnWidth - args.pointerViewportX;
  return Math.max(0, Math.min(maxNextScrollLeft, raw));
}
