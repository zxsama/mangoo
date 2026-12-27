// Pure logic for the preview scrubber: where a pointer lands in the folder,
// where the thumb is drawn, and whether the bar is visible at all.
//
// No DOM, no React, no app imports — the whole contract is testable under
// node --test, which is where the interesting cases live (a 20000-image folder,
// a single-image folder, a zero-width track).

/**
 * How far above the bottom of the preview viewport the pointer counts as
 * "near the bottom" for revealing the floating scrubber.
 */
export const SCRUBBER_REVEAL_BAND_PX = 96;

/**
 * Bottom band reserved for the video playback bar so hovering video controls
 * never triggers the scrubber above it.
 */
export const SCRUBBER_VIDEO_CONTROLS_EXCLUSION_PX = 44;

/**
 * Extra horizontal padding on each side of the scrubber bar width that still
 * counts as approaching the scrubber.
 */
export const SCRUBBER_HORIZONTAL_REVEAL_MARGIN_PX = 48;

/**
 * Brief grace delay before hiding the bar once the pointer leaves the bottom
 * reveal band, preventing sudden flicker when grazing the upper edge.
 */
export const SCRUBBER_HIDE_DELAY_MS = 420;

/**
 * Fixed vertical clearance above the preview bottom edge so the bar sits
 * cleanly above the 38px video controls without shifting on media switches.
 */
export const SCRUBBER_BOTTOM_OFFSET_PX = 54;

export const SCRUBBER_MAX_WIDTH_PX = 460;
export const SCRUBBER_MIN_WIDTH_PX = 240;

export const SCRUBBER_THUMBNAIL_MAX_WIDTH_PX = 180;
export const SCRUBBER_THUMBNAIL_MAX_HEIGHT_PX = 132;
export const SCRUBBER_FALLBACK_WIDTH_PX = 96;
export const SCRUBBER_FALLBACK_HEIGHT_PX = 68;

export interface ScrubberPreviewFrameBase {
  key: string;
  width: number;
  height: number;
}

export interface ScrubberPreviewStageState<T extends ScrubberPreviewFrameBase> {
  activeSlot: 0 | 1;
  slots: [T | null, T | null];
  animated: boolean;
}

export function createInitialScrubberPreviewStageState<
  T extends ScrubberPreviewFrameBase
>(): ScrubberPreviewStageState<T> {
  return {
    activeSlot: 0,
    slots: [null, null],
    animated: false
  };
}

/**
 * Transitions the dual-slot hover preview stage without blanking:
 * - First frame mounts directly at target dimensions (`animated: false`).
 * - Same-key updates refine dimensions in place without crossfading.
 * - Distinct keys place the incoming frame in the opposite slot and flip
 *   `activeSlot`, preserving the outgoing slot for opacity crossfade.
 */
export function commitScrubberPreviewFrame<T extends ScrubberPreviewFrameBase>(
  current: ScrubberPreviewStageState<T>,
  next: T
): ScrubberPreviewStageState<T> {
  const active = current.slots[current.activeSlot];
  if (!active) {
    return {
      activeSlot: 0,
      slots: [next, null],
      animated: false
    };
  }
  if (active.key === next.key) {
    if (active.width === next.width && active.height === next.height) {
      return current;
    }
    const nextSlots: [T | null, T | null] = [current.slots[0], current.slots[1]];
    nextSlots[current.activeSlot] = next;
    return {
      activeSlot: current.activeSlot,
      slots: nextSlots,
      animated: true
    };
  }
  const nextSlot: 0 | 1 = current.activeSlot === 0 ? 1 : 0;
  const nextSlots: [T | null, T | null] = [current.slots[0], current.slots[1]];
  nextSlots[nextSlot] = next;
  return {
    activeSlot: nextSlot,
    slots: nextSlots,
    animated: true
  };
}

/**
 * Half the recessed pill groove height (28px), so the circular thumb stays
 * concentric inside the rounded track ends at both 0% and 100%.
 */
export const SCRUBBER_THUMB_INSET_PX = 14;

export const SCRUBBER_THUMB_DRAG_TAU_MS = 28;
export const SCRUBBER_THUMB_JUMP_TAU_MS = 58;
export const SCRUBBER_THUMB_DISTANCE_BOOST_MS = 38;
export const SCRUBBER_THUMB_SNAP_EPSILON = 0.0004;

export function stepScrubberVisualFraction(input: {
  current: number;
  target: number;
  elapsedMs: number;
  dragging: boolean;
  reducedMotion?: boolean;
}): { value: number; settled: boolean } {
  const target = Number.isFinite(input.target) ? Math.min(1, Math.max(0, input.target)) : 0;
  const current = Number.isFinite(input.current) ? Math.min(1, Math.max(0, input.current)) : target;
  const delta = target - current;
  if (input.reducedMotion || Math.abs(delta) <= SCRUBBER_THUMB_SNAP_EPSILON) {
    return { value: target, settled: true };
  }
  const dt = Number.isFinite(input.elapsedMs)
    ? Math.min(64, Math.max(1, input.elapsedMs))
    : 16;
  const baseTau = input.dragging ? SCRUBBER_THUMB_DRAG_TAU_MS : SCRUBBER_THUMB_JUMP_TAU_MS;
  const distanceBoost = Math.min(SCRUBBER_THUMB_DISTANCE_BOOST_MS, Math.abs(delta) * 72);
  const alpha = 1 - Math.exp(-dt / (baseTau + distanceBoost));
  const next = current + delta * alpha;
  if (Math.abs(target - next) <= SCRUBBER_THUMB_SNAP_EPSILON) {
    return { value: target, settled: true };
  }
  return { value: next, settled: false };
}

export function isPointerInScrubberRevealZone(input: {
  clientX: number;
  clientY: number;
  stageLeft: number;
  stageWidth: number;
  stageBottom: number;
  isVideo: boolean;
  overVideoControls?: boolean;
}): boolean {
  if (
    input.overVideoControls ||
    !Number.isFinite(input.clientX) ||
    !Number.isFinite(input.clientY) ||
    !Number.isFinite(input.stageLeft) ||
    !Number.isFinite(input.stageWidth) ||
    !Number.isFinite(input.stageBottom) ||
    input.stageWidth <= 0
  ) {
    return false;
  }

  const distanceFromBottom = input.stageBottom - input.clientY;
  if (distanceFromBottom < 0 || distanceFromBottom > SCRUBBER_REVEAL_BAND_PX) {
    return false;
  }
  if (input.isVideo && distanceFromBottom < SCRUBBER_VIDEO_CONTROLS_EXCLUSION_PX) {
    return false;
  }

  const barWidth = scrubberBarWidthPx(input.stageWidth);
  const centerX = input.stageLeft + input.stageWidth / 2;
  const halfRevealWidth = Math.min(
    input.stageWidth / 2,
    barWidth / 2 + SCRUBBER_HORIZONTAL_REVEAL_MARGIN_PX
  );
  return Math.abs(input.clientX - centerX) <= halfRevealWidth;
}

export function scrubberBarWidthPx(stageWidth: number): number {
  if (!Number.isFinite(stageWidth) || stageWidth <= 0) {
    return 0;
  }
  const safeMax = Math.max(0, stageWidth - 28);
  const preferred = Math.max(stageWidth * 0.46, Math.min(SCRUBBER_MIN_WIDTH_PX, safeMax));
  return Math.max(0, Math.min(SCRUBBER_MAX_WIDTH_PX, preferred, safeMax));
}

export function resolveScrubberThumbnailBox(
  naturalWidth: number | null | undefined,
  naturalHeight: number | null | undefined,
  maxWidth = SCRUBBER_THUMBNAIL_MAX_WIDTH_PX,
  maxHeight = SCRUBBER_THUMBNAIL_MAX_HEIGHT_PX
): { width: number; height: number } {
  if (
    typeof naturalWidth === "number" &&
    typeof naturalHeight === "number" &&
    Number.isFinite(naturalWidth) &&
    Number.isFinite(naturalHeight) &&
    naturalWidth > 0 &&
    naturalHeight > 0
  ) {
    const scale = Math.min(maxWidth / naturalWidth, maxHeight / naturalHeight);
    return {
      width: Math.max(24, Math.min(maxWidth, Math.round(naturalWidth * scale))),
      height: Math.max(24, Math.min(maxHeight, Math.round(naturalHeight * scale)))
    };
  }
  return {
    width: Math.min(120, maxWidth),
    height: Math.min(84, maxHeight)
  };
}

export function scrubberInsetTrack(
  track: { left: number; width: number },
  insetPx = SCRUBBER_THUMB_INSET_PX
): { left: number; width: number } {
  if (!Number.isFinite(track.width) || track.width <= 0) {
    return { left: track.left, width: 0 };
  }
  const safeInset = Math.max(0, Math.min(insetPx, Math.max(0, (track.width - 1) / 2)));
  return {
    left: track.left + safeInset,
    width: Math.max(1, track.width - safeInset * 2)
  };
}

export function scrubberCommitCadenceMs(slotLoaded: boolean): number {
  return slotLoaded ? 32 : 90;
}

export function scrubberHoverPixelStep(total: number, trackWidthPx: number): number {
  if (!Number.isFinite(total) || total <= 1 || !Number.isFinite(trackWidthPx) || trackWidthPx <= 0) {
    return 1;
  }
  return Math.max(1, Math.round((total - 1) / trackWidthPx));
}

export function resolveScrubberHoverPrefetchIndices(
  target: number,
  total: number,
  trackWidthPx: number,
  direction: -1 | 0 | 1
): number[] {
  if (!Number.isFinite(target) || !Number.isFinite(total) || total <= 1) {
    return [];
  }
  const step = scrubberHoverPixelStep(total, trackWidthPx);
  const multipliers =
    direction === 0
      ? [1, -1, 2, -2, 3, -3, 4, -4]
      : [
          direction,
          direction * 2,
          direction * 3,
          direction * 4,
          direction * 5,
          direction * 6,
          -direction,
          -direction * 2
        ];
  const seen = new Set<number>([target]);
  const indices: number[] = [];
  for (const multiplier of multipliers) {
    const candidate = clampIndex(target + multiplier * step, total);
    if (!seen.has(candidate)) {
      seen.add(candidate);
      indices.push(candidate);
    }
  }
  return indices;
}

export function resolveScrubberWarmupIndices(
  currentIndex: number,
  total: number,
  trackWidthPx: number,
  maxCount = 12
): number[] {
  if (!Number.isFinite(total) || total <= 1 || maxCount <= 0) {
    return [];
  }
  const clampedCurrent = clampIndex(currentIndex, total);
  const step = scrubberHoverPixelStep(total, trackWidthPx);
  const seen = new Set<number>();
  const indices: number[] = [];
  const push = (value: number) => {
    const candidate = clampIndex(value, total);
    if (seen.has(candidate) || indices.length >= maxCount) return;
    seen.add(candidate);
    indices.push(candidate);
  };

  for (const offset of [1, -1, 2, -2, 3, -3]) {
    push(clampedCurrent + offset * step);
  }
  const anchors = Math.max(2, maxCount - indices.length);
  for (let i = 0; i < anchors && indices.length < maxCount; i += 1) {
    const fraction = anchors === 1 ? 0 : i / (anchors - 1);
    push(fraction * (total - 1));
  }
  return indices;
}

export function resolveScrubberHoverSlotWindow(
  target: number,
  total: number,
  lookbehind = 24,
  lookahead = 24
): { start: number; end: number } {
  if (!Number.isFinite(total) || total <= 0) {
    return { start: 0, end: 0 };
  }
  const clamped = clampIndex(target, total);
  const start = Math.max(0, clamped - Math.max(0, Math.floor(lookbehind)));
  const end = Math.min(total, clamped + Math.max(1, Math.floor(lookahead)));
  return { start, end: Math.max(start + 1, end) };
}

export function scrubberStepFromWheelDelta(deltaY: number, deltaX: number): -1 | 0 | 1 {
  const primary = Math.abs(deltaY) >= Math.abs(deltaX) ? deltaY : deltaX;
  if (!Number.isFinite(primary) || primary === 0) return 0;
  return primary > 0 ? 1 : -1;
}

function clampIndex(index: number, total: number): number {
  if (!Number.isFinite(index) || total <= 0) {
    return 0;
  }
  return Math.min(total - 1, Math.max(0, Math.round(index)));
}

/**
 * The 0-based folder index a pointer position addresses.
 *
 * On a large folder one pixel of track spans many images (20000 images over an
 * 800px track is ~25 per pixel). That coarse step is inherent to the mapping
 * rather than a throttle, and it is why a drag that looks continuous visits
 * hundreds of images instead of twenty thousand.
 */
export function scrubberIndexForPointerX(
  pointerX: number,
  track: { left: number; width: number },
  total: number
): number {
  if (total <= 1 || !Number.isFinite(pointerX)) {
    return 0;
  }
  if (!Number.isFinite(track.width) || track.width <= 0) {
    // A zero-width track carries no position information; addressing the first
    // image is the only answer that cannot be wrong by an arbitrary amount.
    return 0;
  }
  const fraction = (pointerX - track.left) / track.width;
  return clampIndex(fraction * (total - 1), total);
}

/**
 * Where to draw the thumb for an index, as a 0..1 fraction of the track.
 *
 * A fraction rather than a pixel offset so the component positions the thumb
 * with a CSS percentage and this module stays free of layout assumptions. It is
 * the exact inverse of `scrubberIndexForPointerX`, which is what guarantees the
 * thumb and the displayed image agree.
 */
export function scrubberFractionForIndex(index: number, total: number): number {
  if (total <= 1 || !Number.isFinite(index)) {
    return 0;
  }
  const clamped = clampIndex(index, total);
  return clamped / (total - 1);
}

/**
 * Whether the bar is on screen.
 *
 * `dragging` wins over `pointerNearBottom` deliberately: releasing the thumb
 * outside the band must not make the bar vanish underneath the cursor.
 */
export function shouldShowScrubber(input: {
  previewOpen: boolean;
  pinned: boolean;
  pointerNearBottom: boolean;
  dragging: boolean;
}): boolean {
  if (!input.previewOpen) {
    return false;
  }
  return input.pinned || input.dragging || input.pointerNearBottom;
}
