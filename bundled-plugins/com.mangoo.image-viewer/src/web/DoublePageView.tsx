import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  DampedMotionAxis,
  WIDE_SPREAD_ASPECT_THRESHOLD,
  computeDoublePageSpreadLayout,
  isGpuResampledFilter,
  normalizeWheelDelta,
  resampleBitmapToCanvas,
  resolveGpuResampledBackingSize,
  type DoublePageDirection,
  type PreviewChannel,
  type PreviewRenderFilter
} from "@mangoo/web/plugin-host";

import type { ImageEntry } from "../shared/navigation.ts";
import { ViewerImageCache, isAbortError, isDetachedLoadedImage, readyThumbnailUrl, thumbnailUrl, viewerViewportLongPx, type LoadedImage, type RawSource } from "./imageSource.ts";
import type { ViewerBackground } from "./preferences.ts";
import { resolveViewerChannelCssFilter } from "./ViewerStage.tsx";

export interface DoublePageSpreadInfo {
  indices: number[];
  visualOrderIndices: number[];
  anchorIndex: number;
}

export function resolveViewerDoublePageSpread(args: {
  entries: readonly ImageEntry[];
  index: number;
  coverSolo: boolean;
  direction: DoublePageDirection;
  measuredSizes: ReadonlyMap<string, { width: number; height: number }>;
}): DoublePageSpreadInfo {
  const { entries, index, coverSolo, direction, measuredSizes } = args;
  const total = entries.length;
  if (total <= 0 || index < 0 || index >= total) {
    return { indices: [], visualOrderIndices: [], anchorIndex: -1 };
  }

  const isWide = (idx: number) => {
    const entry = entries[idx];
    if (!entry) return false;
    const size = measuredSizes.get(entry.path);
    if (!size || size.width <= 0 || size.height <= 0) return false;
    return size.width / size.height >= WIDE_SPREAD_ASPECT_THRESHOLD;
  };

  const solo = (idx: number): DoublePageSpreadInfo => ({
    indices: [idx],
    visualOrderIndices: [idx],
    anchorIndex: idx
  });

  if (coverSolo && index === 0) return solo(0);
  if (isWide(index)) return solo(index);

  const minPairIndex = coverSolo ? 1 : 0;
  let runStart = index;
  while (runStart > minPairIndex && index - runStart < 64) {
    if (isWide(runStart - 1)) break;
    runStart -= 1;
  }

  const parity = (index - runStart) % 2;
  let indices: number[];
  if (parity === 1 && index - 1 >= minPairIndex && !isWide(index - 1)) {
    indices = [index - 1, index];
  } else if (index + 1 < total && !isWide(index + 1)) {
    indices = [index, index + 1];
  } else {
    indices = [index];
  }

  const visualOrderIndices = direction === "rtl" && indices.length === 2 ? [indices[1], indices[0]] : indices;
  return {
    indices,
    visualOrderIndices,
    anchorIndex: indices[0]
  };
}

export function stepViewerDoublePageIndex(args: {
  entries: readonly ImageEntry[];
  index: number;
  direction: -1 | 1;
  coverSolo: boolean;
  readingDirection: DoublePageDirection;
  loop: boolean;
  measuredSizes: ReadonlyMap<string, { width: number; height: number }>;
}): number | null {
  const { entries, index, direction, coverSolo, readingDirection, loop, measuredSizes } = args;
  const total = entries.length;
  if (total <= 1) return null;
  const current = resolveViewerDoublePageSpread({
    entries,
    index,
    coverSolo,
    direction: readingDirection,
    measuredSizes
  });
  if (current.indices.length === 0) return null;
  if (direction > 0) {
    const next = current.indices[current.indices.length - 1] + 1;
    if (next < total) return next;
    return loop ? 0 : null;
  }
  const prev = current.indices[0] - 1;
  if (prev >= 0) {
    const prevSpread = resolveViewerDoublePageSpread({
      entries,
      index: prev,
      coverSolo,
      direction: readingDirection,
      measuredSizes
    });
    return prevSpread.anchorIndex >= 0 ? prevSpread.anchorIndex : prev;
  }
  return loop ? total - 1 : null;
}

interface SpreadLayerSnapshot {
  key: string;
  anchorIndex: number;
  visualOrderIndices: number[];
  paths: string[];
  direction: DoublePageDirection;
}

interface DualSlotState {
  currentSlot: 0 | 1;
  layers: [SpreadLayerSnapshot | null, SpreadLayerSnapshot | null];
  outgoingPhase: "idle" | "waiting" | "exiting";
  transitionId: number;
}

const SPREAD_GAP_PX = 8;
const MIN_SPREAD_ZOOM = 0.25;
const INCOMING_READY_FAILSAFE_MS = 4000;
const OUTGOING_EXIT_MS = 180;
const GPU_SCALE_SETTLE_DELAY_MS = 85;

function prefersReducedMotion(): boolean {
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

const SpreadPage = memo(function SpreadPage({
  entry,
  cache,
  animatedExtensions,
  rawSource,
  renderFilter,
  channelCssFilter,
  width,
  height,
  zoom,
  transitionId,
  onMeasured,
  onReady
}: {
  entry: ImageEntry;
  cache: ViewerImageCache;
  animatedExtensions: readonly string[];
  rawSource: RawSource;
  renderFilter: PreviewRenderFilter;
  channelCssFilter: string | undefined;
  width: number;
  height: number;
  zoom: number;
  /** Positive transition id for incoming current slot; -1 for outgoing slot. */
  transitionId: number;
  onMeasured(path: string, size: { width: number; height: number }): void;
  onReady(transitionId: number, path: string): void;
}) {
  const source: RawSource = entry.cameraRaw ? rawSource : "developed";
  const key = ViewerImageCache.key(entry, false, source);
  const [image, setImage] = useState<LoadedImage | null>(() => cache.peek(key));
  const [previewUrl, setPreviewUrl] = useState<string | null>(() => readyThumbnailUrl(entry, 160));
  const [failed, setFailed] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const reportedTransitionRef = useRef<number>(-1);
  const gpuSettleTimerRef = useRef<number | null>(null);
  const lastPaintedCoreKeyRef = useRef<string | null>(null);
  const onMeasuredRef = useRef(onMeasured);
  onMeasuredRef.current = onMeasured;
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const transitionIdRef = useRef(transitionId);
  transitionIdRef.current = transitionId;
  const paintPropsRef = useRef({ entry, image, renderFilter, width, height, zoom });
  paintPropsRef.current = { entry, image, renderFilter, width, height, zoom };

  const reportReadyIfNeeded = useCallback(() => {
    const tid = transitionIdRef.current;
    if (tid < 0 || reportedTransitionRef.current === tid) return;
    reportedTransitionRef.current = tid;
    onReadyRef.current(tid, paintPropsRef.current.entry.path);
  }, []);

  useEffect(() => {
    reportedTransitionRef.current = -1;
    setFailed(false);
    const cached = cache.peek(key);
    if (cached) {
      setImage(cached);
      onMeasuredRef.current(entry.path, { width: cached.width, height: cached.height });
      return;
    }
    setImage(null);
    let cancelled = false;
    const controller = new AbortController();
    void thumbnailUrl(entry, 160, true).then((url) => {
      if (!cancelled) setPreviewUrl(url);
    }, () => undefined);
    cache
      .load(entry, {
        viewportLongPx: viewerViewportLongPx(),
        full: false,
        animatedExtensions,
        priority: "navigation",
        rawSource: source,
        signal: controller.signal
      })
      .then(
        (loaded) => {
          if (cancelled) return;
          setImage(loaded);
          onMeasuredRef.current(entry.path, { width: loaded.width, height: loaded.height });
        },
        (error) => {
          if (cancelled || isAbortError(error)) return;
          setFailed(true);
          reportReadyIfNeeded();
        }
      );
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [animatedExtensions, cache, entry, key, reportReadyIfNeeded, source]);

  const paintCanvas = useCallback(() => {
    const current = paintPropsRef.current;
    const loaded = current.image;
    if (!loaded) return;
    if (loaded.kind === "animated") {
      reportReadyIfNeeded();
      return;
    }
    if (isDetachedLoadedImage(loaded)) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    let paintedWithGpu = false;
    if (isGpuResampledFilter(current.renderFilter)) {
      const { backingWidth, backingHeight } = resolveGpuResampledBackingSize({
        cssWidth: current.width,
        cssHeight: current.height,
        displayScale: current.zoom,
        dpr
      });
      paintedWithGpu = resampleBitmapToCanvas(
        loaded.bitmap as unknown as Parameters<typeof resampleBitmapToCanvas>[0],
        canvas,
        backingWidth,
        backingHeight,
        current.renderFilter
      );
    }
    if (!paintedWithGpu) {
      const targetW = Math.max(1, Math.round(loaded.bitmap.width));
      const targetH = Math.max(1, Math.round(loaded.bitmap.height));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      const ctx = canvas.getContext("2d", { alpha: true });
      if (ctx) {
        ctx.imageSmoothingEnabled = current.renderFilter !== "nearest";
        ctx.imageSmoothingQuality = "high";
        ctx.clearRect(0, 0, targetW, targetH);
        try {
          ctx.drawImage(loaded.bitmap, 0, 0, targetW, targetH);
        } catch {
          // Evicted mid-paint; next load repaints.
        }
      }
    }
    reportReadyIfNeeded();
  }, [reportReadyIfNeeded]);

  useLayoutEffect(() => {
    if (!image) {
      if (failed) reportReadyIfNeeded();
      return;
    }
    const coreKey = `${image.key}|${renderFilter}|${width}x${height}`;
    const onlyZoomChanged =
      image.kind === "bitmap" &&
      coreKey === lastPaintedCoreKeyRef.current &&
      isGpuResampledFilter(renderFilter);
    if (onlyZoomChanged) {
      if (gpuSettleTimerRef.current !== null) window.clearTimeout(gpuSettleTimerRef.current);
      gpuSettleTimerRef.current = window.setTimeout(() => {
        gpuSettleTimerRef.current = null;
        paintCanvas();
      }, GPU_SCALE_SETTLE_DELAY_MS);
      return;
    }
    if (gpuSettleTimerRef.current !== null) {
      window.clearTimeout(gpuSettleTimerRef.current);
      gpuSettleTimerRef.current = null;
    }
    lastPaintedCoreKeyRef.current = coreKey;
    paintCanvas();
  }, [failed, height, image, paintCanvas, renderFilter, reportReadyIfNeeded, transitionId, width, zoom]);

  useEffect(() => () => {
    if (gpuSettleTimerRef.current !== null) {
      window.clearTimeout(gpuSettleTimerRef.current);
      gpuSettleTimerRef.current = null;
    }
  }, []);

  const mediaStyle = {
    ...(channelCssFilter ? { filter: channelCssFilter } : {}),
    imageRendering: renderFilter === "nearest" ? ("pixelated" as const) : ("auto" as const)
  };

  return (
    <div
      className="iv-spread-page"
      data-loaded={image ? "true" : "false"}
      style={{ width: `${width}px`, height: `${height}px` }}
    >
      {previewUrl && !image && !failed ? (
        <img alt="" className="iv-spread-media iv-spread-standin" draggable={false} src={previewUrl} style={mediaStyle} />
      ) : null}
      {image?.kind === "bitmap" ? (
        <canvas className="iv-spread-media" ref={canvasRef} style={mediaStyle} />
      ) : null}
      {image?.kind === "animated" ? (
        <img alt="" className="iv-spread-media" draggable={false} src={image.url} style={mediaStyle} />
      ) : null}
      {failed ? <span className="iv-spread-error">无法显示 {entry.name}</span> : null}
    </div>
  );
});

export interface DoublePageViewProps {
  entries: readonly ImageEntry[];
  index: number;
  cache: ViewerImageCache;
  animatedExtensions: readonly string[];
  rawSource: RawSource;
  background: ViewerBackground;
  readingDirection: DoublePageDirection;
  coverSolo: boolean;
  loop: boolean;
  renderFilter: PreviewRenderFilter;
  channel: PreviewChannel;
  premultiply: boolean;
  onSelectIndex(index: number): void;
  onMeasuredSizesChange?(sizes: ReadonlyMap<string, { width: number; height: number }>): void;
  onContextMenu(x: number, y: number): void;
  onActivity(): void;
  onHud(message: string): void;
}

export function DoublePageView({
  entries,
  index,
  cache,
  animatedExtensions,
  rawSource,
  background,
  readingDirection,
  coverSolo,
  loop,
  renderFilter,
  channel,
  premultiply,
  onSelectIndex,
  onMeasuredSizesChange,
  onContextMenu,
  onActivity,
  onHud
}: DoublePageViewProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const transformRef = useRef<HTMLDivElement | null>(null);
  const [stageSize, setStageSize] = useState({ width: 1000, height: 700 });
  const [measuredSizes, setMeasuredSizes] = useState<Map<string, { width: number; height: number }>>(() => new Map());
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);

  const zoomRef = useRef(zoom);
  const panRef = useRef(pan);
  const transformAnimRef = useRef(0);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; lastX: number; lastY: number; moved: boolean } | null>(null);

  const wheelZoomAxisRef = useRef(
    new DampedMotionAxis({ acceleration: 0.35, accelerationDelta: 420, durationMs: 180 })
  );
  const wheelZoomFrameRef = useRef(0);
  const wheelZoomLastTimeRef = useRef(0);
  const wheelZoomAnchorRef = useRef<{ x: number; y: number } | null>(null);

  const spread = useMemo(
    () =>
      resolveViewerDoublePageSpread({
        entries,
        index,
        coverSolo,
        direction: readingDirection,
        measuredSizes
      }),
    [coverSolo, entries, index, measuredSizes, readingDirection]
  );

  const buildSnapshot = useCallback(
    (info: DoublePageSpreadInfo): SpreadLayerSnapshot => ({
      key: `${info.anchorIndex}:${info.visualOrderIndices.join(",")}:${readingDirection}`,
      anchorIndex: info.anchorIndex,
      visualOrderIndices: info.visualOrderIndices,
      paths: info.visualOrderIndices.map((idx) => entries[idx]?.path ?? ""),
      direction: readingDirection
    }),
    [entries, readingDirection]
  );

  const [dualSlots, setDualSlots] = useState<DualSlotState>(() => ({
    currentSlot: 0,
    layers: [buildSnapshot(spread), null],
    outgoingPhase: "idle",
    transitionId: 0
  }));
  const dualSlotsRef = useRef(dualSlots);
  dualSlotsRef.current = dualSlots;
  const readyPathsRef = useRef<Set<string>>(new Set());
  const expectedCountRef = useRef(0);
  const activeTransitionIdRef = useRef(0);
  const waitTimerRef = useRef<number | null>(null);
  const exitTimerRef = useRef<number | null>(null);
  const exitRafRef = useRef(0);

  const clearTimers = useCallback(() => {
    if (waitTimerRef.current !== null) {
      window.clearTimeout(waitTimerRef.current);
      waitTimerRef.current = null;
    }
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    if (exitRafRef.current) {
      window.cancelAnimationFrame(exitRafRef.current);
      exitRafRef.current = 0;
    }
  }, []);

  useEffect(() => () => clearTimers(), [clearTimers]);

  const finishExit = useCallback((transitionId: number) => {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    setDualSlots((current) => {
      if (current.transitionId !== transitionId) return current;
      const nextLayers: [SpreadLayerSnapshot | null, SpreadLayerSnapshot | null] = [null, null];
      nextLayers[current.currentSlot] = current.layers[current.currentSlot];
      return {
        ...current,
        layers: nextLayers,
        outgoingPhase: "idle"
      };
    });
  }, []);

  const beginExit = useCallback(
    (transitionId: number) => {
      if (waitTimerRef.current !== null) {
        window.clearTimeout(waitTimerRef.current);
        waitTimerRef.current = null;
      }
      if (prefersReducedMotion()) {
        finishExit(transitionId);
        return;
      }
      setDualSlots((current) =>
        current.transitionId === transitionId && current.outgoingPhase === "waiting"
          ? { ...current, outgoingPhase: "exiting" }
          : current
      );
      exitTimerRef.current = window.setTimeout(() => finishExit(transitionId), OUTGOING_EXIT_MS + 30);
    },
    [finishExit]
  );

  useLayoutEffect(() => {
    const nextSnapshot = buildSnapshot(spread);
    const current = dualSlotsRef.current;
    const currentLayer = current.layers[current.currentSlot];
    if (!currentLayer) {
      clearTimers();
      const nextLayers: [SpreadLayerSnapshot | null, SpreadLayerSnapshot | null] = [null, null];
      nextLayers[current.currentSlot] = nextSnapshot;
      setDualSlots({ ...current, layers: nextLayers, outgoingPhase: "idle" });
      return;
    }
    if (currentLayer.key === nextSnapshot.key) return;

    clearTimers();
    const nextTransitionId = current.transitionId + 1;
    activeTransitionIdRef.current = nextTransitionId;
    readyPathsRef.current = new Set();
    expectedCountRef.current = nextSnapshot.paths.filter(Boolean).length;

    // While a previous spread is still waiting on top, replace the hidden
    // incoming slot in place so the solid outgoing spread remains painted.
    const nextSlot: 0 | 1 =
      current.outgoingPhase === "waiting"
        ? current.currentSlot
        : (current.currentSlot === 0 ? 1 : 0);
    const nextLayers: [SpreadLayerSnapshot | null, SpreadLayerSnapshot | null] = [...current.layers];
    nextLayers[nextSlot] = nextSnapshot;
    setDualSlots({
      currentSlot: nextSlot,
      layers: nextLayers,
      outgoingPhase: "waiting",
      transitionId: nextTransitionId
    });
    waitTimerRef.current = window.setTimeout(() => beginExit(nextTransitionId), INCOMING_READY_FAILSAFE_MS);
  }, [beginExit, buildSnapshot, clearTimers, spread]);

  // Pin active/outgoing spread pages and prefetch adjacent spreads ([last+1..+4, first-1, first-2]).
  useEffect(() => {
    const pinnedKeys: string[] = [];
    for (const layer of dualSlots.layers) {
      if (!layer) continue;
      for (const idx of layer.visualOrderIndices) {
        const entry = entries[idx];
        if (entry) pinnedKeys.push(ViewerImageCache.key(entry, false, entry.cameraRaw ? rawSource : "developed"));
      }
    }
    cache.pin(pinnedKeys, "double-page");

    if (spread.indices.length === 0 || entries.length <= 1) return;
    const first = spread.indices[0];
    const last = spread.indices[spread.indices.length - 1];
    const rawTargets = [last + 1, last + 2, last + 3, last + 4, first - 1, first - 2];
    const currentSet = new Set(spread.indices);
    const targets: number[] = [];
    for (const raw of rawTargets) {
      const candidate = loop
        ? ((raw % entries.length) + entries.length) % entries.length
        : raw;
      if (candidate < 0 || candidate >= entries.length || currentSet.has(candidate) || targets.includes(candidate)) continue;
      targets.push(candidate);
    }
    if (targets.length === 0) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const viewportLongPx = viewerViewportLongPx();
      for (const idx of targets) {
        const entry = entries[idx];
        if (!entry) continue;
        void cache.load(entry, {
          viewportLongPx,
          full: false,
          animatedExtensions,
          priority: "resource",
          rawSource: entry.cameraRaw ? rawSource : "developed",
          signal: controller.signal
        }).catch(() => undefined);
      }
    }, 60);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [animatedExtensions, cache, dualSlots.layers, entries, loop, rawSource, spread.indices]);

  useEffect(() => () => cache.unpinScope("double-page"), [cache]);

  const handlePageReady = useCallback(
    (transitionId: number, path: string) => {
      if (transitionId !== activeTransitionIdRef.current) return;
      readyPathsRef.current.add(path);
      if (readyPathsRef.current.size >= Math.max(1, expectedCountRef.current)) {
        if (exitRafRef.current) window.cancelAnimationFrame(exitRafRef.current);
        exitRafRef.current = window.requestAnimationFrame(() => {
          exitRafRef.current = 0;
          beginExit(transitionId);
        });
      }
    },
    [beginExit]
  );

  const handleMeasured = useCallback(
    (path: string, size: { width: number; height: number }) => {
      if (size.width <= 0 || size.height <= 0) return;
      setMeasuredSizes((current) => {
        const prev = current.get(path);
        if (prev && prev.width === size.width && prev.height === size.height) return current;
        const next = new Map(current);
        next.set(path, size);
        onMeasuredSizesChange?.(next);
        return next;
      });
    },
    [onMeasuredSizesChange]
  );

  useLayoutEffect(() => {
    const node = stageRef.current;
    if (!node) return;
    const update = () => setStageSize({ width: Math.max(1, node.clientWidth), height: Math.max(1, node.clientHeight) });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const applyTransformDom = useCallback((nextPan: { x: number; y: number }, nextZoom: number) => {
    panRef.current = nextPan;
    zoomRef.current = nextZoom;
    if (transformRef.current) {
      transformRef.current.style.transform = `translate3d(${nextPan.x}px, ${nextPan.y}px, 0) scale(${nextZoom})`;
    }
  }, []);

  const stopTransformAnim = useCallback(() => {
    if (transformAnimRef.current) {
      window.cancelAnimationFrame(transformAnimRef.current);
      transformAnimRef.current = 0;
    }
  }, []);

  const animateTransformTo = useCallback(
    (targetPan: { x: number; y: number }, targetZoom: number, durationMs = 190) => {
      stopTransformAnim();
      wheelZoomAxisRef.current.stop();
      const startPan = { ...panRef.current };
      const startZoom = zoomRef.current;
      if (prefersReducedMotion() || durationMs <= 0) {
        applyTransformDom(targetPan, targetZoom);
        setPan(targetPan);
        setZoom(targetZoom);
        return;
      }
      const startTime = performance.now();
      const step = (now: number) => {
        const t = Math.min(1, (now - startTime) / durationMs);
        const eased = 1 - Math.pow(1 - t, 3);
        applyTransformDom(
          {
            x: startPan.x + (targetPan.x - startPan.x) * eased,
            y: startPan.y + (targetPan.y - startPan.y) * eased
          },
          startZoom + (targetZoom - startZoom) * eased
        );
        if (t < 1) {
          transformAnimRef.current = window.requestAnimationFrame(step);
        } else {
          transformAnimRef.current = 0;
          setPan(targetPan);
          setZoom(targetZoom);
        }
      };
      transformAnimRef.current = window.requestAnimationFrame(step);
    },
    [applyTransformDom, stopTransformAnim]
  );

  // Reset zoom smoothly when turning spreads.
  useEffect(() => {
    applyTransformDom({ x: 0, y: 0 }, 1);
    setPan({ x: 0, y: 0 });
    setZoom(1);
  }, [applyTransformDom, spread.anchorIndex]);

  const computeLayoutForLayer = useCallback(
    (layer: SpreadLayerSnapshot | null) => {
      if (!layer) return null;
      const pages = layer.visualOrderIndices.map((idx) => {
        const path = entries[idx]?.path ?? "";
        const measured = measuredSizes.get(path);
        return {
          naturalWidth: measured?.width ?? 900,
          naturalHeight: measured?.height ?? 1280
        };
      });
      return computeDoublePageSpreadLayout({
        pages,
        stageWidth: Math.max(120, stageSize.width - 28),
        stageHeight: Math.max(120, stageSize.height - 28),
        gapPx: SPREAD_GAP_PX
      });
    },
    [entries, measuredSizes, stageSize.height, stageSize.width]
  );

  const activeLayer = dualSlots.layers[dualSlots.currentSlot];
  const activeLayout = useMemo(() => computeLayoutForLayer(activeLayer), [activeLayer, computeLayoutForLayer]);
  const effectiveFitScaleRef = useRef(1);
  effectiveFitScaleRef.current = activeLayout?.effectiveFitScale ?? 1;

  const zoomAtPoint = useCallback(
    (clientX: number, clientY: number, nextZoom: number, commitState = true, animate = false) => {
      const stage = stageRef.current;
      if (!stage) return;
      const rect = stage.getBoundingClientRect();
      const maxZoom = Math.max(6, 4 / Math.max(0.05, effectiveFitScaleRef.current));
      const clampedZoom = Math.min(maxZoom, Math.max(MIN_SPREAD_ZOOM, nextZoom));
      const local = {
        x: clientX - rect.left - rect.width / 2,
        y: clientY - rect.top - rect.height / 2
      };
      const curZoom = zoomRef.current;
      const curPan = panRef.current;
      const imgPt = { x: (local.x - curPan.x) / curZoom, y: (local.y - curPan.y) / curZoom };
      const nextPan = { x: local.x - imgPt.x * clampedZoom, y: local.y - imgPt.y * clampedZoom };
      if (animate) {
        animateTransformTo(nextPan, clampedZoom);
      } else {
        stopTransformAnim();
        applyTransformDom(nextPan, clampedZoom);
        if (commitState) {
          setPan(nextPan);
          setZoom(clampedZoom);
        }
      }
      if (commitState || animate) {
        onHud(`${Math.round(effectiveFitScaleRef.current * clampedZoom * 100)}%`);
      }
    },
    [animateTransformTo, applyTransformDom, onHud, stopTransformAnim]
  );

  const stepSpread = useCallback(
    (dir: -1 | 1) => {
      const target = stepViewerDoublePageIndex({
        entries,
        index,
        direction: dir,
        coverSolo,
        readingDirection,
        loop,
        measuredSizes
      });
      if (target !== null) {
        onSelectIndex(target);
      } else {
        onHud(dir > 0 ? "已是最后一页" : "已是第一页");
      }
    },
    [coverSolo, entries, index, loop, measuredSizes, onHud, onSelectIndex, readingDirection]
  );

  useEffect(() => {
    const node = stageRef.current;
    if (!node) return;
    let navCooldown = 0;

    const stepDampedWheel = (frameTime: number) => {
      wheelZoomFrameRef.current = 0;
      const elapsedMs =
        wheelZoomLastTimeRef.current > 0
          ? Math.max(1, Math.min(50, frameTime - wheelZoomLastTimeRef.current))
          : 1000 / 120;
      wheelZoomLastTimeRef.current = frameTime;
      const step = wheelZoomAxisRef.current.step(elapsedMs);
      const anchor = wheelZoomAnchorRef.current;
      const stillActive = wheelZoomAxisRef.current.active;
      if (step !== 0 && anchor) {
        zoomAtPoint(anchor.x, anchor.y, zoomRef.current * Math.exp(-step * 0.0012), !stillActive);
      } else if (!stillActive) {
        setPan(panRef.current);
        setZoom(zoomRef.current);
      }
      if (stillActive) {
        wheelZoomFrameRef.current = window.requestAnimationFrame(stepDampedWheel);
      } else {
        wheelZoomLastTimeRef.current = 0;
      }
    };

    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      onActivity();
      const dominant = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      if (event.ctrlKey) {
        stopTransformAnim();
        wheelZoomAnchorRef.current = { x: event.clientX, y: event.clientY };
        wheelZoomAxisRef.current.push(normalizeWheelDelta(dominant, event.deltaMode, 18, 800));
        if (!wheelZoomFrameRef.current) {
          wheelZoomLastTimeRef.current = performance.now();
          wheelZoomFrameRef.current = window.requestAnimationFrame(stepDampedWheel);
        }
        return;
      }
      const now = performance.now();
      if (now < navCooldown || Math.abs(dominant) < 4) return;
      navCooldown = now + 150;
      stepSpread(dominant > 0 ? 1 : -1);
    };

    node.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      node.removeEventListener("wheel", onWheel);
      if (wheelZoomFrameRef.current) {
        window.cancelAnimationFrame(wheelZoomFrameRef.current);
        wheelZoomFrameRef.current = 0;
      }
      stopTransformAnim();
      wheelZoomAxisRef.current.stop();
    };
  }, [onActivity, stepSpread, stopTransformAnim, zoomAtPoint]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    onActivity();
    if (event.button !== 0 || !event.isPrimary) return;
    if ((event.target as HTMLElement).closest("button, a, input")) return;
    stopTransformAnim();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      moved: false
    };
    setDragging(true);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.lastX;
    const dy = event.clientY - drag.lastY;
    drag.lastX = event.clientX;
    drag.lastY = event.clientY;
    if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > 4) {
      drag.moved = true;
    }
    if (drag.moved) {
      applyTransformDom({ x: panRef.current.x + dx, y: panRef.current.y + dy }, zoomRef.current);
    }
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (drag.moved) {
      setPan(panRef.current);
      return;
    }
    // Edge click-to-turn when fit to screen.
    if (zoomRef.current <= 1.02 && event.detail === 1) {
      const rect = event.currentTarget.getBoundingClientRect();
      const relX = (event.clientX - rect.left) / Math.max(1, rect.width);
      if (relX <= 0.22) {
        stepSpread(readingDirection === "rtl" ? 1 : -1);
      } else if (relX >= 0.78) {
        stepSpread(readingDirection === "rtl" ? -1 : 1);
      }
    }
  };

  const handleDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (zoomRef.current > 1.05) {
      animateTransformTo({ x: 0, y: 0 }, 1);
      onHud("适应窗口");
    } else {
      const targetZoom = Math.max(1.5, 1 / Math.max(0.05, effectiveFitScaleRef.current));
      zoomAtPoint(event.clientX, event.clientY, targetZoom, true, true);
    }
  };

  const channelCssFilter = resolveViewerChannelCssFilter(channel, premultiply);

  return (
    <div
      className="iv-double-page"
      data-background={background}
      data-dragging={dragging ? "true" : "false"}
      onContextMenu={(event) => {
        event.preventDefault();
        onContextMenu(event.clientX, event.clientY);
      }}
      onDoubleClick={handleDoubleClick}
      onPointerCancel={handlePointerUp}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      ref={stageRef}
    >
      <div
        className="iv-double-page-transform"
        ref={transformRef}
        style={{ transform: `translate3d(${panRef.current.x}px, ${panRef.current.y}px, 0) scale(${zoomRef.current})` }}
      >
        {([0, 1] as const).map((slotIndex) => {
          const layer = dualSlots.layers[slotIndex];
          if (!layer) return null;
          const isCurrent = slotIndex === dualSlots.currentSlot;
          const layout = computeLayoutForLayer(layer);
          if (!layout) return null;
          const phase = isCurrent ? "current" : dualSlots.outgoingPhase;
          return (
            <div
              className="iv-double-page-slot"
              data-phase={phase}
              key={`${slotIndex}-${layer.key}`}
              style={{
                width: `${layout.spreadWidth}px`,
                height: `${layout.spreadHeight}px`,
                gap: `${SPREAD_GAP_PX}px`
              }}
            >
              {layer.visualOrderIndices.map((entryIndex, i) => {
                const entry = entries[entryIndex];
                const box = layout.pages[i];
                if (!entry || !box) return null;
                return (
                  <SpreadPage
                    animatedExtensions={animatedExtensions}
                    cache={cache}
                    channelCssFilter={channelCssFilter}
                    entry={entry}
                    height={box.fitHeight}
                    key={entry.path}
                    onMeasured={handleMeasured}
                    onReady={handlePageReady}
                    rawSource={rawSource}
                    renderFilter={renderFilter}
                    transitionId={isCurrent ? dualSlots.transitionId : -1}
                    width={box.fitWidth}
                    zoom={zoom}
                  />
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}
