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
