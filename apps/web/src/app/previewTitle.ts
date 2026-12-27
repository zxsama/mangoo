export interface PreviewTitlePosition {
  current: number;
  total: number;
}

export interface DoublePageTitleEntry {
  name: string;
  pageNumber: number;
}

interface MediaPositionItem {
  id: number;
}

export function formatPreviewTitle(
  selectedName: string,
  position: PreviewTitlePosition | null | undefined
): string {
  if (!position || !isValidPosition(position.current) || !isValidPosition(position.total)) {
    return selectedName;
  }
  return `${selectedName} [${position.current}/${Math.max(position.current, position.total)}]`;
}

export function formatDoublePagePreviewTitle(
  visualPages: readonly DoublePageTitleEntry[],
  total: number
): string {
  if (visualPages.length === 0) {
    return "";
  }
  if (visualPages.length === 1) {
    return formatPreviewTitle(visualPages[0].name, {
      current: visualPages[0].pageNumber,
      total
    });
  }
  const names = visualPages.map((entry) => entry.name).join(" | ");
  const minPage = Math.min(...visualPages.map((entry) => entry.pageNumber));
  const maxPage = Math.max(...visualPages.map((entry) => entry.pageNumber));
  const safeTotal = Math.max(maxPage, normalizeCount(total));
  if (!isValidPosition(minPage) || !isValidPosition(safeTotal)) {
    return names;
  }
  return `${names} [${minPage}–${maxPage}/${safeTotal}]`;
}

export function resolvePreviewTitlePosition<T extends MediaPositionItem>({
  media,
  mediaSlots,
  mediaTotalCount,
  selectedMediaId
}: {
  media: readonly T[];
  mediaSlots: ReadonlyMap<number, T>;
  mediaTotalCount: number;
  selectedMediaId: number | null;
}): PreviewTitlePosition | null {
  if (selectedMediaId === null) {
    return null;
  }

  let matchedSlotIndex: number | null = null;
  for (const [slotIndex, item] of mediaSlots) {
    if (item.id === selectedMediaId && Number.isFinite(slotIndex) && slotIndex >= 0) {
      const normalized = Math.trunc(slotIndex);
      if (matchedSlotIndex === null || normalized < matchedSlotIndex) {
        matchedSlotIndex = normalized;
      }
    }
  }
  if (matchedSlotIndex !== null) {
    const current = matchedSlotIndex + 1;
    return {
      current,
      total: resolvePreviewTotal(mediaTotalCount, mediaSlots.size, media.length, current)
    };
  }

  const loadedIndex = media.findIndex((item) => item.id === selectedMediaId);
  if (loadedIndex < 0) {
    return null;
  }

  const current = loadedIndex + 1;
  return {
    current,
    total: resolvePreviewTotal(mediaTotalCount, mediaSlots.size, media.length, current)
  };
}

function resolvePreviewTotal(
  mediaTotalCount: number,
  slotCount: number,
  loadedCount: number,
  current: number
): number {
  return Math.max(
    normalizeCount(mediaTotalCount),
    normalizeCount(slotCount),
    normalizeCount(loadedCount),
    current
  );
}

function normalizeCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function isValidPosition(value: number): boolean {
  return Number.isFinite(value) && value >= 1;
}
