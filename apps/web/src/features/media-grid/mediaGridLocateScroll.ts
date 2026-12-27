export const MEDIA_LOCATE_SCROLL_MIN_DURATION_MS = 180;
export const MEDIA_LOCATE_SCROLL_MAX_DURATION_MS = 320;
export const MEDIA_LOCATE_MAX_APPROACH_PX = 1600;

export function resolveCenteredMediaScrollTop(
  placement: { top: number; height: number },
  viewportHeight: number,
  totalSize: number
): number {
  const maxScrollTop = Math.max(0, totalSize - Math.max(0, viewportHeight));
  const centered = placement.top + placement.height / 2 - Math.max(0, viewportHeight) / 2;
  return Math.max(0, Math.min(maxScrollTop, centered));
}

export function resolvePhysicalLocateScrollTop({
  placement,
  mediaOffset,
  currentScrollTop,
  viewportHeight,
  totalMediaSize,
  animated,
  preserveIfVisible
}: {
  placement: { top: number; height: number };
  mediaOffset: number;
  currentScrollTop: number;
  viewportHeight: number;
  totalMediaSize: number;
  animated: boolean;
  preserveIfVisible: boolean;
}): number {
  const safeOffset = Math.max(0, mediaOffset);
  const safeViewport = Math.max(0, viewportHeight);
  const totalPhysicalSize = safeOffset + Math.max(0, totalMediaSize);
  const maxPhysicalScrollTop = Math.max(0, totalPhysicalSize - safeViewport);
  const clampedCurrent = Math.max(0, Math.min(maxPhysicalScrollTop, currentScrollTop));

  if (safeViewport <= 0) {
    return clampedCurrent;
  }

  const physicalTop = safeOffset + placement.top;
  const physicalBottom = physicalTop + placement.height;
  const viewportTop = currentScrollTop;
  const viewportBottom = currentScrollTop + safeViewport;
  const alreadyVisible =
    physicalTop >= viewportTop - 1 && physicalBottom <= viewportBottom + 1;
  const spansViewport =
    physicalTop <= viewportTop + 1 && physicalBottom >= viewportBottom - 1;

  if (preserveIfVisible && (alreadyVisible || spansViewport)) {
    return clampedCurrent;
  }

  if (animated) {
    const centered = physicalTop + placement.height / 2 - safeViewport / 2;
    return Math.max(0, Math.min(maxPhysicalScrollTop, centered));
  }

  if (physicalTop < viewportTop) {
    return Math.max(0, Math.min(maxPhysicalScrollTop, physicalTop));
  }
  if (physicalBottom > viewportBottom) {
    return Math.max(0, Math.min(maxPhysicalScrollTop, physicalBottom - safeViewport));
  }
  return clampedCurrent;
}

export function resolveAnimatedLocateScrollPlan({
  currentScrollTop,
  targetScrollTop,
  viewportHeight,
  reducedMotion
}: {
  currentScrollTop: number;
  targetScrollTop: number;
  viewportHeight: number;
  reducedMotion: boolean;
}): { from: number; to: number; durationMs: number } {
  const delta = targetScrollTop - currentScrollTop;
  const distance = Math.abs(delta);
  if (reducedMotion || distance < 2) {
    return { from: targetScrollTop, to: targetScrollTop, durationMs: 0 };
  }
  const maxApproach = Math.max(MEDIA_LOCATE_MAX_APPROACH_PX, Math.round(viewportHeight * 2.2));
  const from =
    distance > maxApproach
      ? targetScrollTop - Math.sign(delta) * maxApproach
      : currentScrollTop;
  const travel = Math.abs(targetScrollTop - from);
  const ratio = Math.min(1, travel / Math.max(1, maxApproach));
  const durationMs = Math.round(
    MEDIA_LOCATE_SCROLL_MIN_DURATION_MS +
      (MEDIA_LOCATE_SCROLL_MAX_DURATION_MS - MEDIA_LOCATE_SCROLL_MIN_DURATION_MS) *
        Math.sqrt(ratio)
  );
  return { from, to: targetScrollTop, durationMs };
}
