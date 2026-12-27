import { useCallback, useEffect, useLayoutEffect, useRef, type MouseEvent as ReactMouseEvent, type MutableRefObject, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import {
  CHANNEL_MATRICES,
  DampedMotionAxis,
  channelFilterId,
  imageRenderingForFilter,
  isGpuResampledFilter,
  normalizeWheelDelta,
  resampleBitmapToCanvas,
  resolveGpuResampledBackingSize,
  type PreviewChannel,
  type PreviewRenderFilter
} from "@mangoo/web/plugin-host";

import { cssTransform, type Size, type ViewTransform } from "../shared/viewTransform.ts";
import { isDetachedLoadedImage, type LoadedImage } from "./imageSource.ts";
import type { ViewerBackground } from "./preferences.ts";

/** Which interpolation the image layer uses for the current change. */
export type StageAnimation = "none" | "ease" | "wheel" | "pinch";

const GPU_SCALE_SETTLE_DELAY_MS = 85;
const CROSS_DISSOLVE_NORMAL_MS = 115;
const CROSS_DISSOLVE_FAST_MS = 85;

function prefersReducedMotion(): boolean {
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

export function resolveViewerChannelCssFilter(
  channel: PreviewChannel,
  premultiply: boolean
): string | undefined {
  if (channel === "rgba") return undefined;
  if (premultiply && (channel === "r" || channel === "g" || channel === "b")) {
    return `url(#iv-channel-${channel}-pm)`;
  }
  const id = channelFilterId(channel);
  return id ? `url(#${id})` : undefined;
}

/**
 * 15-combination RGBA channel isolation as GPU SVG colour-matrix filters,
 * plus optional premultiplied-alpha solo R/G/B variants.
 */
export function ViewerChannelFilterDefs() {
  const pmRows = { r: "1 0 0 0 0", g: "0 1 0 0 0", b: "0 0 1 0 0" } as const;
  return (
    <svg aria-hidden="true" className="iv-channel-defs" height="0" width="0">
      {CHANNEL_MATRICES.map((entry) => (
        <filter colorInterpolationFilters="sRGB" id={entry.id} key={entry.id}>
          <feColorMatrix type="matrix" values={entry.values} />
        </filter>
      ))}
      {(["r", "g", "b"] as const).map((channel) => (
        <filter colorInterpolationFilters="sRGB" id={`iv-channel-${channel}-pm`} key={`${channel}-pm`}>
          <feColorMatrix result="grey" type="matrix" values={`${pmRows[channel]} ${pmRows[channel]} ${pmRows[channel]} 0 0 0 1 0`} />
          <feFlood floodColor="#000" result="black" />
          <feComposite in="grey" in2="black" operator="over" />
        </filter>
      ))}
    </svg>
  );
}

export interface ViewerStageProps {
  image: LoadedImage | null;
  /** Image box in CSS px at scale 1 (source px / devicePixelRatio). */
  imageSize: Size | null;
  transform: ViewTransform;
  /** Live transform ref updated directly during wheel zoom and drag pan. */
  liveTransformRef: MutableRefObject<ViewTransform>;
  /** Ref to the transformed image layer for direct DOM writes during gestures. */
  imageLayerRef: MutableRefObject<HTMLDivElement | null>;
  /** Imperative hook populated by ViewerStage to snapshot the outgoing frame before an image switch. */
  captureOutgoingRef?: MutableRefObject<(() => void) | null>;
  /** Pause hidden single-image canvas painting/resampling when another reading mode is active. */
  paused?: boolean;
  /** Use shorter cross-dissolve during scrubbing or rapid stepping. */
  fastTransition?: boolean;
  animate: StageAnimation;
  background: ViewerBackground;
  /** Primary resampling algorithm (shared GPU Lanczos3/Manga or bilinear/nearest). */
  renderFilter: PreviewRenderFilter;
  /** Fallback interpolation override when renderFilter is bilinear/nearest. */
  interpolation: "smooth" | "nearest";
  /** Active RGBA channel combination ("rgba" = normal). */
  channel: PreviewChannel;
  premultiply: boolean;
  /** Backing-store scale for the Canvas2D fallback path. */
  renderLevel: number;
  /** Animation frame to paint instead of the image (frame inspector). */
  frameBitmap?: ImageBitmap | null;
  overlay?: ReactNode;
  onViewportChange(size: Size): void;
  onWheelZoom(factor: number, anchor: { x: number; y: number }, pinch: boolean, commit: boolean): void;
  onWheelNavigate(direction: 1 | -1): void;
  wheelNavigates: boolean;
  /** Picture larger than the window: plain wheel pans instead of navigating. */
  zoomedIn?: boolean;
  /** `bounded`: wheel panning stops at the picture's edge; dragging is free. */
  onPan(deltaX: number, deltaY: number, bounded?: boolean, commit?: boolean): void;
  onPinch(factor: number, anchor: { x: number; y: number }, commit?: boolean): void;
  onGestureEnd?(): void;
  onToggleActualSize(anchor: { x: number; y: number }): void;
  onNavigate(direction: 1 | -1): void;
  onContextMenu(x: number, y: number): void;
  onActivity(): void;
}

function pointIn(element: HTMLElement, clientX: number, clientY: number) {
  const rect = element.getBoundingClientRect();
  return { x: clientX - rect.left, y: clientY - rect.top };
}

export function ViewerStage(props: ViewerStageProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const animatedImgRef = useRef<HTMLImageElement | null>(null);
  const outgoingCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const outgoingAnimRef = useRef<Animation | null>(null);
  const outgoingActiveRef = useRef(false);
  const outgoingSourcePathRef = useRef<string | null>(null);
  const gpuSettleTimerRef = useRef<number | null>(null);
  const lastPaintedCoreKeyRef = useRef<string | null>(null);
  const propsRef = useRef(props);
  propsRef.current = props;
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinchDistance = useRef<number | null>(null);
  const dragged = useRef(false);
  const pressOrigin = useRef<{ x: number; y: number } | null>(null);

  const wheelZoomAxisRef = useRef(
    new DampedMotionAxis({
      acceleration: 0.35,
      accelerationDelta: 420,
      durationMs: 180
    })
  );
  const wheelZoomFrameRef = useRef(0);
  const wheelZoomLastTimeRef = useRef(0);
  const wheelZoomAnchorRef = useRef<{ x: number; y: number } | null>(null);
  const wheelZoomPinchRef = useRef(false);

  const clearOutgoing = useCallback(() => {
    if (outgoingAnimRef.current) {
      outgoingAnimRef.current.cancel();
      outgoingAnimRef.current = null;
    }
    outgoingActiveRef.current = false;
    outgoingSourcePathRef.current = null;
    const outgoing = outgoingCanvasRef.current;
    if (outgoing) {
      outgoing.hidden = true;
      outgoing.style.opacity = "";
    }
  }, []);

  const captureOutgoing = useCallback(() => {
    const current = propsRef.current;
    if (current.paused || prefersReducedMotion() || !current.image || !current.imageSize) {
      clearOutgoing();
      return;
    }
    const stage = stageRef.current;
    const outgoing = outgoingCanvasRef.current;
    if (!stage || !outgoing) return;
    const source: HTMLCanvasElement | HTMLImageElement | null =
      current.image.kind === "animated" && !current.frameBitmap
        ? animatedImgRef.current
        : canvasRef.current;
    if (!source) return;
    if (source instanceof HTMLCanvasElement && (source.width <= 0 || source.height <= 0)) return;
    if (source instanceof HTMLImageElement && (!source.complete || source.naturalWidth <= 0)) return;

    const stageWidth = stage.clientWidth;
    const stageHeight = stage.clientHeight;
    if (stageWidth <= 0 || stageHeight <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    const backingW = Math.max(1, Math.round(stageWidth * dpr));
    const backingH = Math.max(1, Math.round(stageHeight * dpr));
    if (outgoing.width !== backingW || outgoing.height !== backingH) {
      outgoing.width = backingW;
      outgoing.height = backingH;
    }
    const ctx = outgoing.getContext("2d", { alpha: true });
    if (!ctx) return;

    if (outgoingAnimRef.current) {
      outgoingAnimRef.current.cancel();
      outgoingAnimRef.current = null;
    }
    const t = current.liveTransformRef.current;
    const size = current.imageSize;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, backingW, backingH);
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.translate(stageWidth / 2 + t.panX, stageHeight / 2 + t.panY);
    ctx.scale(t.scale, t.scale);
    if (t.rotation) ctx.rotate((t.rotation * Math.PI) / 180);
    if (t.flipX || t.flipY) ctx.scale(t.flipX ? -1 : 1, t.flipY ? -1 : 1);
    const channelFilter = resolveViewerChannelCssFilter(current.channel, current.premultiply);
    if (channelFilter) ctx.filter = channelFilter;
    ctx.imageSmoothingEnabled = current.renderFilter !== "nearest" && current.interpolation !== "nearest";
    ctx.imageSmoothingQuality = "high";
    try {
      ctx.drawImage(source, -size.width / 2, -size.height / 2, size.width, size.height);
    } catch {
      ctx.restore();
      clearOutgoing();
      return;
    }
    ctx.restore();
    outgoing.hidden = false;
    outgoing.style.opacity = "1";
    outgoingActiveRef.current = true;
    outgoingSourcePathRef.current = current.image.key.split("\u0000")[0] ?? null;
  }, [clearOutgoing]);

  const startOutgoingDissolve = useCallback((incomingPath: string | null) => {
    if (!outgoingActiveRef.current) return;
    if (incomingPath && outgoingSourcePathRef.current === incomingPath) return;
    const outgoing = outgoingCanvasRef.current;
    if (!outgoing || prefersReducedMotion() || typeof outgoing.animate !== "function") {
      clearOutgoing();
      return;
    }
    if (outgoingAnimRef.current) {
      outgoingAnimRef.current.cancel();
      outgoingAnimRef.current = null;
    }
    const duration = propsRef.current.fastTransition ? CROSS_DISSOLVE_FAST_MS : CROSS_DISSOLVE_NORMAL_MS;
    const anim = outgoing.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      fill: "forwards"
    });
    outgoingAnimRef.current = anim;
    anim.onfinish = () => {
      if (outgoingAnimRef.current === anim) clearOutgoing();
    };
    anim.oncancel = () => {
      if (outgoingAnimRef.current === anim) outgoingAnimRef.current = null;
    };
  }, [clearOutgoing]);

  useEffect(() => {
    if (!props.captureOutgoingRef) return;
    props.captureOutgoingRef.current = captureOutgoing;
    return () => {
      if (props.captureOutgoingRef) props.captureOutgoingRef.current = null;
    };
  }, [captureOutgoing, props.captureOutgoingRef]);

  useEffect(() => {
    if (props.paused || !props.image) clearOutgoing();
  }, [clearOutgoing, props.image, props.paused]);

  useEffect(() => () => {
    clearOutgoing();
    if (gpuSettleTimerRef.current !== null) {
      window.clearTimeout(gpuSettleTimerRef.current);
      gpuSettleTimerRef.current = null;
    }
  }, [clearOutgoing]);

  // Measure the viewport.
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const report = () => propsRef.current.onViewportChange({ width: stage.clientWidth, height: stage.clientHeight });
    report();
    const observer = new ResizeObserver(report);
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  const paintBitmapSurface = useCallback(() => {
    const current = propsRef.current;
    const canvas = canvasRef.current;
    const image = current.image;
    const frame = current.frameBitmap ?? null;
    if (current.paused || !canvas || !image || (image.kind !== "bitmap" && !frame)) return;
    if (!frame && isDetachedLoadedImage(image)) return;
    const bitmap = frame ?? (image.kind === "bitmap" ? image.bitmap : null);
    if (!bitmap || bitmap.width <= 0 || bitmap.height <= 0) return;

    const size = current.imageSize;
    const dpr = window.devicePixelRatio || 1;
    let paintedWithGpu = false;
    if (!frame && size && isGpuResampledFilter(current.renderFilter)) {
      const { backingWidth, backingHeight } = resolveGpuResampledBackingSize({
        cssWidth: size.width,
        cssHeight: size.height,
        displayScale: current.liveTransformRef.current.scale,
        dpr
      });
      paintedWithGpu = resampleBitmapToCanvas(
        bitmap as unknown as Parameters<typeof resampleBitmapToCanvas>[0],
        canvas,
        backingWidth,
        backingHeight,
        current.renderFilter
      );
    }

    if (!paintedWithGpu) {
      const level = frame ? 1 : current.renderLevel;
      const width = Math.max(1, Math.round(bitmap.width * level));
      const height = Math.max(1, Math.round(bitmap.height * level));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      const context = canvas.getContext("2d", { alpha: true });
      if (!context) return;
      context.imageSmoothingEnabled = current.renderFilter !== "nearest" && current.interpolation !== "nearest";
      context.imageSmoothingQuality = "high";
      context.clearRect(0, 0, width, height);
      try {
        context.drawImage(bitmap, 0, 0, width, height);
      } catch {
        // Bitmap evicted between render and paint; next load repaints.
      }
    }
    startOutgoingDissolve(image.key.split("\u0000")[0] ?? null);
  }, [startOutgoingDissolve]);

  // Paint the stable canvas from the decoded bitmap (GPU Lanczos3/Manga or Canvas2D).
  // Scale-only changes debounce GPU Lanczos3 resampling after zoom settles.
  useLayoutEffect(() => {
    if (props.paused) {
      if (gpuSettleTimerRef.current !== null) {
        window.clearTimeout(gpuSettleTimerRef.current);
        gpuSettleTimerRef.current = null;
      }
      return;
    }
    const image = props.image;
    const frame = props.frameBitmap ?? null;
    if (!image || (image.kind !== "bitmap" && !frame)) return;
    const coreKey = `${image.key}|${frame ? "frame" : ""}|${props.renderFilter}|${props.interpolation}|${props.imageSize?.width ?? 0}x${props.imageSize?.height ?? 0}`;
    const onlyScaleChanged =
      !frame &&
      coreKey === lastPaintedCoreKeyRef.current &&
      isGpuResampledFilter(props.renderFilter);
    if (onlyScaleChanged) {
      if (gpuSettleTimerRef.current !== null) window.clearTimeout(gpuSettleTimerRef.current);
      gpuSettleTimerRef.current = window.setTimeout(() => {
        gpuSettleTimerRef.current = null;
        paintBitmapSurface();
      }, GPU_SCALE_SETTLE_DELAY_MS);
      return;
    }
    if (gpuSettleTimerRef.current !== null) {
      window.clearTimeout(gpuSettleTimerRef.current);
      gpuSettleTimerRef.current = null;
    }
    lastPaintedCoreKeyRef.current = coreKey;
    paintBitmapSurface();
  }, [
    paintBitmapSurface,
    props.frameBitmap,
    props.image,
    props.imageSize,
    props.interpolation,
    props.paused,
    props.renderFilter,
    props.renderLevel,
    props.transform.scale
  ]);

  // Non-passive wheel with frame-rate-independent damped zooming.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    let navigateCooldown = 0;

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
        const coeff = wheelZoomPinchRef.current ? 0.0085 : 0.0014;
        const factor = Math.exp(-step * coeff);
        propsRef.current.onWheelZoom(factor, anchor, wheelZoomPinchRef.current, !stillActive);
      } else if (!stillActive) {
        propsRef.current.onGestureEnd?.();
      }
      if (stillActive) {
        wheelZoomFrameRef.current = window.requestAnimationFrame(stepDampedWheel);
      } else {
        wheelZoomLastTimeRef.current = 0;
      }
    };

    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const current = propsRef.current;
      current.onActivity();
      const zoomGesture = event.ctrlKey || !current.wheelNavigates;
      if (!zoomGesture && current.zoomedIn && Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        clearOutgoing();
        current.onPan(-event.deltaX, -event.deltaY, true, true);
        return;
      }
      if (!zoomGesture) {
        const now = performance.now();
        if (now < navigateCooldown || Math.abs(event.deltaY) < 4) return;
        const discreteWheel = event.deltaMode !== 0 || Math.abs(event.deltaY) >= 40;
        navigateCooldown = now + (discreteWheel ? 60 : 120);
        current.onWheelNavigate(event.deltaY > 0 ? 1 : -1);
        return;
      }
      clearOutgoing();
      const pixels = normalizeWheelDelta(event.deltaY, event.deltaMode, 16, 400);
      const clamped = Math.max(-260, Math.min(260, pixels));
      const pinch = event.ctrlKey && event.deltaMode === 0 && Math.abs(pixels) < 50;
      if (prefersReducedMotion()) {
        const factor = Math.exp(-clamped * (pinch ? 0.01 : 0.0015));
        current.onWheelZoom(factor, pointIn(stage, event.clientX, event.clientY), pinch, true);
        return;
      }
      wheelZoomAnchorRef.current = pointIn(stage, event.clientX, event.clientY);
      wheelZoomPinchRef.current = pinch;
      wheelZoomAxisRef.current.push(clamped);
      if (!wheelZoomFrameRef.current) {
        wheelZoomLastTimeRef.current = performance.now();
        wheelZoomFrameRef.current = window.requestAnimationFrame(stepDampedWheel);
      }
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      stage.removeEventListener("wheel", onWheel);
      if (wheelZoomFrameRef.current) {
        window.cancelAnimationFrame(wheelZoomFrameRef.current);
        wheelZoomFrameRef.current = 0;
      }
      wheelZoomAxisRef.current.stop();
    };
  }, [clearOutgoing]);

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    props.onActivity();
    if (event.button === 3 || event.button === 4) {
      event.preventDefault();
      props.onNavigate(event.button === 3 ? -1 : 1);
      return;
    }
    if (event.button !== 0 && event.pointerType === "mouse") return;
    if ((event.target as HTMLElement).closest("button, a, input, [role=\"button\"]")) return;
    clearOutgoing();
    wheelZoomAxisRef.current.stop();
    event.currentTarget.setPointerCapture(event.pointerId);
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    dragged.current = false;
    pressOrigin.current = { x: event.clientX, y: event.clientY };
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinchDistance.current = Math.hypot(a.x - b.x, a.y - b.y);
    }
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    props.onActivity();
    const previous = pointers.current.get(event.pointerId);
    if (!previous) return;
    const next = { x: event.clientX, y: event.clientY };
    pointers.current.set(event.pointerId, next);
    if (pointers.current.size >= 2 && pinchDistance.current) {
      const [a, b] = [...pointers.current.values()];
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      if (distance > 0) {
        const stage = stageRef.current;
        if (stage) props.onPinch(distance / pinchDistance.current, pointIn(stage, (a.x + b.x) / 2, (a.y + b.y) / 2), false);
        pinchDistance.current = distance;
      }
      dragged.current = true;
      return;
    }
    if (!dragged.current) {
      const origin = pressOrigin.current ?? previous;
      if (Math.hypot(next.x - origin.x, next.y - origin.y) < 3) return;
      dragged.current = true;
      props.onPan(next.x - origin.x, next.y - origin.y, false, false);
      return;
    }
    const deltaX = next.x - previous.x;
    const deltaY = next.y - previous.y;
    if (deltaX !== 0 || deltaY !== 0) props.onPan(deltaX, deltaY, false, false);
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    const hadPointer = pointers.current.delete(event.pointerId);
    if (pointers.current.size < 2) pinchDistance.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (hadPointer && dragged.current && pointers.current.size === 0) {
      dragged.current = false;
      props.onGestureEnd?.();
    }
  }

  function handleDoubleClick(event: ReactMouseEvent<HTMLDivElement>) {
    const stage = stageRef.current;
    if (!stage || !props.image) return;
    clearOutgoing();
    props.onToggleActualSize(pointIn(stage, event.clientX, event.clientY));
  }

  function handleContextMenu(event: ReactMouseEvent<HTMLDivElement>) {
    event.preventDefault();
    props.onContextMenu(event.clientX, event.clientY);
  }

  const size = props.imageSize;
  const layerStyle = size
    ? {
        width: `${size.width}px`,
        height: `${size.height}px`,
        marginLeft: `${-size.width / 2}px`,
        marginTop: `${-size.height / 2}px`,
        transform: cssTransform(props.liveTransformRef.current)
      }
    : undefined;

  const effectiveNearest =
    props.renderFilter === "nearest" ||
    (!isGpuResampledFilter(props.renderFilter) && props.interpolation === "nearest");
  const channelCssFilter = resolveViewerChannelCssFilter(props.channel, props.premultiply);
  const surfaceStyle = {
    ...(channelCssFilter ? { filter: channelCssFilter } : {}),
    imageRendering: effectiveNearest ? ("pixelated" as const) : (imageRenderingForFilter(props.renderFilter) as "auto")
  };

  return (
    <div
      className="iv-stage"
      data-background={props.background}
      data-has-image={props.image ? "true" : "false"}
      onContextMenu={handleContextMenu}
      onDoubleClick={handleDoubleClick}
      onPointerCancel={handlePointerUp}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      ref={stageRef}
    >
      <div
        className="iv-image-layer"
        data-animate={props.animate}
        data-channel={props.channel}
        data-interpolation={effectiveNearest ? "nearest" : "smooth"}
        hidden={!props.image}
        ref={props.imageLayerRef}
        style={layerStyle}
      >
        <canvas
          className="iv-canvas"
          hidden={props.image?.kind !== "bitmap" && !props.frameBitmap}
          ref={canvasRef}
          style={surfaceStyle}
        />
        {props.image?.kind === "animated" && !props.frameBitmap ? (
          <img
            alt=""
            className="iv-animated"
            draggable={false}
            onLoad={() => startOutgoingDissolve(props.image?.key.split("\u0000")[0] ?? null)}
            ref={animatedImgRef}
            src={props.image.url}
            style={surfaceStyle}
          />
        ) : null}
      </div>
      <canvas aria-hidden="true" className="iv-outgoing-canvas" hidden ref={outgoingCanvasRef} />
      <ViewerChannelFilterDefs />
      {props.overlay}
    </div>
  );
}
