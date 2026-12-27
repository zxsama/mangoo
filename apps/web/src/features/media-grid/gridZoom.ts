import { workbenchLayout } from "../../design/tokens.ts";
import type { LibraryLayoutMode } from "./layoutMode.ts";

const STORAGE_KEY = "mangoo.library.thumbnail-width";
const widths = [76, 88, 100, 114, 130, workbenchLayout.tileMinWidth, 170, 196, 224, 256, 292, 336, 384, 440, 504];

export function readThumbnailWidth(): number {
  try {
    const stored = Number(window.localStorage.getItem(STORAGE_KEY));
    if (widths.includes(stored)) return stored;
  } catch { /* Storage is optional. */ }
  return workbenchLayout.tileMinWidth;
}

export function storeThumbnailWidth(value: number) {
  try {
    window.localStorage.setItem(STORAGE_KEY, String(value));
  } catch { /* Keep the in-memory setting. */ }
}

export function stepThumbnailWidth(
  current: number, direction: 1 | -1, mode: LibraryLayoutMode, viewport: number, gap: number
) {
  const columns = (width: number) => Math.max(1, Math.floor((viewport + gap) / (width + gap)));
  const snapToColumns = mode === "grid" || mode === "waterfall";
  for (let i = widths.indexOf(current) + direction; i >= 0 && i < widths.length; i += direction) {
    const next = widths[i];
    if (!snapToColumns || columns(next) !== columns(current)) return next;
  }
  return current;
}

export function listThumbnailMetrics(scale = 1) {
  const thumbHeight = Math.max(40, Math.round(72 * scale));
  const thumbWidth = Math.round(thumbHeight * 1.5);
  return { thumbHeight, thumbWidth, rowHeight: thumbHeight + 32, frameHeight: thumbHeight + 18 };
}

export interface ZoomAnchorPoint {
  folder: boolean;
  index: number;
  ratio: number;
  y: number;
}

export interface ZoomGestureAnchor extends ZoomAnchorPoint {
  clientX: number;
  clientY: number;
  expiresAt: number;
}

export const ZOOM_GESTURE_LOCK_MS = 450;
export const ZOOM_GESTURE_POINTER_DRIFT_PX = 48;

export function shouldReuseZoomGestureAnchor(
  existing: ZoomGestureAnchor | null,
  clientX: number,
  clientY: number,
  now: number
): existing is ZoomGestureAnchor {
  if (!existing || now > existing.expiresAt) return false;
  return Math.hypot(clientX - existing.clientX, clientY - existing.clientY) <= ZOOM_GESTURE_POINTER_DRIFT_PX;
}

export function resolveZoomFlipTransform(
  before: { left: number; top: number; width: number; height: number },
  after: { left: number; top: number; width: number; height: number },
  viewport: { width: number; height: number }
): {
  dx: number;
  dy: number;
  sx: number;
  sy: number;
  softFade: boolean;
} {
  const rawDx = before.left - after.left;
  const rawDy = before.top - after.top;
  const sx = after.width > 1 && before.width > 1 ? Math.max(0.55, Math.min(1.85, before.width / after.width)) : 1;
  const sy = after.height > 1 && before.height > 1 ? Math.max(0.55, Math.min(1.85, before.height / after.height)) : 1;
  const maxTravelX = Math.max(120, viewport.width * 0.55);
  const maxTravelY = Math.max(96, viewport.height * 0.45);
  const crossedRowsFar = Math.abs(rawDx) > maxTravelX || Math.abs(rawDy) > maxTravelY;
  if (!crossedRowsFar) {
    return { dx: rawDx, dy: rawDy, sx, sy, softFade: false };
  }
  const clamp = (value: number, limit: number) => Math.sign(value) * Math.min(Math.abs(value), limit);
  return {
    dx: clamp(rawDx, 96),
    dy: clamp(rawDy, 72),
    sx,
    sy,
    softFade: true
  };
}
