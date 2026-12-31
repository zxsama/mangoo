import type { BrowseStatus, MediaRecord } from "@mangoo/core-client";
import { JUSTIFIED_FULL_TOTAL_MAX_ITEMS } from "../features/media-grid/windowedMediaGeometry.ts";

type MediaRange = { start: number; end: number };

export function folderScanCovered(status: BrowseStatus | undefined, initialRootScan: boolean): boolean {
  return status?.coveredByWatch === true || status?.orderedInventory === true ||
    (initialRootScan && (status === undefined || status.counting));
}

export function scanRefreshIntervalMs(
  status: BrowseStatus | undefined,
  useInventory: boolean,
  total: number,
  options?: {
    searchActive?: boolean;
    hasCompletedInitialScan?: boolean;
  }
): number | null {
  // Active search/filter views and already-scanned roots doing background
  // rescans rely on browse-status revision updates and task-completion reloads;
  // running a blind 1.5s interval timer would continuously re-execute full
  // search/folder queries even when nothing in the catalog changed.
  if (options?.searchActive || options?.hasCompletedInitialScan) return null;
  if (!useInventory || status?.fileCount == null) return 1500;
  // Ordered inventory pages retain their positions. The revision poller
  // fills any gaps and replaces the snapshot when the scan ends.
  if (status.orderedInventory && status.fileCount === total) return null;
  return status.fileCount >= 1000 && (status.counting || status.fileCount === total) ? 4000 : 1500;
}

export function folderCoverWindow(
  visible: number[],
  rendered: number[],
  columns: number,
  fastScrolling: boolean
): number[] {
  if (fastScrolling || visible.length === 0) return [];
  // The virtualizer may retain distant folder rows after a jump into the media grid.
  const first = visible[0] - columns;
  const last = visible[visible.length - 1] + columns;
  const indexes = new Set(visible);
  for (const index of rendered) {
    if (index >= first && index <= last) indexes.add(index);
  }
  return [...indexes];
}

export const INITIAL_MEDIA_WINDOW_LIMIT = 96;
export const MEDIA_WINDOW_MAX_LIMIT = 256;
const MAX_WINDOW_RECORDS = 4096;
const RETAIN_WINDOW_RECORDS = 3072;

// Only the absolute-index layouts can forget a slot without shifting other rows.
// Trim in batches to avoid rebuilding range and cursor bookkeeping on every scroll.
export function mediaWindowEviction(
  slots: ReadonlyMap<number, Pick<MediaRecord, "id">>,
  total: number,
  viewport: MediaRange,
  incoming: MediaRange,
  selectedId: number | null
) {
  const added = incoming.end - incoming.start;
  if (total <= JUSTIFIED_FULL_TOTAL_MAX_ITEMS || added <= 0 || slots.size + added <= MAX_WINDOW_RECORDS) {
    return undefined;
  }
  let selectedIndex: number | undefined;
  if (selectedId !== null) {
    for (const [index, item] of slots) {
      if (item.id === selectedId) {
        selectedIndex = index;
        break;
      }
    }
  }

  const indexes = new Set<number>();
  const ids = new Set<number>();
  for (const [index, item] of slots) {
    if (slots.size - indexes.size <= RETAIN_WINDOW_RECORDS) break;
    if (
      index < INITIAL_MEDIA_WINDOW_LIMIT ||
      (index >= viewport.start - MEDIA_WINDOW_MAX_LIMIT && index < viewport.end + MEDIA_WINDOW_MAX_LIMIT) ||
      (index >= incoming.start - MEDIA_WINDOW_MAX_LIMIT && index < incoming.end + MEDIA_WINDOW_MAX_LIMIT) ||
      (selectedIndex !== undefined && Math.abs(index - selectedIndex) <= INITIAL_MEDIA_WINDOW_LIMIT)
    ) continue;
    indexes.add(index);
    ids.add(item.id);
  }
  if (!indexes.size) return undefined;
  for (const [index, item] of slots) {
    if (!indexes.has(index)) ids.delete(item.id);
  }
  return { indexes, ids };
}

export function applyMediaWindowSlots<T extends Pick<MediaRecord, "id">>(
  current: ReadonlyMap<number, T>,
  totalCount: number,
  offset: number,
  items: readonly T[],
  evicted?: ReadonlySet<number>
): { slots: Map<number, T>; displacedIndexes: Set<number> } {
  const displacedIndexes = new Set<number>();
  if (!items.length && !evicted?.size) {
    return {
      slots: current instanceof Map ? current : new Map(current),
      displacedIndexes
    };
  }
  const next = new Map(current);
  if (evicted) {
    for (const index of evicted) next.delete(index);
  }
  const writeStart = Math.max(0, offset);
  const writeEnd = Math.min(totalCount, offset + items.length);
  const incomingIds = new Set<number>();
  for (let index = 0; index < items.length; index += 1) {
    const targetIndex = offset + index;
    if (targetIndex >= 0 && targetIndex < totalCount) {
      incomingIds.add(items[index].id);
    }
  }
  for (const [slotIndex, existing] of next) {
    if (slotIndex >= totalCount) {
      next.delete(slotIndex);
      displacedIndexes.add(slotIndex);
      continue;
    }
    if ((slotIndex < writeStart || slotIndex >= writeEnd) && incomingIds.has(existing.id)) {
      next.delete(slotIndex);
      displacedIndexes.add(slotIndex);
    }
  }
  for (let index = 0; index < items.length; index += 1) {
    const targetIndex = offset + index;
    if (targetIndex >= 0 && targetIndex < totalCount) {
      next.set(targetIndex, items[index]);
    }
  }
  return { slots: next, displacedIndexes };
}

export function excludeMediaSlots(ranges: readonly MediaRange[], indexes: ReadonlySet<number>): MediaRange[] {
  const kept: MediaRange[] = [];
  for (const { start, end } of ranges) {
    let from = start;
    for (let i = start; i < end; i++) {
      if (!indexes.has(i)) continue;
      if (from < i) kept.push({ start: from, end: i });
      from = i + 1;
    }
    if (from < end) kept.push({ start: from, end });
  }
  return kept;
}

export function mergeLoadedMediaRanges(current: MediaRange[], start: number, end: number): MediaRange[] {
  if (end <= start) return current;
  const ranges = [...current, { start, end }].sort((a, b) => a.start - b.start);
  const merged: MediaRange[] = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (!previous || range.start > previous.end) {
      merged.push({ ...range });
    } else {
      previous.end = Math.max(previous.end, range.end);
    }
  }
  return merged;
}

// Trim both loaded edges. A small gap along the moving edge can read a few
// more rows in the same direction without fetching the neighboring page again.
export function missingMediaWindow(
  ranges: readonly MediaRange[],
  start: number,
  end: number,
  total: number,
  minimum: number
): MediaRange | null {
  let lower = 0;
  let upper = total;
  for (const range of ranges) {
    if (range.start <= start) {
      start = Math.max(start, range.end);
      lower = range.end;
      if (start >= end) return null;
    } else if (range.end >= end) {
      upper = range.start;
      end = Math.min(end, upper);
      break;
    }
  }
  if (start >= end) return null;
  if (end - start < minimum) {
    if (end === upper) {
      start = Math.max(lower, end - minimum);
    } else {
      end = Math.min(upper, start + minimum);
    }
  }
  return { start, end };
}
