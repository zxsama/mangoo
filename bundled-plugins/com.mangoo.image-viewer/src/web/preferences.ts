import { useCallback, useEffect, useRef, useState } from "react";
import {
  DEFAULT_DOUBLE_PAGE_COVER_SOLO,
  DEFAULT_DOUBLE_PAGE_DIRECTION,
  DEFAULT_PREVIEW_READING_MODE,
  DEFAULT_PREVIEW_RENDER_FILTER,
  isDoublePageDirection,
  isPreviewReadingMode,
  type DoublePageDirection,
  type PreviewReadingMode,
  type PreviewRenderFilter
} from "@mangoo/web/plugin-host";

import type { ImageSortDirection, ImageSortKey } from "../shared/navigation.ts";
import type { FitMode } from "../shared/viewTransform.ts";
import { normalizeOverrides, type ShortcutOverrides } from "../shared/shortcuts.ts";

export type ViewerBackground = "interface" | "black" | "dark" | "checker" | "light";
export type WheelAction = "zoom" | "navigate";
/** Canvas interpolation. "smooth" = high-quality bilinear/area, "nearest" = hard pixels. */
export type Interpolation = "smooth" | "nearest";

export interface ViewerPreferences {
  background: ViewerBackground;
  fitMode: Extract<FitMode, "fit" | "fill" | "actual">;
  upscaleSmall: boolean;
  wheelAction: WheelAction;
  loop: boolean;
  sortKey: ImageSortKey;
  sortDirection: ImageSortDirection;
  slideshowSeconds: number;
  pixelatedZoom: boolean;
  confirmDelete: boolean;
  escapeCloses: boolean;
  showFilmstrip: boolean;
  showInfo: boolean;
  /** Keep the rotation/zoom when moving to the next picture. */
  keepTransform: boolean;
  /** Titlebar stays visible (true) or auto-hides and reveals on hover (false). */
  titlebarPinned: boolean;
  /** Show the frame panel automatically for animated images. */
  framesAutoOpen: boolean;
  /** Primary resampling algorithm (shared GPU Lanczos3/Manga or bilinear/nearest). */
  renderFilter: PreviewRenderFilter;
  /** Interpolation when the picture is shown larger than its pixels. */
  upscaleInterpolation: Interpolation;
  /** Interpolation when the picture is shown smaller than its pixels. */
  downscaleInterpolation: Interpolation;
  /** Single-channel view: premultiply R/G/B by alpha. */
  channelPremultiply: boolean;
  /** Show a camera RAW and its same-name JPEG as one picture. */
  pairRawJpeg: boolean;
  /** Reading mode: single picture, continuous comic strip, or double-page spread. */
  readingMode: PreviewReadingMode;
  /** Double-page spread direction (rtl for manga, ltr for books). */
  doublePageDirection: DoublePageDirection;
  /** Show page 1 alone as a cover in double-page mode. */
  doublePageCoverSolo: boolean;
  /** Legacy mirror of readingMode === "manga". */
  comicMode: boolean;
  /** Comic column width relative to the window (1 = fill). */
  comicZoom: number;
  /** Space between comic pages, px. */
  comicGap: number;
  /** Show the folder scrub bar above the filmstrip. */
  showScrubBar: boolean;
  shortcuts: ShortcutOverrides;
}

export const DEFAULT_VIEWER_PREFERENCES: ViewerPreferences = {
  background: "interface",
  fitMode: "fit",
  upscaleSmall: false,
  wheelAction: "navigate",
  loop: true,
  sortKey: "name",
  sortDirection: "asc",
  slideshowSeconds: 4,
  pixelatedZoom: true,
  confirmDelete: true,
  escapeCloses: true,
  showFilmstrip: true,
  showInfo: false,
  keepTransform: true,
  titlebarPinned: false,
  framesAutoOpen: true,
  renderFilter: DEFAULT_PREVIEW_RENDER_FILTER,
  upscaleInterpolation: "nearest",
  downscaleInterpolation: "smooth",
  channelPremultiply: false,
  pairRawJpeg: true,
  readingMode: DEFAULT_PREVIEW_READING_MODE,
  doublePageDirection: DEFAULT_DOUBLE_PAGE_DIRECTION,
  doublePageCoverSolo: DEFAULT_DOUBLE_PAGE_COVER_SOLO,
  comicMode: false,
  comicZoom: 1,
  comicGap: 0,
  showScrubBar: true,
  shortcuts: {}
};

export const SLIDESHOW_INTERVALS = [2, 3, 4, 6, 10, 20];

const STORAGE_KEY = "mangoo.imageViewer.preferences.v3";
const LEGACY_STORAGE_KEYS: Array<[key: string, dropped: string[]]> = [
  ["mangoo.imageViewer.preferences.v2", ["keepTransform"]],
  ["mangoo.imageViewer.preferences.v1", ["keepTransform", "wheelAction"]]
];

function oneOf<T extends string>(value: unknown, options: readonly T[], fallback: T): T {
  return typeof value === "string" && (options as readonly string[]).includes(value) ? (value as T) : fallback;
}

export function normalizeViewerPreferences(value: unknown): ViewerPreferences {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const d = DEFAULT_VIEWER_PREFERENCES;
  const bool = (key: keyof ViewerPreferences) => (typeof raw[key] === "boolean" ? (raw[key] as boolean) : (d[key] as boolean));
  const seconds = Number(raw.slideshowSeconds);
  const rawReadingMode = isPreviewReadingMode(raw.readingMode)
    ? raw.readingMode
    : typeof raw.comicMode === "boolean"
      ? (raw.comicMode ? "manga" : "single")
      : d.readingMode;
  return {
    background: oneOf(raw.background, ["interface", "black", "dark", "checker", "light"] as const, d.background),
    fitMode: oneOf(raw.fitMode, ["fit", "fill", "actual"] as const, d.fitMode),
    upscaleSmall: bool("upscaleSmall"),
    wheelAction: oneOf(raw.wheelAction, ["zoom", "navigate"] as const, d.wheelAction),
    loop: bool("loop"),
    sortKey: oneOf(raw.sortKey, ["name", "modified", "size", "type"] as const, d.sortKey),
    sortDirection: oneOf(raw.sortDirection, ["asc", "desc"] as const, d.sortDirection),
    slideshowSeconds: SLIDESHOW_INTERVALS.includes(seconds) ? seconds : d.slideshowSeconds,
    pixelatedZoom: bool("pixelatedZoom"),
    confirmDelete: bool("confirmDelete"),
    escapeCloses: bool("escapeCloses"),
    showFilmstrip: bool("showFilmstrip"),
    showInfo: bool("showInfo"),
    keepTransform: bool("keepTransform"),
    titlebarPinned: bool("titlebarPinned"),
    framesAutoOpen: bool("framesAutoOpen"),
    renderFilter: oneOf(
      raw.renderFilter,
      ["lanczos3", "manga", "bilinear", "nearest"] as const,
      d.renderFilter
    ),
    upscaleInterpolation: oneOf(
      raw.upscaleInterpolation,
      ["smooth", "nearest"] as const,
      typeof raw.pixelatedZoom === "boolean" ? (raw.pixelatedZoom ? "nearest" : "smooth") : d.upscaleInterpolation
    ),
    downscaleInterpolation: oneOf(raw.downscaleInterpolation, ["smooth", "nearest"] as const, d.downscaleInterpolation),
    channelPremultiply: bool("channelPremultiply"),
    pairRawJpeg: bool("pairRawJpeg"),
    readingMode: rawReadingMode,
    doublePageDirection: isDoublePageDirection(raw.doublePageDirection)
      ? raw.doublePageDirection
      : d.doublePageDirection,
    doublePageCoverSolo:
      typeof raw.doublePageCoverSolo === "boolean"
        ? raw.doublePageCoverSolo
        : d.doublePageCoverSolo,
    comicMode: rawReadingMode === "manga",
    comicZoom: Number.isFinite(Number(raw.comicZoom)) ? Math.min(3, Math.max(0.2, Number(raw.comicZoom))) : d.comicZoom,
    comicGap: [0, 8, 24].includes(Number(raw.comicGap)) ? Number(raw.comicGap) : d.comicGap,
    showScrubBar: bool("showScrubBar"),
    shortcuts: normalizeOverrides(raw.shortcuts)
  };
}

function readPreferences(): ViewerPreferences {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored === null) {
      for (const [key, dropped] of LEGACY_STORAGE_KEYS) {
        const raw = window.localStorage.getItem(key);
        if (raw === null) continue;
        const legacy = JSON.parse(raw) as Record<string, unknown>;
        for (const name of dropped) delete legacy[name];
        return normalizeViewerPreferences(legacy);
      }
      return DEFAULT_VIEWER_PREFERENCES;
    }
    return normalizeViewerPreferences(JSON.parse(stored));
  } catch {
    return DEFAULT_VIEWER_PREFERENCES;
  }
}

const PREFERENCES_PERSIST_DEBOUNCE_MS = 250;

export function useViewerPreferences(): [ViewerPreferences, (change: Partial<ViewerPreferences>) => void] {
  const [preferences, setPreferences] = useState(readPreferences);
  const pendingPersistRef = useRef<ViewerPreferences | null>(null);
  const persistTimerRef = useRef<number | null>(null);

  const flushPersist = useCallback(() => {
    if (persistTimerRef.current !== null) {
      window.clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
    }
    const pending = pendingPersistRef.current;
    if (!pending) return;
    pendingPersistRef.current = null;
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(pending));
    } catch {
      // Storage full or disabled: keep the in-memory preference.
    }
  }, []);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY) setPreferences(readPreferences());
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("pagehide", flushPersist);
    window.addEventListener("beforeunload", flushPersist);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("pagehide", flushPersist);
      window.removeEventListener("beforeunload", flushPersist);
      flushPersist();
    };
  }, [flushPersist]);

  const update = useCallback((change: Partial<ViewerPreferences>) => {
    setPreferences((current) => {
      const merged: Partial<ViewerPreferences> = { ...current, ...change };
      if ("readingMode" in change && change.readingMode !== undefined) {
        merged.comicMode = change.readingMode === "manga";
      } else if ("comicMode" in change && change.comicMode !== undefined) {
        merged.readingMode = change.comicMode ? "manga" : current.readingMode === "manga" ? "single" : current.readingMode;
      }
      const next = normalizeViewerPreferences(merged);
      pendingPersistRef.current = next;
      if (persistTimerRef.current !== null) window.clearTimeout(persistTimerRef.current);
      persistTimerRef.current = window.setTimeout(flushPersist, PREFERENCES_PERSIST_DEBOUNCE_MS);
      return next;
    });
  }, [flushPersist]);
  return [preferences, update];
}
