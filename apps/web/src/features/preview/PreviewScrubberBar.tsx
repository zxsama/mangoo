import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent
} from "react";
import type { MediaRecord, ThumbnailResponse } from "@mangoo/core-client";
import {
  adoptThumbnailObjectUrl,
  captureOriginalFallbackObjectUrlToken,
  createOriginalFallbackObjectUrl,
  isBrowserRenderableImageExtension,
  isThumbnailBlobMissing,
  isThumbnailUnavailable,
  mediaPreviewKind,
  mediaThumbnailContentSignature,
  prefetchThumbnailBlob,
  previewPlaceholderDataUrl,
  readCachedOriginalFallbackObjectUrl,
  readCachedOriginalPreviewBlob,
  readCachedThumbnailObjectUrl,
  readDecodedImageDimensions,
  recordDecodedImageDimensions,
  requestOriginalPreviewBlob,
  requestThumbnailBlob,
  thumbnailObjectUrlCacheKey
} from "../../core/mediaResources";
import type { LibraryState } from "../../core/useLibraryData";
import { FileFormatArtwork } from "../media-grid/FileFormatArtwork";
import {
  SCRUBBER_FALLBACK_HEIGHT_PX,
  SCRUBBER_FALLBACK_WIDTH_PX,
  SCRUBBER_MAX_WIDTH_PX,
  SCRUBBER_THUMB_INSET_PX,
  commitScrubberPreviewFrame,
  createInitialScrubberPreviewStageState,
  resolveScrubberHoverPrefetchIndices,
  resolveScrubberHoverSlotWindow,
  resolveScrubberThumbnailBox,
  resolveScrubberWarmupIndices,
  scrubberCommitCadenceMs,
  scrubberFractionForIndex,
  scrubberIndexForPointerX,
  scrubberInsetTrack,
  scrubberStepFromWheelDelta,
  shouldShowScrubber,
  type ScrubberPreviewStageState
} from "./previewScrubber";
import {
  PILL_HALO_PAD_PX,
  SCRUBBER_OPTICAL_DEFAULTS,
  TRACK_CANVAS_BOTTOM_PAD_PX,
  TRACK_CANVAS_TOP_PAD_PX,
  TRACK_CANVAS_X_PAD_PX,
  ScrubberOpticalRenderer,
  captureStageBackdropRegion,
  createScrubberOpticalState,
  createScrubberWebGLLens,
  deriveScrubberOpticalPalette,
  emitOpticalWave,
  parseCssColorToHex,
  type ScrubberOpticalConfig,
  type ScrubberOpticalPalette,
  type ScrubberOpticalState,
  type ScrubberWebGLLens,
  type TrackGeometryMetrics
} from "./previewScrubberOptical";

export type ScrubberSource = Pick<
  LibraryState,
  "mediaSlots" | "thumbnailStatesByMediaId" | "requestMediaWindow"
> & {
  requestThumbnailStates?: LibraryState["requestThumbnailStates"];
};

interface PreviewScrubberBarProps {
  current: number;
  total: number;
  pinned: boolean;
  pointerNearBottom: boolean;
  previewOpen: boolean;
  isVideo?: boolean;
  source: ScrubberSource;
  onScrubTo: (index: number) => void;
  onScrubJumpStart?: (targetIndex: number) => void;
  onScrubJumpCancel?: () => void;
  onTogglePinned: () => void;
  onDraggingChange?: (dragging: boolean) => void;
}

const HOVER_SLOT_FETCH_THROTTLE_MS = 48;
const HOVER_THUMBNAIL_REPOLL_MS = 300;
const SCRUBBER_MAX_ORIGINAL_FALLBACK_BYTES = 16 * 1024 * 1024;
const HOVER_SLOT_LOOKBEHIND = 24;
const HOVER_SLOT_LOOKAHEAD = 24;
const SCRUBBER_IMMEDIATE_ORIGINAL_MAX_BYTES = 1_536 * 1024;
const SCRUBBER_LARGE_ORIGINAL_FALLBACK_DELAY_MS = 180;
const BUBBLE_FADE_UNMOUNT_MS = 240;
const SCRUBBER_HIDE_TAIL_MS = 320;
const BACKDROP_VIDEO_CAPTURE_INTERVAL_MS = 24;
const PIN_CANVAS_LOGICAL_SIZE = 58;
const FIXED_PILL_HEIGHT_PX = 24;
const RELEASE_HOVER_GUARD_MS = 240;
const RELEASE_HOVER_GUARD_PX = 4;
const SCRUBBER_DRAG_THRESHOLD_PX = 4;

function resolveScrubberPillWidthPx(total: number): number {
  const digits = Math.max(3, String(Math.max(1, total)).length);
  return Math.max(96, Math.round(digits * 2 * 7.6 + 52));
}

type ScrubberPreviewFrame =
  | {
      kind: "image";
      key: string;
      src: string;
      width: number;
      height: number;
    }
  | {
      kind: "fallback";
      key: string;
      entry: MediaRecord;
      width: number;
      height: number;
    };

function preloadScrubberImage(
  url: string,
  signal: AbortSignal
): Promise<{ width: number; height: number } | null> {
  const known = readDecodedImageDimensions(url);
  if (known) {
    return Promise.resolve(known);
  }
  if (signal.aborted || typeof Image === "undefined") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const img = new Image();
    let settled = false;
    const finish = (size: { width: number; height: number } | null) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      img.onload = null;
      img.onerror = null;
      if (size && size.width > 0 && size.height > 0) {
        recordDecodedImageDimensions(url, size.width, size.height);
        resolve(size);
      } else {
        resolve(null);
      }
    };
    const onAbort = () => finish(null);
    signal.addEventListener("abort", onAbort, { once: true });

    const commitLoaded = () => {
      const dims =
        img.naturalWidth > 0 && img.naturalHeight > 0
          ? { width: img.naturalWidth, height: img.naturalHeight }
          : null;
      if (!dims) {
        finish(null);
        return;
      }
      if (typeof img.decode === "function") {
        void img
          .decode()
          .then(() => finish(dims))
          .catch(() => finish(dims));
      } else {
        finish(dims);
      }
    };

    img.decoding = "async";
    img.onload = commitLoaded;
    img.onerror = () => finish(null);
    img.src = url;
    if (img.complete && img.naturalWidth > 0) {
      commitLoaded();
    }
  });
}

function readThemeOpticalColors(): { accentHex: string; bgHex: string } {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return { accentHex: "#97dbe2", bgHex: "#080c10" };
  }
  const styles = window.getComputedStyle(document.documentElement);
  const accentHex = parseCssColorToHex(styles.getPropertyValue("--accent-primary"), "#97dbe2");
  const bgHex = parseCssColorToHex(styles.getPropertyValue("--media-backdrop-base"), "#080c10");
  return { accentHex, bgHex };
}

function readNumericCssVar(styles: CSSStyleDeclaration, name: string, fallback: number, min: number, max: number): number {
  const raw = styles.getPropertyValue(name).trim();
  if (!raw) return fallback;
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function readScrubberOpticalConfig(): ScrubberOpticalConfig {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return { ...SCRUBBER_OPTICAL_DEFAULTS };
  }
  const styles = window.getComputedStyle(document.documentElement);
  return {
    frostStrength: readNumericCssVar(styles, "--scrubber-frost-strength", SCRUBBER_OPTICAL_DEFAULTS.frostStrength, 0, 1),
    distortStrength: readNumericCssVar(styles, "--scrubber-distort-strength", SCRUBBER_OPTICAL_DEFAULTS.distortStrength, 0.2, 1.8),
    distortRange: readNumericCssVar(styles, "--scrubber-distort-range", SCRUBBER_OPTICAL_DEFAULTS.distortRange, 0.35, 1.4),
    prismStrength: readNumericCssVar(styles, "--scrubber-prism-strength", SCRUBBER_OPTICAL_DEFAULTS.prismStrength, 0, 1),
    waveAmp: readNumericCssVar(styles, "--scrubber-wave-amp", SCRUBBER_OPTICAL_DEFAULTS.waveAmp, 0, 1.8),
    waveSpeed: readNumericCssVar(styles, "--scrubber-wave-speed", SCRUBBER_OPTICAL_DEFAULTS.waveSpeed, 0, 2.2),
    density: SCRUBBER_OPTICAL_DEFAULTS.density,
    glowScale: SCRUBBER_OPTICAL_DEFAULTS.glowScale
  };
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function ScrubberHoverPreviewStage({
  entry,
  thumbnail,
  onActiveFrameChange
}: {
  entry: MediaRecord | undefined;
  thumbnail?: ThumbnailResponse;
  onActiveFrameChange: (frame: ScrubberPreviewFrame | null) => void;
}) {
  const [stage, setStage] = useState<ScrubberPreviewStageState<ScrubberPreviewFrame>>(() =>
    createInitialScrubberPreviewStageState()
  );
  const stageHasActiveRef = useRef(false);
  stageHasActiveRef.current = stage.slots[stage.activeSlot] !== null;

  const entryRef = useRef(entry);
  entryRef.current = entry;
  const onActiveFrameChangeRef = useRef(onActiveFrameChange);
  onActiveFrameChangeRef.current = onActiveFrameChange;

  useEffect(() => () => {
    onActiveFrameChangeRef.current(null);
  }, []);

  const contentSignature = entry ? mediaThumbnailContentSignature(entry) : "";
  const cacheKey = entry ? thumbnailObjectUrlCacheKey(entry.id, contentSignature, null) : "";
  const fallbackToken = entry ? captureOriginalFallbackObjectUrlToken(entry) : null;
  const fallbackTokenRef = useRef(fallbackToken);
  fallbackTokenRef.current = fallbackToken;
  const placeholderUrl = entry ? previewPlaceholderDataUrl(entry) : null;
  const isEmptyWithoutCover = entry ? entry.size === 0 && !entry.customThumbnailVersion : false;
  const isImage = entry ? mediaPreviewKind(entry) === "original-image" : false;
  const thumbState = thumbnail?.state ?? entry?.thumbnailState ?? "pending";
  const hasLiveReadyThumb = Boolean(thumbnail?.state === "ready" && thumbnail.updatedAt !== null);
  const cachedThumbAtRender = cacheKey ? readCachedThumbnailObjectUrl(cacheKey) : null;
  const canLoadThumb =
    hasLiveReadyThumb || thumbState === "ready" || cachedThumbAtRender !== null;

  useLayoutEffect(() => {
    const currentEntry = entryRef.current;
    const currentFallbackToken = fallbackTokenRef.current;
    // Hold the last committed frame while crossing an unloaded slot so the
    // preview frame never collapses and pops back in.
    if (!currentEntry || !currentFallbackToken) {
      return undefined;
    }

    let cancelled = false;
    let fallbackTimer: number | null = null;
    const controller = new AbortController();

    const cleanup = () => {
      cancelled = true;
      if (fallbackTimer !== null) {
        window.clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      controller.abort();
    };

    const commitFallback = () => {
      if (cancelled) return;
      const frame: ScrubberPreviewFrame = {
        kind: "fallback",
        key: `fallback:${currentEntry.id}`,
        entry: currentEntry,
        width: SCRUBBER_FALLBACK_WIDTH_PX,
        height: SCRUBBER_FALLBACK_HEIGHT_PX
      };
      setStage((current) => commitScrubberPreviewFrame(current, frame));
      onActiveFrameChangeRef.current(frame);
    };

    const commitImageUrl = (
      url: string,
      fallbackOnError: boolean,
      preferEntryAspect = false
    ) => {
      const known = readDecodedImageDimensions(url);
      if (known) {
        const box = resolveScrubberThumbnailBox(
          known.width || (preferEntryAspect ? currentEntry.width : null),
          known.height || (preferEntryAspect ? currentEntry.height : null)
        );
        const frame: ScrubberPreviewFrame = {
          kind: "image",
          key: `img:${currentEntry.id}:${url}`,
          src: url,
          width: box.width,
          height: box.height
        };
        setStage((current) => commitScrubberPreviewFrame(current, frame));
        onActiveFrameChangeRef.current(frame);
        return;
      }

      void preloadScrubberImage(url, controller.signal).then((loaded) => {
        if (cancelled) return;
        if (!loaded) {
          if (fallbackOnError) {
            commitFallback();
          }
          return;
        }
        const box = resolveScrubberThumbnailBox(
          loaded.width || (preferEntryAspect ? currentEntry.width : null),
          loaded.height || (preferEntryAspect ? currentEntry.height : null)
        );
        const frame: ScrubberPreviewFrame = {
          kind: "image",
          key: `img:${currentEntry.id}:${url}`,
          src: url,
          width: box.width,
          height: box.height
        };
        setStage((current) => commitScrubberPreviewFrame(current, frame));
        onActiveFrameChangeRef.current(frame);
      });
    };

    if (isEmptyWithoutCover) {
      commitFallback();
      return cleanup;
    }

    const immediateThumb = readCachedThumbnailObjectUrl(cacheKey);
    if (immediateThumb) {
      commitImageUrl(immediateThumb, true);
      return cleanup;
    }

    const immediateOriginal = readCachedOriginalFallbackObjectUrl(currentFallbackToken);
    if (immediateOriginal) {
      commitImageUrl(immediateOriginal, true);
      return cleanup;
    }

    const cachedOriginalBlob = isImage ? readCachedOriginalPreviewBlob(currentEntry) : null;
    if (cachedOriginalBlob) {
      const cachedUrl = createOriginalFallbackObjectUrl(currentFallbackToken, cachedOriginalBlob);
      if (cachedUrl) {
        commitImageUrl(cachedUrl, true);
        return cleanup;
      }
    }

    const canFetchOriginal =
      isImage &&
      !isThumbnailUnavailable(currentEntry) &&
      isBrowserRenderableImageExtension(currentEntry.ext) &&
      currentEntry.size > 0 &&
      currentEntry.size <= SCRUBBER_MAX_ORIGINAL_FALLBACK_BYTES;
    const shouldTryOriginal =
      canFetchOriginal && thumbState !== "failed" && thumbState !== "unavailable";

    if (placeholderUrl && (!stageHasActiveRef.current || (!canLoadThumb && !shouldTryOriginal))) {
      commitImageUrl(placeholderUrl, !canLoadThumb && !shouldTryOriginal, true);
    }

    const loadOriginalFallback = () => {
      if (cancelled) return;
      if (!canFetchOriginal) {
        if (placeholderUrl) {
          commitImageUrl(placeholderUrl, true, true);
        } else {
          commitFallback();
        }
        return;
      }
      void requestOriginalPreviewBlob(currentEntry, {
        requestPriority: "resource",
        resourcePriority: "visible",
        abortWhenUnused: true,
        signal: controller.signal
      })
        .then((blob) => {
          if (cancelled) return;
          const url = createOriginalFallbackObjectUrl(currentFallbackToken, blob);
          if (url) {
            commitImageUrl(url, true);
          } else {
            commitFallback();
          }
        })
        .catch(() => {
          if (cancelled) return;
          if (placeholderUrl) {
            commitImageUrl(placeholderUrl, true, true);
          } else {
            commitFallback();
          }
        });
    };

    if (canLoadThumb) {
      void requestThumbnailBlob(currentEntry.id, hasLiveReadyThumb ? thumbnail?.updatedAt ?? null : null, {
        contentVersion: currentEntry.customThumbnailVersion ?? currentEntry.contentVersion,
        requestPriority: "resource",
        resourcePriority: "visible",
        batch: false,
        abortWhenUnused: true,
        signal: controller.signal
      })
        .then((blob) => {
          if (cancelled) return;
          const raced = readCachedThumbnailObjectUrl(cacheKey);
          if (raced) {
            commitImageUrl(raced, true);
            return;
          }
          const adopted = adoptThumbnailObjectUrl(cacheKey, URL.createObjectURL(blob), blob.size);
          if (adopted) {
            commitImageUrl(adopted, true);
          } else {
            loadOriginalFallback();
          }
        })
        .catch((cause) => {
          if (cancelled) return;
          if (isThumbnailBlobMissing(cause)) {
            loadOriginalFallback();
          } else if (placeholderUrl) {
            commitImageUrl(placeholderUrl, true, true);
          } else {
            commitFallback();
          }
        });
    } else if (shouldTryOriginal) {
      if (
        thumbState === "skipped_small" ||
        currentEntry.size <= SCRUBBER_IMMEDIATE_ORIGINAL_MAX_BYTES
      ) {
        loadOriginalFallback();
      } else {
        fallbackTimer = window.setTimeout(() => {
          fallbackTimer = null;
          loadOriginalFallback();
        }, SCRUBBER_LARGE_ORIGINAL_FALLBACK_DELAY_MS);
      }
    } else if (!placeholderUrl) {
      if (
        thumbState === "failed" ||
        thumbState === "unavailable" ||
        isThumbnailUnavailable(currentEntry)
      ) {
        commitFallback();
      }
    }

    return cleanup;
  }, [
    cacheKey,
    canLoadThumb,
    entry?.contentVersion,
    entry?.customThumbnailVersion,
    entry?.height,
    entry?.id,
    entry?.size,
    entry?.width,
    fallbackToken?.cacheKey,
    fallbackToken?.epoch,
    hasLiveReadyThumb,
    isEmptyWithoutCover,
    isImage,
    placeholderUrl,
    thumbState,
    thumbnail?.updatedAt
  ]);

  const activeFrame = stage.slots[stage.activeSlot];
  if (!activeFrame) {
    return null;
  }

  return (
    <div className="preview-scrubber-image">
      <div
        className="preview-scrubber-stage"
        data-animated={stage.animated ? "true" : "false"}
        data-kind={activeFrame.kind}
        style={{
          height: `${activeFrame.height}px`,
          width: `${activeFrame.width}px`
        }}
      >
        {([0, 1] as const).map((slotIndex) => {
          const frame = stage.slots[slotIndex];
          if (!frame) return null;
          const active = slotIndex === stage.activeSlot;
          return (
            <div
              key={slotIndex}
              className="preview-scrubber-layer"
              data-active={active ? "true" : "false"}
            >
              {frame.kind === "image" ? (
                <img
                  alt=""
                  className="preview-scrubber-thumb-image"
                  decoding="async"
                  draggable={false}
                  src={frame.src}
                />
              ) : (
                <div className="preview-scrubber-thumb-fallback">
                  <FileFormatArtwork file={frame.entry} />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function PreviewScrubberBar({
  current,
  total,
  pinned,
  pointerNearBottom,
  previewOpen,
  isVideo = false,
  source,
  onScrubTo,
  onScrubJumpStart,
  onScrubJumpCancel,
  onTogglePinned,
  onDraggingChange
}: PreviewScrubberBarProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const pinRef = useRef<HTMLButtonElement>(null);
  const lensCanvasRef = useRef<HTMLCanvasElement>(null);
  const trackCanvasRef = useRef<HTMLCanvasElement>(null);
  const pinCanvasRef = useRef<HTMLCanvasElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const thumbWrapRef = useRef<HTMLDivElement>(null);
  const thumbHaloCanvasRef = useRef<HTMLCanvasElement>(null);
  const captionRef = useRef<HTMLDivElement>(null);
  const captionHaloCanvasRef = useRef<HTMLCanvasElement>(null);
  const dragBadgeRef = useRef<HTMLDivElement>(null);
  const dragHaloCanvasRef = useRef<HTMLCanvasElement>(null);

  const pointer = useRef<number | null>(null);
  const frame = useRef(0);
  const lastIndex = useRef<number | null>(null);
  const lastCommitAt = useRef(-Infinity);
  const commitTimer = useRef<number | null>(null);
  const commit = useRef(onScrubTo);
  commit.current = onScrubTo;
  const scrubJumpStartRef = useRef(onScrubJumpStart);
  scrubJumpStartRef.current = onScrubJumpStart;
  const scrubJumpCancelRef = useRef(onScrubJumpCancel);
  scrubJumpCancelRef.current = onScrubJumpCancel;
  const draggingChangeRef = useRef(onDraggingChange);
  draggingChangeRef.current = onDraggingChange;
  const pointerDownClientXRef = useRef<number | null>(null);
  const hasDraggedDuringPressRef = useRef(false);
  const shownRef = useRef(0);
  const totalRef = useRef(total);
  totalRef.current = total;
  const pillWidthPx = resolveScrubberPillWidthPx(total);
  const bubbleWidthPx = Math.max(188, pillWidthPx + 16);
  const pillWidthRef = useRef(pillWidthPx);
  pillWidthRef.current = pillWidthPx;
  const bubbleWidthRef = useRef(bubbleWidthPx);
  bubbleWidthRef.current = bubbleWidthPx;
  const trackWidthRef = useRef<number>(SCRUBBER_MAX_WIDTH_PX);
  const hoverDirectionRef = useRef<-1 | 0 | 1>(0);
  const lastProbeIndexRef = useRef<number | null>(null);
  const lastSlotFetchAtRef = useRef(-Infinity);
  const releaseGuardRef = useRef<{ x: number; until: number } | null>(null);
  const lastDragBadgeLeftRef = useRef<number | null>(null);

  const [dragging, setDragging] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [probe, setProbe] = useState<{ index: number; x: number } | null>(null);
  const [focused, setFocused] = useState(false);
  const [webglFallback, setWebglFallback] = useState(false);

  const visible = shouldShowScrubber({
    previewOpen,
    pinned,
    pointerNearBottom: pointerNearBottom || hovered || focused,
    dragging
  });
  const index = Math.min(total - 1, Math.max(0, current - 1));
  const shown = dragging && probe ? probe.index : index;
  shownRef.current = shown;
  const shownFraction = scrubberFractionForIndex(shown, total);
  const showTooltip = visible && !dragging && probe !== null;

  // Keep the hover bubble mounted briefly after pointer leaves so CSS & optical contours fade out smoothly.
  const [bubbleDisplay, setBubbleDisplay] = useState<{ index: number; x: number } | null>(null);
  const bubbleUnmountTimerRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    if (showTooltip && probe) {
      if (bubbleUnmountTimerRef.current !== null) {
        window.clearTimeout(bubbleUnmountTimerRef.current);
        bubbleUnmountTimerRef.current = null;
      }
      setBubbleDisplay(probe);
      return;
    }
    if (!bubbleDisplay) return;
    if (prefersReducedMotion() || dragging) {
      if (bubbleUnmountTimerRef.current !== null) {
        window.clearTimeout(bubbleUnmountTimerRef.current);
        bubbleUnmountTimerRef.current = null;
      }
      setBubbleDisplay(null);
      const st = opticalStateRef.current;
      if (st && dragging) {
        st.bubbleVis = 0;
      }
      return;
    }
    if (bubbleUnmountTimerRef.current === null) {
      bubbleUnmountTimerRef.current = window.setTimeout(() => {
        bubbleUnmountTimerRef.current = null;
        setBubbleDisplay(null);
      }, BUBBLE_FADE_UNMOUNT_MS);
    }
  }, [bubbleDisplay, dragging, probe, showTooltip, visible]);

  useEffect(() => () => {
    if (bubbleUnmountTimerRef.current !== null) {
      window.clearTimeout(bubbleUnmountTimerRef.current);
      bubbleUnmountTimerRef.current = null;
    }
  }, []);

  const displayProbe = showTooltip && probe ? probe : bubbleDisplay;
  const target = probe?.index;
  const displayTarget = displayProbe?.index;
  const entry = displayTarget == null ? undefined : source.mediaSlots.get(displayTarget);
  const entryThumbnail = entry ? source.thumbnailStatesByMediaId[entry.id] : undefined;

  // Optical engine persistent refs
  const opticalStateRef = useRef<ScrubberOpticalState | null>(null);
  if (opticalStateRef.current === null) {
    opticalStateRef.current = createScrubberOpticalState(shownFraction, pinned);
  }
  const rendererRef = useRef<ScrubberOpticalRenderer | null>(null);
  if (rendererRef.current === null && typeof document !== "undefined") {
    rendererRef.current = new ScrubberOpticalRenderer();
  }
  const opticalConfigRef = useRef<ScrubberOpticalConfig | null>(null);
  if (opticalConfigRef.current === null) {
    opticalConfigRef.current = readScrubberOpticalConfig();
  }
  const paletteRef = useRef<ScrubberOpticalPalette | null>(null);
  const themeBgHexRef = useRef("#080c10");
  if (paletteRef.current === null) {
    const colors = readThemeOpticalColors();
    themeBgHexRef.current = colors.bgHex;
    paletteRef.current = deriveScrubberOpticalPalette(
      colors.accentHex,
      colors.bgHex,
      opticalConfigRef.current.prismStrength
    );
  }
  const webglLensRef = useRef<ScrubberWebGLLens | null>(null);
  const backdropCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const backdropCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const uvMappingRef = useRef({ offsetX: 0, offsetY: 0, scaleX: 1, scaleY: 1 });
  const backdropDirtyRef = useRef(true);
  const lastBackdropCaptureAtRef = useRef(-Infinity);
  const hasActiveThumbFrameRef = useRef(false);
  const requestStaticRenderRef = useRef<(() => void) | null>(null);
  const syncVisibilityLoopRef = useRef<(() => void) | null>(null);
  const hiddenSinceRef = useRef<number | null>(null);

  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const showTooltipRef = useRef(showTooltip);
  showTooltipRef.current = showTooltip;
  const draggingRef = useRef(dragging);
  draggingRef.current = dragging;
  const isVideoRef = useRef(isVideo);
  isVideoRef.current = isVideo;

  // Sync reactive React state into mutable optical physics state
  useLayoutEffect(() => {
    const st = opticalStateRef.current;
    if (!st) return;
    st.targetFraction = shownFraction;
    st.dragging = dragging;
    st.hovered = hovered;
    st.keyboardFocused = focused;
    st.pin.pinned = pinned;
    if (probe && !dragging) {
      const nextProbeFrac = scrubberFractionForIndex(probe.index, total);
      if (!st.probeActive && st.bubbleVis < 0.02) {
        st.probeFractionSmooth = nextProbeFrac;
      }
      st.probeFraction = nextProbeFrac;
      st.probeActive = true;
      // Avoid dual readout overlap when transitioning cleanly from drag to hover
      if (st.dragBadgeVis > 0.004) {
        st.dragBadgeVis = 0;
      }
    } else {
      st.probeActive = false;
    }
    requestStaticRenderRef.current?.();
  }, [dragging, focused, hovered, pinned, probe, shownFraction, total]);

  // Position newly mounted hover bubble before paint so the optical rAF loop owns left without React jitter
  useLayoutEffect(() => {
    const bubbleEl = bubbleRef.current;
    const shellEl = shellRef.current;
    if (!bubbleEl || !shellEl || !displayProbe) return;
    if (bubbleEl.style.left !== "") return;
    const bw = bubbleWidthRef.current;
    const sw = shellEl.clientWidth || trackWidthRef.current;
    const initialLeft = Math.max(0, Math.min(Math.max(0, sw - bw), displayProbe.x - bw * 0.5));
    bubbleEl.style.left = `${initialLeft.toFixed(2)}px`;
  }, [displayProbe !== null]);

  // Trigger backdrop recapture whenever the active or dragged media index changes
  useEffect(() => {
    backdropDirtyRef.current = true;
    requestStaticRenderRef.current?.();
    if (!visible || !previewOpen || total < 2) return undefined;
    const t1 = window.setTimeout(() => {
      backdropDirtyRef.current = true;
      requestStaticRenderRef.current?.();
    }, 32);
    const t2 = window.setTimeout(() => {
      backdropDirtyRef.current = true;
      requestStaticRenderRef.current?.();
    }, 110);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [current, previewOpen, shown, total, visible]);

  const handleActiveFrameChange = useCallback(
    (nextFrame: ScrubberPreviewFrame | null) => {
      const st = opticalStateRef.current;
      if (!st) return;
      if (!nextFrame) {
        hasActiveThumbFrameRef.current = false;
        return;
      }
      const hadActive = hasActiveThumbFrameRef.current;
      hasActiveThumbFrameRef.current = true;
      st.thumbTargetW = nextFrame.width;
      st.thumbTargetH = nextFrame.height;
      if (!hadActive || prefersReducedMotion()) {
        st.thumbBoxW = nextFrame.width;
        st.thumbBoxH = nextFrame.height;
      }
      requestStaticRenderRef.current?.();
    },
    []
  );

  // Clean up drag timers and drag callbacks on unmount
  useEffect(() => () => {
    window.cancelAnimationFrame(frame.current);
    if (commitTimer.current !== null) window.clearTimeout(commitTimer.current);
    draggingChangeRef.current?.(false);
  }, []);

  // Manage WebGL lens lifecycle across preview open/close so contexts are never leaked
  useEffect(() => {
    if (!previewOpen || total < 2) {
      if (webglLensRef.current) {
        webglLensRef.current.dispose();
        webglLensRef.current = null;
      }
      return undefined;
    }
    const lensCanvas = lensCanvasRef.current;
    if (!lensCanvas) return undefined;

    const lens = createScrubberWebGLLens(lensCanvas);
    webglLensRef.current = lens;
    setWebglFallback(lens === null);
    backdropDirtyRef.current = true;

    const onContextLost = (event: Event) => {
      event.preventDefault();
      webglLensRef.current = null;
      setWebglFallback(true);
    };
    lensCanvas.addEventListener("webglcontextlost", onContextLost);

    return () => {
      lensCanvas.removeEventListener("webglcontextlost", onContextLost);
      if (webglLensRef.current) {
        webglLensRef.current.dispose();
        webglLensRef.current = null;
      }
    };
  }, [previewOpen, total >= 2]);

  // Keep palette and optical parameters synchronized with live CSS custom properties
  useEffect(() => {
    if (!previewOpen || total < 2 || typeof MutationObserver === "undefined") return undefined;
    const syncPalette = () => {
      const colors = readThemeOpticalColors();
      const nextConfig = readScrubberOpticalConfig();
      opticalConfigRef.current = nextConfig;
      themeBgHexRef.current = colors.bgHex;
      paletteRef.current = deriveScrubberOpticalPalette(
        colors.accentHex,
        colors.bgHex,
        nextConfig.prismStrength
      );
      backdropDirtyRef.current = true;
      requestStaticRenderRef.current?.();
    };
    syncPalette();
    const observer = new MutationObserver(syncPalette);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style", "class"]
    });
    return () => observer.disconnect();
  }, [previewOpen, total >= 2]);

  // Core optical render loop: pauses completely when hidden or tab is backgrounded,
  // refreshes stage backdrop only on real media/transform changes or live video playback.
  useEffect(() => {
    if (!previewOpen || total < 2) return undefined;
    const rootEl = rootRef.current;
    const shellEl = shellRef.current;
    const trackEl = track.current;
    const pinEl = pinRef.current;
    const lensCanvas = lensCanvasRef.current;
    const trackCanvas = trackCanvasRef.current;
    const pinCanvas = pinCanvasRef.current;
    const renderer = rendererRef.current;
    const st = opticalStateRef.current;
    if (!rootEl || !shellEl || !trackEl || !pinEl || !lensCanvas || !trackCanvas || !pinCanvas || !renderer || !st) {
      return undefined;
    }

    const trackCtx = trackCanvas.getContext("2d");
    const pinCtx = pinCanvas.getContext("2d");
    if (!trackCtx) return undefined;

    if (!backdropCanvasRef.current) {
      backdropCanvasRef.current = document.createElement("canvas");
      backdropCtxRef.current = backdropCanvasRef.current.getContext("2d", { alpha: true });
    }

    const stageContainer = rootEl.closest<HTMLElement>(".central-preview-stage");
    let rafId = 0;
    let lastTime = 0;
    let geometryDirty = true;
    let lastLensTop = Number.NaN;
    let wasLiveCrossfade = false;
    let wasDragging = false;

    let cachedTrackW = Math.max(120, trackEl.clientWidth || SCRUBBER_MAX_WIDTH_PX);
    let cachedTrackH = Math.max(28, trackEl.clientHeight || 36);
    let cachedLensW = Math.max(160, lensCanvas.clientWidth || cachedTrackW + 100);
    let cachedLensH = Math.max(160, lensCanvas.clientHeight || 336);
    let cachedRenderScale = 1.5;
    let cachedLensDpr = 1;

    const geom: TrackGeometryMetrics = {
      x0: TRACK_CANVAS_X_PAD_PX - 4,
      x1: TRACK_CANVAS_X_PAD_PX + cachedTrackW + 4,
      span: Math.max(1, cachedTrackW + 8),
      minThumbX: TRACK_CANVAS_X_PAD_PX + SCRUBBER_THUMB_INSET_PX,
      maxThumbX: TRACK_CANVAS_X_PAD_PX + cachedTrackW - SCRUBBER_THUMB_INSET_PX,
      travelSpan: Math.max(1, cachedTrackW - SCRUBBER_THUMB_INSET_PX * 2),
      trackY: TRACK_CANVAS_TOP_PAD_PX + cachedTrackH * 0.5,
      logicalWidth: cachedTrackW + TRACK_CANVAS_X_PAD_PX * 2,
      logicalHeight: cachedTrackH + TRACK_CANVAS_TOP_PAD_PX + TRACK_CANVAS_BOTTOM_PAD_PX
    };

    const shellCoords = { trackCanvasDx: 0, trackCanvasDy: 0, pinCx: 0, pinCy: 0 };
    const thumbRectBuf: [number, number, number, number] = [0, 0, 0, 0];
    const pillRectBuf: [number, number, number, number] = [0, 0, 0, 0];

    const syncCanvasSizes = () => {
      const dpr = window.devicePixelRatio || 1;
      cachedRenderScale = Math.min(2, Math.max(1.5, dpr));
      cachedLensDpr = Math.min(1.5, dpr);

      const tw = Math.max(60, trackEl.clientWidth || cachedTrackW);
      const th = Math.max(28, trackEl.clientHeight || 36);
      cachedTrackW = tw;
      cachedTrackH = th;

      const logW = tw + TRACK_CANVAS_X_PAD_PX * 2;
      const logH = th + TRACK_CANVAS_TOP_PAD_PX + TRACK_CANVAS_BOTTOM_PAD_PX;
      const pixW = Math.max(2, Math.round(logW * cachedRenderScale));
      const pixH = Math.max(2, Math.round(logH * cachedRenderScale));
      if (trackCanvas.width !== pixW || trackCanvas.height !== pixH) {
        trackCanvas.width = pixW;
        trackCanvas.height = pixH;
      }

      geom.logicalWidth = logW;
      geom.logicalHeight = logH;
      geom.x0 = TRACK_CANVAS_X_PAD_PX - 4;
      geom.x1 = TRACK_CANVAS_X_PAD_PX + tw + 4;
      geom.span = Math.max(1, geom.x1 - geom.x0);
      geom.minThumbX = TRACK_CANVAS_X_PAD_PX + SCRUBBER_THUMB_INSET_PX;
      geom.maxThumbX = TRACK_CANVAS_X_PAD_PX + tw - SCRUBBER_THUMB_INSET_PX;
      geom.travelSpan = Math.max(1, geom.maxThumbX - geom.minThumbX);
      geom.trackY = TRACK_CANVAS_TOP_PAD_PX + th * 0.5;

      const pinPix = Math.round(PIN_CANVAS_LOGICAL_SIZE * cachedRenderScale);
      if (pinCanvas.width !== pinPix || pinCanvas.height !== pinPix) {
        pinCanvas.width = pinPix;
        pinCanvas.height = pinPix;
      }

      const lw = Math.max(80, lensCanvas.clientWidth || cachedLensW);
      const lh = Math.max(80, lensCanvas.clientHeight || cachedLensH);
      cachedLensW = lw;
      cachedLensH = lh;
      const lPixW = Math.max(2, Math.round(lw * cachedLensDpr));
      const lPixH = Math.max(2, Math.round(lh * cachedLensDpr));
      if (lensCanvas.width !== lPixW || lensCanvas.height !== lPixH) {
        lensCanvas.width = lPixW;
        lensCanvas.height = lPixH;
      }

      geometryDirty = false;
      backdropDirtyRef.current = true;
    };

    const hasLiveCrossfade = (): boolean => {
      if (!stageContainer) return false;
      const out = stageContainer.querySelector<HTMLCanvasElement>("canvas.central-preview-outgoing-frame");
      if (out) {
        const op = Number.parseFloat(window.getComputedStyle(out).opacity || "0");
        if (Number.isFinite(op) && op > 0.01) return true;
      }
      const transformNode = stageContainer.querySelector<HTMLElement>(".central-preview-transform");
      if (transformNode) {
        const op = Number.parseFloat(window.getComputedStyle(transformNode).opacity || "1");
        if (Number.isFinite(op) && op > 0.01 && op < 0.995) return true;
      }
      if (
        stageContainer.querySelector(
          ".double-page-layer--exit-fade, .double-page-layer--exit-fade-fast, .double-page-layer--exit-jump, .double-page-layer--enter-jump"
        )
      ) {
        return true;
      }
      return false;
    };

    let lastAnimatedFrameSeq = "";

    const hasPlayingVideo = (): boolean => {
      if (!stageContainer || !isVideoRef.current) return false;
      const v = stageContainer.querySelector<HTMLVideoElement>(
        "video.preview-video:not(.preview-video-standby)"
      );
      return Boolean(v && !v.paused && !v.ended && v.readyState >= 2);
    };

    const inspectAnimatedCanvas = (): { playing: boolean; seqChanged: boolean } => {
      if (!stageContainer) return { playing: false, seqChanged: false };
      const canvas = stageContainer.querySelector<HTMLCanvasElement>(
        "canvas.preview-animated-canvas"
      );
      if (!canvas) {
        lastAnimatedFrameSeq = "";
        return { playing: false, seqChanged: false };
      }
      const seq = canvas.dataset.frameSeq ?? "";
      const seqChanged = seq !== lastAnimatedFrameSeq;
      if (seqChanged) {
        lastAnimatedFrameSeq = seq;
      }
      return {
        playing: canvas.dataset.animatedPlaying === "true",
        seqChanged
      };
    };

    const renderSingleFrame = (now: number) => {
      const palette = paletteRef.current;
      if (!palette) return;
      if (geometryDirty) {
        syncCanvasSizes();
      }

      const reduced = prefersReducedMotion();
      const dt = lastTime > 0 ? Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000)) : 0.016;
      lastTime = now;

      // Batch DOM geometry reads before any writes to avoid layout thrashing
      const lensRect = lensCanvas.getBoundingClientRect();
      const shellRect = shellEl.getBoundingClientRect();
      const trackRect = trackEl.getBoundingClientRect();
      const trackCanvasRect = trackCanvas.getBoundingClientRect();
      const pinRect = pinEl.getBoundingClientRect();
      const dragBadgeEl = dragBadgeRef.current;
      const dragBadgeRect = dragBadgeEl ? dragBadgeEl.getBoundingClientRect() : null;
      const bubbleEl = bubbleRef.current;
      const thumbWrapEl = thumbWrapRef.current;
      const thumbWrapRect = thumbWrapEl ? thumbWrapEl.getBoundingClientRect() : null;
      const captionEl = captionRef.current;
      const captionRect = captionEl ? captionEl.getBoundingClientRect() : null;

      if (lensRect.width > 4 && lensRect.height > 4) {
        cachedLensW = lensRect.width;
        cachedLensH = lensRect.height;
      }
      if (!Number.isFinite(lastLensTop) || Math.abs(lensRect.top - lastLensTop) > 0.25) {
        lastLensTop = lensRect.top;
        backdropDirtyRef.current = true;
      }

      shellCoords.trackCanvasDx = trackCanvasRect.left - lensRect.left;
      shellCoords.trackCanvasDy = trackCanvasRect.top - lensRect.top;
      shellCoords.pinCx = pinRect.left + pinRect.width * 0.5 - lensRect.left;
      shellCoords.pinCy = pinRect.top + pinRect.height * 0.5 - lensRect.top;

      // Capture backdrop frame-accurately during drags, crossfades, animated frames, and media
      // switches so fast movement or animations never leave a stale silhouette on the WebGL lens.
      const webglLens = webglLensRef.current;
      const liveCrossfade = hasLiveCrossfade();
      const crossfadeJustEnded = wasLiveCrossfade && !liveCrossfade;
      wasLiveCrossfade = liveCrossfade;
      const dragJustEnded = wasDragging && !draggingRef.current;
      wasDragging = draggingRef.current;
      const animatedCanvasState = inspectAnimatedCanvas();
      const immediateBackdropNeeded =
        backdropDirtyRef.current ||
        liveCrossfade ||
        crossfadeJustEnded ||
        draggingRef.current ||
        dragJustEnded ||
        (!animatedCanvasState.playing && animatedCanvasState.seqChanged);
      const liveMediaBackdropNeeded =
        !immediateBackdropNeeded &&
        (hasPlayingVideo() || animatedCanvasState.playing) &&
        now - lastBackdropCaptureAtRef.current >= BACKDROP_VIDEO_CAPTURE_INTERVAL_MS;
      if (
        webglLens &&
        stageContainer &&
        backdropCanvasRef.current &&
        backdropCtxRef.current &&
        lensRect.width > 4 &&
        lensRect.height > 4 &&
        (immediateBackdropNeeded || liveMediaBackdropNeeded)
      ) {
        const cap = captureStageBackdropRegion(
          stageContainer,
          lensRect,
          backdropCanvasRef.current,
          backdropCtxRef.current,
          themeBgHexRef.current
        );
        uvMappingRef.current.offsetX = cap.uvOffsetX;
        uvMappingRef.current.offsetY = cap.uvOffsetY;
        uvMappingRef.current.scaleX = cap.uvScaleX;
        uvMappingRef.current.scaleY = cap.uvScaleY;
        webglLens.uploadScene(backdropCanvasRef.current);
        backdropDirtyRef.current = false;
        lastBackdropCaptureAtRef.current = now;
      }

      const bubbleTarget = showTooltipRef.current && hasActiveThumbFrameRef.current ? 1 : 0;
      const dragBadgeTarget = draggingRef.current ? 1 : 0;
      const opticalConfig = opticalConfigRef.current ?? SCRUBBER_OPTICAL_DEFAULTS;
      const { vNorm, speedEnergy } = renderer.stepPhysics(
        st,
        dt,
        reduced,
        trackRect,
        geom,
        bubbleTarget,
        dragBadgeTarget,
        opticalConfig
      );

      const pillW = pillWidthRef.current;
      const bubbleW = bubbleWidthRef.current;
      const shellDx = shellRect.left - lensRect.left;

      // Lock drag badge center X directly to st.thumbFraction (same physics coordinate as the orb)
      // and freeze X during release fade-out so WebGL, 2D halo, and DOM never desync.
      let dragCenterInLensX = 0;
      let dragCenterInLensY = 0;
      if (dragBadgeEl && (st.dragBadgeVis > 0.004 || dragBadgeTarget > 0)) {
        const halfBadge = pillW * 0.5;
        if (dragBadgeTarget > 0 || lastDragBadgeLeftRef.current === null) {
          const orbTrackX =
            SCRUBBER_THUMB_INSET_PX +
            st.thumbFraction * Math.max(1, cachedTrackW - SCRUBBER_THUMB_INSET_PX * 2);
          lastDragBadgeLeftRef.current = Math.max(
            halfBadge,
            Math.min(Math.max(halfBadge, cachedTrackW - halfBadge), orbTrackX)
          );
        }
        const badgeCenterX = lastDragBadgeLeftRef.current;
        dragBadgeEl.style.left = `${badgeCenterX.toFixed(2)}px`;
        dragCenterInLensX = shellDx + badgeCenterX;
        dragCenterInLensY = dragBadgeRect
          ? dragBadgeRect.top + dragBadgeRect.height * 0.5 - lensRect.top
          : shellRect.top - lensRect.top - 20 - FIXED_PILL_HEIGHT_PX * 0.5;
      } else if (dragBadgeTarget === 0 && st.dragBadgeVis <= 0.004) {
        lastDragBadgeLeftRef.current = null;
      }

      // Drive hover bubble X from st.probeFractionSmooth inside the same frame so fast hover sweeps
      // keep DOM artwork, 2D contours, and WebGL lens perfectly aligned.
      let bubbleCenterInLensX: number | null = null;
      if (bubbleEl && (st.bubbleVis > 0.004 || bubbleTarget > 0)) {
        const probeTrackX =
          SCRUBBER_THUMB_INSET_PX +
          st.probeFractionSmooth * Math.max(1, cachedTrackW - SCRUBBER_THUMB_INSET_PX * 2);
        const maxBubbleLeft = Math.max(0, shellRect.width - bubbleW);
        const bubbleLeft = Math.max(0, Math.min(maxBubbleLeft, probeTrackX - bubbleW * 0.5));
        bubbleEl.style.left = `${bubbleLeft.toFixed(2)}px`;
        bubbleCenterInLensX = shellDx + bubbleLeft + bubbleW * 0.5;
      }

      let thumbVis = 0;
      if (st.bubbleVis > 0.004 && thumbWrapRect && thumbWrapRect.width > 4 && thumbWrapRect.height > 4) {
        const liveW = thumbWrapRect.width;
        const liveH = thumbWrapRect.height;
        st.thumbBoxW = liveW;
        st.thumbBoxH = liveH;
        thumbRectBuf[0] =
          bubbleCenterInLensX !== null
            ? bubbleCenterInLensX
            : thumbWrapRect.left + liveW * 0.5 - lensRect.left;
        thumbRectBuf[1] = thumbWrapRect.top + liveH * 0.5 - lensRect.top;
        thumbRectBuf[2] = liveW * 0.5;
        thumbRectBuf[3] = liveH * 0.5;
        thumbVis = st.bubbleVis;
      }

      let pillVis = 0;
      if (st.dragBadgeVis >= st.bubbleVis && st.dragBadgeVis > 0.004 && dragBadgeEl) {
        pillRectBuf[0] = dragCenterInLensX;
        pillRectBuf[1] = dragCenterInLensY;
        pillRectBuf[2] = pillW * 0.5;
        pillRectBuf[3] = FIXED_PILL_HEIGHT_PX * 0.5;
        pillVis = st.dragBadgeVis;
      } else if (st.bubbleVis > 0.004 && captionRect && captionRect.width > 4 && captionRect.height > 4) {
        pillRectBuf[0] =
          bubbleCenterInLensX !== null
            ? bubbleCenterInLensX
            : captionRect.left + captionRect.width * 0.5 - lensRect.left;
        pillRectBuf[1] = captionRect.top + captionRect.height * 0.5 - lensRect.top;
        pillRectBuf[2] = pillW * 0.5;
        pillRectBuf[3] = FIXED_PILL_HEIGHT_PX * 0.5;
        pillVis = st.bubbleVis;
      }

      const thumbHaloCanvas = thumbHaloCanvasRef.current;
      const captionHaloCanvas = captionHaloCanvasRef.current;
      const dragHaloCanvas = dragHaloCanvasRef.current;

      renderer.renderFrame({
        state: st,
        palette,
        geom,
        vNorm,
        speedEnergy,
        renderScale: cachedRenderScale,
        trackCtx,
        pinCtx,
        pinW: PIN_CANVAS_LOGICAL_SIZE,
        pinH: PIN_CANVAS_LOGICAL_SIZE,
        webglLens,
        shellWidth: cachedLensW,
        shellHeight: cachedLensH,
        uvMapping: uvMappingRef.current,
        shellCoords,
        thumbHaloCanvas,
        thumbHaloCtx: thumbHaloCanvas ? thumbHaloCanvas.getContext("2d") : null,
        captionHaloCanvas,
        captionHaloCtx: captionHaloCanvas ? captionHaloCanvas.getContext("2d") : null,
        dragHaloCanvas,
        dragHaloCtx: dragHaloCanvas ? dragHaloCanvas.getContext("2d") : null,
        thumbRect: thumbRectBuf,
        thumbVis,
        pillRect: pillRectBuf,
        pillVis,
        captionW: pillW,
        captionH: FIXED_PILL_HEIGHT_PX,
        dragW: pillW,
        dragH: FIXED_PILL_HEIGHT_PX,
        config: opticalConfig
      });
    };

    const isFadingOut = (now: number): boolean => {
      if (visibleRef.current || hiddenSinceRef.current === null || prefersReducedMotion()) {
        return false;
      }
      if (now - hiddenSinceRef.current >= SCRUBBER_HIDE_TAIL_MS) {
        return false;
      }
      const shellOp = Number.parseFloat(window.getComputedStyle(shellEl).opacity || "0");
      return !Number.isFinite(shellOp) || shellOp > 0.005;
    };

    const tick = (now: number) => {
      rafId = 0;
      const keepActive = visibleRef.current || isFadingOut(now);
      if (!keepActive || document.hidden) {
        lastTime = 0;
        if (!visibleRef.current && !document.hidden) {
          hiddenSinceRef.current = null;
          webglLensRef.current?.clear();
        }
        return;
      }
      renderSingleFrame(now);
      if (!prefersReducedMotion()) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const ensureLoopRunning = () => {
      const keepActive = visibleRef.current || isFadingOut(performance.now());
      if (!keepActive || document.hidden) {
        if (rafId !== 0) {
          window.cancelAnimationFrame(rafId);
          rafId = 0;
        }
        lastTime = 0;
        return;
      }
      if (prefersReducedMotion()) {
        if (rafId === 0) {
          rafId = window.requestAnimationFrame(tick);
        }
        return;
      }
      if (rafId === 0) {
        lastTime = 0;
        rafId = window.requestAnimationFrame(tick);
      }
    };

    requestStaticRenderRef.current = () => {
      if (!visibleRef.current || document.hidden) return;
      if (prefersReducedMotion() && rafId === 0) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    syncVisibilityLoopRef.current = () => {
      if (document.hidden) return;
      if (visibleRef.current) {
        hiddenSinceRef.current = null;
        backdropDirtyRef.current = true;
        // Paint synchronously before browser composite so CSS reveal fades cleanly from opacity 0
        renderSingleFrame(performance.now());
        ensureLoopRunning();
      } else {
        if (prefersReducedMotion()) {
          hiddenSinceRef.current = null;
          if (rafId !== 0) {
            window.cancelAnimationFrame(rafId);
            rafId = 0;
          }
          webglLensRef.current?.clear();
          return;
        }
        hiddenSinceRef.current = performance.now();
        ensureLoopRunning();
      }
    };

    syncCanvasSizes();
    if (visibleRef.current) {
      hiddenSinceRef.current = null;
      backdropDirtyRef.current = true;
      renderSingleFrame(performance.now());
      ensureLoopRunning();
    } else if (webglLensRef.current) {
      webglLensRef.current.clear();
    }

    const onVisibilityChange = () => {
      if (!document.hidden && (visibleRef.current || isFadingOut(performance.now()))) {
        backdropDirtyRef.current = true;
        ensureLoopRunning();
      } else if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
        lastTime = 0;
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    // Stage-wide pointer tracking drives 2D mouse-proximity black-hole scaling
    const onStagePointerMove = (event: globalThis.PointerEvent) => {
      st.pointerClientX = event.clientX;
      st.pointerClientY = event.clientY;
      st.pointerInStage = true;
    };
    const onStagePointerLeave = () => {
      st.pointerInStage = false;
    };
    const onStageScrollOrLoad = () => {
      backdropDirtyRef.current = true;
      requestStaticRenderRef.current?.();
    };
    if (stageContainer) {
      stageContainer.addEventListener("pointermove", onStagePointerMove, { passive: true });
      stageContainer.addEventListener("pointerleave", onStagePointerLeave, { passive: true });
      stageContainer.addEventListener("scroll", onStageScrollOrLoad, { capture: true, passive: true });
      stageContainer.addEventListener("load", onStageScrollOrLoad, { capture: true });
      stageContainer.addEventListener("loadeddata", onStageScrollOrLoad, { capture: true });
      stageContainer.addEventListener("playing", onStageScrollOrLoad, { capture: true });
      stageContainer.addEventListener("seeked", onStageScrollOrLoad, { capture: true });
      stageContainer.addEventListener("resize", onStageScrollOrLoad, { capture: true });
    }

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        geometryDirty = true;
        backdropDirtyRef.current = true;
        requestStaticRenderRef.current?.();
      });
      resizeObserver.observe(shellEl);
      resizeObserver.observe(trackEl);
      if (stageContainer) resizeObserver.observe(stageContainer);
    }

    let stageMutationObserver: MutationObserver | null = null;
    if (stageContainer && typeof MutationObserver !== "undefined") {
      stageMutationObserver = new MutationObserver((records) => {
        for (let i = 0; i < records.length; i++) {
          const targetNode = records[i].target;
          if (rootEl.contains(targetNode)) continue;
          backdropDirtyRef.current = true;
          requestStaticRenderRef.current?.();
          break;
        }
      });
      stageMutationObserver.observe(stageContainer, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: [
          "style",
          "src",
          "width",
          "height",
          "class",
          "data-preview-video",
          "data-preview-ready-tick",
          "data-preview-frame-ready",
          "data-image-rotation",
          "data-image-flip-h",
          "data-image-flip-v"
        ]
      });
    }

    const onWindowResize = () => {
      geometryDirty = true;
      backdropDirtyRef.current = true;
      requestStaticRenderRef.current?.();
    };
    const onBackdropDirtyEvent = () => {
      backdropDirtyRef.current = true;
      requestStaticRenderRef.current?.();
    };
    window.addEventListener("resize", onWindowResize);
    window.addEventListener("mangoo:preview-backdrop-dirty", onBackdropDirtyEvent);

    return () => {
      requestStaticRenderRef.current = null;
      syncVisibilityLoopRef.current = null;
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("resize", onWindowResize);
      window.removeEventListener("mangoo:preview-backdrop-dirty", onBackdropDirtyEvent);
      if (stageContainer) {
        stageContainer.removeEventListener("pointermove", onStagePointerMove);
        stageContainer.removeEventListener("pointerleave", onStagePointerLeave);
        stageContainer.removeEventListener("scroll", onStageScrollOrLoad, { capture: true });
        stageContainer.removeEventListener("load", onStageScrollOrLoad, { capture: true });
        stageContainer.removeEventListener("loadeddata", onStageScrollOrLoad, { capture: true });
        stageContainer.removeEventListener("playing", onStageScrollOrLoad, { capture: true });
        stageContainer.removeEventListener("seeked", onStageScrollOrLoad, { capture: true });
        stageContainer.removeEventListener("resize", onStageScrollOrLoad, { capture: true });
      }
      resizeObserver?.disconnect();
      stageMutationObserver?.disconnect();
    };
  }, [previewOpen, total >= 2]);

  // Keep the optical canvas alive through CSS reveal & hide transitions so WebGL never pops or blanks early
  useLayoutEffect(() => {
    syncVisibilityLoopRef.current?.();
  }, [visible]);

  // Native non-passive wheel listener lets wheel gestures over the bar fine-step
  // adjacent media without bubbling to preview canvas zoom/pan.
  useEffect(() => {
    const node = rootRef.current;
    if (!node || !previewOpen || total < 2) return undefined;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const step = scrubberStepFromWheelDelta(event.deltaY, event.deltaX);
      if (step === 0) return;
      const maxIndex = Math.max(0, totalRef.current - 1);
      const next = Math.max(0, Math.min(maxIndex, shownRef.current + step));
      if (next === shownRef.current) return;
      const st = opticalStateRef.current;
      if (st) {
        emitOpticalWave(st.clickWaves, 0.68, 0.55);
        st.pressGlow = Math.max(st.pressGlow, 0.45);
      }
      lastProbeIndexRef.current = null;
      hoverDirectionRef.current = 0;
      setProbe(null);
      scrubJumpCancelRef.current?.();
      commit.current(next);
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  }, [previewOpen, total]);

  // Proactively warm ready thumbnails around the active position and along
  // loaded track anchors as soon as the scrubber becomes visible.
  useEffect(() => {
    if (!visible || dragging || total < 2) return;
    const measuredWidth = track.current
      ? scrubberInsetTrack(track.current.getBoundingClientRect(), SCRUBBER_THUMB_INSET_PX).width
      : trackWidthRef.current;
    if (measuredWidth > 0) {
      trackWidthRef.current = measuredWidth;
    }
    const warmupIndices = resolveScrubberWarmupIndices(index, total, trackWidthRef.current);
    for (const warmupIndex of warmupIndices) {
      const slot = source.mediaSlots.get(warmupIndex);
      if (!slot) continue;
      const ready =
        source.thumbnailStatesByMediaId[slot.id]?.state === "ready" ||
        slot.thumbnailState === "ready";
      if (ready) {
        prefetchThumbnailBlob(slot, { resourcePriority: "ahead", assumeReady: true });
      }
    }
  }, [dragging, index, source.mediaSlots, source.thumbnailStatesByMediaId, total, visible]);

  // Prefetch missing hover slots with leading-edge responsiveness and centered
  // coverage so sliding left or right streams entries without waiting for idle.
  useEffect(() => {
    if (dragging || target == null || source.mediaSlots.has(target) || !visible) return undefined;
    const fetchWindow = () => {
      lastSlotFetchAtRef.current = performance.now();
      const win = resolveScrubberHoverSlotWindow(
        target,
        total,
        HOVER_SLOT_LOOKBEHIND,
        HOVER_SLOT_LOOKAHEAD
      );
      source.requestMediaWindow(win.start, win.end);
    };
    const elapsed = performance.now() - lastSlotFetchAtRef.current;
    if (elapsed >= HOVER_SLOT_FETCH_THROTTLE_MS) {
      fetchWindow();
      return undefined;
    }
    const timer = window.setTimeout(fetchWindow, HOVER_SLOT_FETCH_THROTTLE_MS - elapsed);
    return () => window.clearTimeout(timer);
  }, [target, dragging, total, visible, source.mediaSlots, source.requestMediaWindow]);

  // Request missing thumbnail states and warm pixel-step neighbors along the
  // pointer's travel direction so thumbnails appear immediately on hover.
  useEffect(() => {
    const hoverEntry = target == null ? undefined : source.mediaSlots.get(target);
    const hoverThumbnail = hoverEntry ? source.thumbnailStatesByMediaId[hoverEntry.id] : undefined;
    if (dragging || !visible || target == null || !hoverEntry) return undefined;
    const state = hoverThumbnail?.state ?? hoverEntry.thumbnailState ?? "pending";
    const needsState =
      !isThumbnailUnavailable(hoverEntry) &&
      (state === "pending" || state === "queued");
    const neighborIndices = resolveScrubberHoverPrefetchIndices(
      target,
      total,
      trackWidthRef.current,
      hoverDirectionRef.current
    );
    const pendingNeighborIds: number[] = [];
    for (const neighborIndex of neighborIndices) {
      const neighbor = source.mediaSlots.get(neighborIndex);
      if (!neighbor) continue;
      const neighborState =
        source.thumbnailStatesByMediaId[neighbor.id]?.state ??
        neighbor.thumbnailState ??
        "pending";
      if (neighborState === "ready") {
        prefetchThumbnailBlob(neighbor, { resourcePriority: "ahead", assumeReady: true });
      } else if (
        pendingNeighborIds.length < 5 &&
        !isThumbnailUnavailable(neighbor) &&
        (neighborState === "pending" || neighborState === "queued")
      ) {
        pendingNeighborIds.push(neighbor.id);
      }
    }
    if (!source.requestThumbnailStates) {
      return undefined;
    }
    if (needsState) {
      const stateBatchIds = [hoverEntry.id, ...pendingNeighborIds];
      source.requestThumbnailStates(stateBatchIds, "visible");
      const timer = window.setInterval(() => {
        if (!document.hidden) {
          source.requestThumbnailStates?.(stateBatchIds, "visible");
        }
      }, HOVER_THUMBNAIL_REPOLL_MS);
      return () => window.clearInterval(timer);
    }
    if (pendingNeighborIds.length > 0) {
      source.requestThumbnailStates(pendingNeighborIds.slice(0, 4), "ahead");
    }
    return undefined;
  }, [dragging, source, target, total, visible]);

  const select = useCallback((next: number) => {
    if (next === lastIndex.current) return;
    lastIndex.current = next;
    lastCommitAt.current = performance.now();
    commit.current(next);
  }, []);

  const at = useCallback((clientX: number) => {
    const node = track.current!;
    const box = node.getBoundingClientRect();
    const insetBox = scrubberInsetTrack(box, SCRUBBER_THUMB_INSET_PX);
    if (insetBox.width > 0) {
      trackWidthRef.current = insetBox.width;
    }
    const mappedIndex = scrubberIndexForPointerX(clientX, insetBox, totalRef.current);
    const clampedX = Math.max(
      insetBox.left,
      Math.min(insetBox.left + insetBox.width, clientX)
    );
    const x = node.offsetLeft + (clampedX - box.left);
    return { index: mappedIndex, x };
  }, []);

  const updateHoverProbe = useCallback((hit: { index: number; x: number }) => {
    const prevIndex = lastProbeIndexRef.current;
    if (prevIndex !== null && hit.index !== prevIndex) {
      hoverDirectionRef.current = hit.index > prevIndex ? 1 : -1;
    }
    lastProbeIndexRef.current = hit.index;
    setProbe((current) =>
      current && current.index === hit.index && Math.abs(current.x - hit.x) < 0.5
        ? current
        : hit
    );
  }, []);

  const endDrag = useCallback(
    (pointerId: number, finalClientX: number | null) => {
      if (pointer.current !== pointerId) return;
      window.cancelAnimationFrame(frame.current);
      if (commitTimer.current !== null) {
        window.clearTimeout(commitTimer.current);
        commitTimer.current = null;
      }
      const didDrag = hasDraggedDuringPressRef.current;
      pointer.current = null;
      pointerDownClientXRef.current = null;
      hasDraggedDuringPressRef.current = false;
      setDragging(false);
      draggingChangeRef.current?.(false);
      lastProbeIndexRef.current = null;
      hoverDirectionRef.current = 0;
      if (finalClientX !== null) {
        releaseGuardRef.current = {
          x: finalClientX,
          until: performance.now() + RELEASE_HOVER_GUARD_MS
        };
      }
      setProbe(null);
      if (didDrag && finalClientX !== null && track.current) {
        select(at(finalClientX).index);
      }
      if (track.current?.hasPointerCapture(pointerId)) {
        try {
          track.current.releasePointerCapture(pointerId);
        } catch {
          // Ignore release failures when capture already ended.
        }
      }
    },
    [at, select]
  );

  // Keep dragging reliable across video/document switches even if browser
  // pointer capture is interrupted by media surface layout updates.
  useEffect(() => {
    if (!dragging) return undefined;
    const onWindowPointerMove = (event: globalThis.PointerEvent) => {
      if (pointer.current !== event.pointerId) return;
      const st = opticalStateRef.current;
      if (st) {
        st.pointerClientX = event.clientX;
        st.pointerClientY = event.clientY;
        st.pointerInStage = true;
      }
      if (!hasDraggedDuringPressRef.current && pointerDownClientXRef.current !== null) {
        if (Math.abs(event.clientX - pointerDownClientXRef.current) < SCRUBBER_DRAG_THRESHOLD_PX) {
          return;
        }
        hasDraggedDuringPressRef.current = true;
        scrubJumpCancelRef.current?.();
      }
      window.cancelAnimationFrame(frame.current);
      const x = event.clientX;
      frame.current = window.requestAnimationFrame(() => {
        if (track.current) setProbe(at(x));
      });
    };
    const onWindowPointerUp = (event: globalThis.PointerEvent) => {
      endDrag(event.pointerId, event.clientX);
    };
    const onWindowPointerCancel = (event: globalThis.PointerEvent) => {
      endDrag(event.pointerId, null);
    };
    window.addEventListener("pointermove", onWindowPointerMove, { passive: true });
    window.addEventListener("pointerup", onWindowPointerUp);
    window.addEventListener("pointercancel", onWindowPointerCancel);
    return () => {
      window.removeEventListener("pointermove", onWindowPointerMove);
      window.removeEventListener("pointerup", onWindowPointerUp);
      window.removeEventListener("pointercancel", onWindowPointerCancel);
    };
  }, [at, dragging, endDrag]);

  // Throttle preview commits during drag (leading + trailing).
  useEffect(() => {
    if (!dragging || target == null || lastIndex.current === target) return undefined;
    const cadence = scrubberCommitCadenceMs(source.mediaSlots.has(target));
    const elapsed = performance.now() - lastCommitAt.current;
    if (elapsed >= cadence) {
      select(target);
      return undefined;
    }
    if (commitTimer.current !== null) window.clearTimeout(commitTimer.current);
    commitTimer.current = window.setTimeout(() => {
      commitTimer.current = null;
      select(target);
    }, cadence - elapsed);
    return () => {
      if (commitTimer.current !== null) {
        window.clearTimeout(commitTimer.current);
        commitTimer.current = null;
      }
    };
  }, [dragging, select, source.mediaSlots, target]);

  function finish(event: PointerEvent<HTMLDivElement>) {
    endDrag(event.pointerId, event.type === "pointerup" ? event.clientX : null);
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    const page = Math.max(1, Math.round(total / 10));
    const positions: Record<string, number> = {
      Home: 0,
      End: total - 1,
      ArrowLeft: index - 1,
      ArrowRight: index + 1,
      ArrowUp: index + 1,
      ArrowDown: index - 1,
      PageUp: index - page,
      PageDown: index + page
    };
    if (!Object.hasOwn(positions, event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const st = opticalStateRef.current;
    if (st) {
      emitOpticalWave(st.clickWaves, 0.86, 0.88);
      st.pressGlow = 0.82;
    }
    lastProbeIndexRef.current = null;
    hoverDirectionRef.current = 0;
    setProbe(null);
    scrubJumpCancelRef.current?.();
    onScrubTo(Math.max(0, Math.min(total - 1, positions[event.key])));
  }

  if (!previewOpen || total < 2) return null;

  const pinLabel = pinned ? "取消固定浏览条" : "固定浏览条";

  return (
    <div
      ref={rootRef}
      className="preview-scrubber"
      data-no-drag="true"
      data-pointer-glow="off"
      data-preview-scrubber-visible={visible}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocus={(event) => {
        const target = event.target;
        if (!(target instanceof HTMLElement) || target.matches(":focus-visible")) {
          setFocused(true);
        }
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      <div
        ref={shellRef}
        className="preview-scrubber-shell"
        data-optical-fallback={webglFallback ? "true" : undefined}
      >
        <canvas
          ref={lensCanvasRef}
          aria-hidden="true"
          className="preview-scrubber-lens-canvas"
        />

        <div
          ref={track}
          className="preview-scrubber-track"
          role="slider"
          tabIndex={0}
          aria-label="快速浏览文件"
          aria-valuemax={total}
          aria-valuemin={1}
          aria-valuenow={shown + 1}
          aria-valuetext={`${shown + 1} / ${total}`}
          data-dragging={dragging}
          data-pointer-glow="off"
          onKeyDown={keyDown}
          onPointerDown={(event) => {
            if (event.button !== 0 || pointer.current !== null) return;
            event.preventDefault();
            window.cancelAnimationFrame(frame.current);
            try {
              event.currentTarget.setPointerCapture(event.pointerId);
            } catch {
              // Window listeners keep dragging alive if capture is declined.
            }
            const st = opticalStateRef.current;
            if (st) {
              st.pointerClientX = event.clientX;
              st.pointerClientY = event.clientY;
              st.pointerInStage = true;
              emitOpticalWave(st.clickWaves, 0.90, 1.0);
              st.pressGlow = 1;
            }
            pointer.current = event.pointerId;
            pointerDownClientXRef.current = event.clientX;
            hasDraggedDuringPressRef.current = false;
            lastIndex.current = index;
            const hit = at(event.clientX);
            if (hit.index !== index) {
              scrubJumpStartRef.current?.(hit.index);
            } else {
              scrubJumpCancelRef.current?.();
            }
            const halfBadge = pillWidthRef.current * 0.5;
            const tw = track.current?.clientWidth || SCRUBBER_MAX_WIDTH_PX;
            const orbX = st
              ? SCRUBBER_THUMB_INSET_PX + st.thumbFraction * Math.max(1, tw - SCRUBBER_THUMB_INSET_PX * 2)
              : hit.x;
            lastDragBadgeLeftRef.current = Math.max(
              halfBadge,
              Math.min(Math.max(halfBadge, tw - halfBadge), orbX)
            );
            setDragging(true);
            draggingChangeRef.current?.(true);
            setProbe(hit);
            select(hit.index);
          }}
          onPointerMove={(event) => {
            const st = opticalStateRef.current;
            if (st) {
              st.pointerClientX = event.clientX;
              st.pointerClientY = event.clientY;
              st.pointerInStage = true;
            }
            if (pointer.current !== null) return;
            const guard = releaseGuardRef.current;
            if (guard) {
              if (
                performance.now() < guard.until &&
                Math.abs(event.clientX - guard.x) < RELEASE_HOVER_GUARD_PX
              ) {
                return;
              }
              releaseGuardRef.current = null;
            }
            window.cancelAnimationFrame(frame.current);
            const x = event.clientX;
            if (lastProbeIndexRef.current === null && track.current) {
              updateHoverProbe(at(x));
              return;
            }
            frame.current = window.requestAnimationFrame(() => {
              if (track.current) updateHoverProbe(at(x));
            });
          }}
          onPointerLeave={() => {
            releaseGuardRef.current = null;
            if (pointer.current !== null) return;
            window.cancelAnimationFrame(frame.current);
            lastProbeIndexRef.current = null;
            hoverDirectionRef.current = 0;
            setProbe(null);
          }}
          onPointerCancel={finish}
          onPointerUp={finish}
        >
          <canvas
            ref={trackCanvasRef}
            aria-hidden="true"
            className="preview-scrubber-canvas"
          />
        </div>

        <button
          ref={pinRef}
          aria-label={pinLabel}
          aria-pressed={pinned}
          className="preview-scrubber-pin"
          data-pointer-glow="off"
          onMouseDown={(event) => {
            if (event.button === 0) {
              event.preventDefault();
            }
          }}
          onClick={(event) => {
            const wasPinned = pinned;
            const st = opticalStateRef.current;
            if (st) {
              emitOpticalWave(st.pin.clickWaves, 0.78, 1.0);
              st.pin.pressGlow = 1;
              if (event.detail > 0 || wasPinned) {
                st.pin.focused = false;
              }
            }
            if (event.detail > 0 || wasPinned) {
              setFocused(false);
              const active = document.activeElement;
              if (active instanceof HTMLElement && rootRef.current?.contains(active)) {
                active.blur();
              }
              if (event.detail === 0 && wasPinned) {
                const stage = rootRef.current
                  ?.closest(".central-preview-stage")
                  ?.querySelector<HTMLElement>(
                    ".central-preview-viewport, .double-page-stage, .manga-scroll-stage"
                  );
                stage?.focus({ preventScroll: true });
              }
            }
            onTogglePinned();
          }}
          onPointerEnter={() => {
            const st = opticalStateRef.current;
            if (st) {
              st.pin.hovered = true;
              requestStaticRenderRef.current?.();
            }
          }}
          onPointerLeave={() => {
            const st = opticalStateRef.current;
            if (st) {
              st.pin.hovered = false;
              requestStaticRenderRef.current?.();
            }
          }}
          onFocus={(event) => {
            if (!event.currentTarget.matches(":focus-visible")) return;
            const st = opticalStateRef.current;
            if (st) {
              st.pin.focused = true;
              requestStaticRenderRef.current?.();
            }
          }}
          onBlur={() => {
            const st = opticalStateRef.current;
            if (st) {
              st.pin.focused = false;
              requestStaticRenderRef.current?.();
            }
          }}
          data-shortcut-action="previewToggleScrubber"
          title={pinLabel}
          type="button"
        >
          <canvas
            ref={pinCanvasRef}
            aria-hidden="true"
            className="preview-scrubber-pin-canvas"
          />
        </button>

        <div
          ref={dragBadgeRef}
          aria-hidden="true"
          className="preview-scrubber-drag-badge"
          data-visible={dragging ? "true" : "false"}
          style={{ width: `${pillWidthPx}px` }}
        >
          <canvas
            ref={dragHaloCanvasRef}
            className="preview-scrubber-halo-canvas preview-scrubber-pill-halo"
          />
          <span className="preview-scrubber-num-readout">
            <span className="preview-scrubber-num-current">{shown + 1}</span>
            <span className="preview-scrubber-num-sep"> / </span>
            <span className="preview-scrubber-num-total">{total}</span>
          </span>
        </div>

        {displayProbe && (
          <div
            ref={bubbleRef}
            aria-hidden="true"
            className="preview-scrubber-bubble"
            data-visible={showTooltip ? "true" : "false"}
            style={{ width: `${bubbleWidthPx}px` }}
          >
            <div className="preview-scrubber-tooltip">
              <div ref={thumbWrapRef} className="preview-scrubber-thumb-wrap">
                <canvas
                  ref={thumbHaloCanvasRef}
                  className="preview-scrubber-halo-canvas preview-scrubber-thumb-halo"
                />
                <ScrubberHoverPreviewStage
                  entry={entry}
                  onActiveFrameChange={handleActiveFrameChange}
                  thumbnail={entryThumbnail}
                />
              </div>
              <div
                ref={captionRef}
                className="preview-scrubber-caption"
                style={{ width: `${pillWidthPx}px` }}
              >
                <canvas
                  ref={captionHaloCanvasRef}
                  className="preview-scrubber-halo-canvas preview-scrubber-pill-halo"
                />
                <span className="preview-scrubber-num-readout">
                  <span className="preview-scrubber-num-current">{displayProbe.index + 1}</span>
                  <span className="preview-scrubber-num-sep"> / </span>
                  <span className="preview-scrubber-num-total">{total}</span>
                </span>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
