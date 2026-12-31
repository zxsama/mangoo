import { prefersReducedMotion } from "../../core/motion.ts";
import {
  capturePreviewPages,
  positionElement,
  sameImageBounds,
  type PreviewPageFrame,
  type PreviewPagesSnapshot
} from "./previewPageVisual.ts";

export interface ExitRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ExitShrinkTransform {
  translateX: number;
  translateY: number;
  scaleX: number;
  scaleY: number;
}

export interface CoverMorphPose {
  translateX: number;
  translateY: number;
  scale: number;
  insetX: number;
  insetY: number;
  radiusPx: number;
}

export interface ExitSourceCrop {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

export function intersectExitRects(a: ExitRect, b: ExitRect): ExitRect | null {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.left + a.width, b.left + b.width);
  const bottom = Math.min(a.top + a.height, b.top + b.height);
  const width = right - left;
  const height = bottom - top;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 4 || height < 4) {
    return null;
  }
  return { left, top, width, height };
}

export function computeExitShrinkTransform(
  from: ExitRect,
  to: ExitRect
): ExitShrinkTransform {
  const safeFromW = Math.max(1, from.width);
  const safeFromH = Math.max(1, from.height);
  return {
    translateX: to.left - from.left,
    translateY: to.top - from.top,
    scaleX: Math.max(0.02, to.width / safeFromW),
    scaleY: Math.max(0.02, to.height / safeFromH)
  };
}

/**
 * Computes a uniform scale + clip-path inset pose that maps a full-aspect box
 * (`fullRect`, transform-origin: center center) seamlessly onto a possibly
 * aspect-cropped thumbnail box (`croppedRect`) with zero stretching distortion.
 */
export function computeCoverMorphPose(
  fullRect: ExitRect,
  croppedRect: ExitRect,
  croppedRadiusPx = 9
): CoverMorphPose {
  const safeFullW = Math.max(1, fullRect.width);
  const safeFullH = Math.max(1, fullRect.height);
  const scale = Math.max(Math.max(1, croppedRect.width) / safeFullW, Math.max(1, croppedRect.height) / safeFullH);
  const fullCx = fullRect.left + fullRect.width / 2;
  const fullCy = fullRect.top + fullRect.height / 2;
  const croppedCx = croppedRect.left + croppedRect.width / 2;
  const croppedCy = croppedRect.top + croppedRect.height / 2;
  const insetX = Math.max(0, (safeFullW - croppedRect.width / scale) / 2);
  const insetY = Math.max(0, (safeFullH - croppedRect.height / scale) / 2);
  const radiusPx = Math.max(0, croppedRadiusPx / scale);
  return {
    translateX: croppedCx - fullCx,
    translateY: croppedCy - fullCy,
    scale,
    insetX,
    insetY,
    radiusPx
  };
}

export function computeVisibleSourceCrop(
  mediaRect: ExitRect,
  visibleRect: ExitRect,
  sourceWidth: number,
  sourceHeight: number
): ExitSourceCrop {
  if (
    mediaRect.width <= 0 ||
    mediaRect.height <= 0 ||
    sourceWidth <= 0 ||
    sourceHeight <= 0
  ) {
    return { sx: 0, sy: 0, sw: Math.max(1, sourceWidth), sh: Math.max(1, sourceHeight) };
  }
  const rx0 = Math.max(0, Math.min(1, (visibleRect.left - mediaRect.left) / mediaRect.width));
  const ry0 = Math.max(0, Math.min(1, (visibleRect.top - mediaRect.top) / mediaRect.height));
  const rx1 = Math.max(
    rx0,
    Math.min(1, (visibleRect.left + visibleRect.width - mediaRect.left) / mediaRect.width)
  );
  const ry1 = Math.max(
    ry0,
    Math.min(1, (visibleRect.top + visibleRect.height - mediaRect.top) / mediaRect.height)
  );
  return {
    sx: Math.round(rx0 * sourceWidth),
    sy: Math.round(ry0 * sourceHeight),
    sw: Math.max(1, Math.round((rx1 - rx0) * sourceWidth)),
    sh: Math.max(1, Math.round((ry1 - ry0) * sourceHeight))
  };
}

export interface PreviewExitSnapshot extends PreviewPagesSnapshot {
  stageRect: ExitRect;
}

const TARGET_LOOKUP_MS = 145;
export const PREVIEW_EXIT_SHRINK_DELAY_MS = 16;
export const PREVIEW_EXIT_SHRINK_DURATION_MS = 310;
export const PREVIEW_EXIT_LANDING_FADE_MS = 75;
// Smooth fast-out deceleration tailored to settle cleanly into the grid slot without snapping.
export const PREVIEW_EXIT_SHRINK_EASING = "cubic-bezier(0.2, 0.9, 0.24, 1)";
export const PREVIEW_EXIT_FALLBACK_DELAY_MS = 24;
export const PREVIEW_EXIT_FALLBACK_DURATION_MS = 230;
export const PREVIEW_DISMISS_DURATION_MS = 240;
export const PREVIEW_DISMISS_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

const activeExitCleanups = new Set<() => void>();

export function cancelActivePreviewExitAnimations(): void {
  for (const cleanup of [...activeExitCleanups]) {
    cleanup();
  }
  activeExitCleanups.clear();
}

function toExitRect(rect: DOMRect): ExitRect {
  return {
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height
  };
}

export function capturePreviewExitSnapshot(mediaId: number): PreviewExitSnapshot | null {
  if (typeof document === "undefined" || prefersReducedMotion()) return null;
  const overlay = document.querySelector(".central-preview-overlay");
  if (!overlay) return null;
  const stage = overlay.querySelector(".central-preview-viewport") ??
    overlay.querySelector(".central-preview-stage") ?? overlay;
  const stageRect = stage.getBoundingClientRect();
  if (stageRect.width < 16 || stageRect.height < 16) return null;

  const pages = capturePreviewPages(overlay, stageRect, mediaId);
  return pages && { ...pages, stageRect: toExitRect(stageRect) };
}

interface GridThumbnailTarget {
  tile: HTMLElement;
  rect: ExitRect;
  radiusPx: number;
}

function resolveGridTargetThumbnail(
  layout: HTMLElement,
  mediaId: number,
  stageRect: ExitRect
): GridThumbnailTarget | null {
  const tile = layout.querySelector<HTMLElement>(`.media-tile[data-media-id="${mediaId}"]`);
  const thumbnail = tile?.querySelector<HTMLElement>(".tile-thumb");
  if (!tile || !thumbnail) return null;
  const rect = toExitRect(thumbnail.getBoundingClientRect());
  const grid = tile.closest(".virtual-grid");
  if (grid && !intersectExitRects(rect, grid.getBoundingClientRect())) return null;
  if (!intersectExitRects(rect, stageRect)) return null;
  const style = getComputedStyle(thumbnail);
  if (style.visibility === "hidden") return null;
  rect.left -= stageRect.left;
  rect.top -= stageRect.top;
  return { tile, rect, radiusPx: Number.parseFloat(style.borderTopLeftRadius) || 0 };
}

function createExitLayer(snapshot: PreviewExitSnapshot) {
  const layer = document.createElement("div");
  layer.className = "preview-exit-layer";
  layer.setAttribute("aria-hidden", "true");
  positionElement(layer, snapshot.stageRect);
  return layer;
}

function mountPage(layer: HTMLElement, frame: PreviewPageFrame, primary: boolean) {
  const node = document.createElement("div");
  node.className = primary ? "preview-exit-ghost" : "preview-exit-companions";
  node.dataset.previewExitMediaId = String(frame.mediaId);
  positionElement(node, frame.fromRect);
  node.style.transform = frame.fromRect.orientation ?? "none";
  frame.canvas.className = "preview-exit-ghost-media";
  node.appendChild(frame.canvas);
  layer.appendChild(node);
  return node;
}

function landingPose(from: ExitRect, target: GridThumbnailTarget): Keyframe {
  const pose = computeCoverMorphPose(from, target.rect, target.radiusPx);
  return {
    transform: `translate3d(${pose.translateX}px, ${pose.translateY}px, 0) scale(${pose.scale})`,
    clipPath: `inset(${pose.insetY}px ${pose.insetX}px round ${pose.radiusPx}px)`
  };
}

export function startPreviewExitShrinkAnimation(snapshot: PreviewExitSnapshot): () => void {
  if (typeof document === "undefined" || prefersReducedMotion() || !Element.prototype.animate) {
    return () => undefined;
  }
  const layer = createExitLayer(snapshot);
  const pages = [...snapshot.companions, snapshot].map(frame => ({
    frame,
    node: mountPage(layer, frame, frame === snapshot),
    target: null as GridThumbnailTarget | null,
    flight: null as Animation | null,
    finished: false
  }));
  document.body.appendChild(layer);
  type ExitPage = (typeof pages)[number];

  const started = performance.now();
  let raf = 0;
  let disposed = false;
  let remaining = pages.length;
  let reveal: Animation | undefined;
  const originalLayout = document.querySelector<HTMLElement>(".library-browser-layout");
  if (originalLayout) originalLayout.dataset.previewReturning = "true";

  function reserve(page: ExitPage, target: GridThumbnailTarget | null) {
    if (page.target?.tile !== target?.tile) {
      if (page.target) delete page.target.tile.dataset.previewLanding;
      if (target) target.tile.dataset.previewLanding = "true";
    }
    page.target = target;
  }

  function cleanup() {
    if (disposed) return;
    disposed = true;
    window.cancelAnimationFrame(raf);
    window.clearTimeout(timeout);
    if (originalLayout) delete originalLayout.dataset.previewReturning;
    reveal?.cancel();
    for (const page of pages) {
      reserve(page, null);
      for (const animation of page.node.getAnimations()) animation.cancel();
    }
    layer.remove();
    activeExitCleanups.delete(cleanup);
  }

  function finish(page: ExitPage) {
    page.node.remove();
    if (--remaining === 0) cleanup();
  }

  function land(page: ExitPage) {
    if (disposed || page.finished) return;
    page.finished = true;
    reserve(page, null);
    const handoff = page.node.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: PREVIEW_EXIT_LANDING_FADE_MS, easing: PREVIEW_DISMISS_EASING, fill: "forwards"
    });
    handoff.onfinish = () => finish(page);
  }

  function fly(page: ExitPage, target: GridThumbnailTarget) {
    const { node, frame, flight } = page;
    const previous = page.target;
    if (previous?.tile === target.tile && previous.radiusPx === target.radiusPx &&
        sameImageBounds(previous.rect, target.rect)) return;
    reserve(page, target);
    const keys = [
      { transform: node.style.transform, clipPath: "inset(0px 0px round 0px)" },
      landingPose(frame.fromRect, target)
    ];
    // Grid cells can still be settling. Update the endpoint without restarting the easing.
    if (flight) {
      if (flight.effect instanceof KeyframeEffect) flight.effect.setKeyframes(keys);
      return;
    }
    page.flight = node.animate(keys, {
      delay: PREVIEW_EXIT_SHRINK_DELAY_MS, duration: PREVIEW_EXIT_SHRINK_DURATION_MS,
      easing: PREVIEW_EXIT_SHRINK_EASING, fill: "both"
    });
    page.flight.onfinish = () => land(page);
  }

  function withdraw(page: ExitPage, scale: number) {
    const { left, top, width, height, orientation } = page.frame.fromRect;
    const x = ((snapshot.stageRect.width - width) / 2 - left) * (1 - scale);
    const y = ((snapshot.stageRect.height - height) / 2 - top) * (1 - scale);
    return `translate3d(${x}px, ${y}px, 0) scale(${scale}) ${orientation ?? ""}`;
  }

  function dismiss(page: ExitPage) {
    page.finished = true;
    const duration = PREVIEW_EXIT_FALLBACK_DURATION_MS;
    page.node.animate([{ transform: page.node.style.transform }, { transform: withdraw(page, 0.82) }], {
      duration, easing: PREVIEW_DISMISS_EASING, fill: "forwards"
    });
    const fade = page.node.animate([{ opacity: 1 }, { opacity: 0 }], {
      delay: PREVIEW_EXIT_FALLBACK_DELAY_MS, duration: duration - PREVIEW_EXIT_FALLBACK_DELAY_MS,
      easing: PREVIEW_DISMISS_EASING, fill: "forwards"
    });
    fade.onfinish = () => finish(page);
  }

  function tick(now: number) {
    if (disposed) return;
    const layout = document.querySelector<HTMLElement>(".library-browser-layout");
    const ready = layout && !layout.classList.contains("library-browser-layout--preview-covered");
    const elapsed = Math.max(0, now - started);
    if (!reveal && (ready || elapsed >= TARGET_LOOKUP_MS)) {
      if (originalLayout) delete originalLayout.dataset.previewReturning;
      reveal = layout?.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: PREVIEW_DISMISS_DURATION_MS, easing: PREVIEW_DISMISS_EASING
      });
    }
    for (const page of pages) {
      if (page.finished) continue;
      const target = ready ? resolveGridTargetThumbnail(layout, page.frame.mediaId, snapshot.stageRect) : null;
      if (target) {
        fly(page, target);
      } else if (page.flight) {
        page.flight.pause();
        land(page);
      } else if (elapsed >= TARGET_LOOKUP_MS) {
        dismiss(page);
      } else {
        // Keep the spread together while a virtual row is mounting.
        page.node.style.transform = withdraw(page, 1 - 0.065 * (1 - Math.exp(-elapsed / 130)));
      }
    }
    if (pages.some(page => !page.finished)) raf = window.requestAnimationFrame(tick);
  }

  const timeout = window.setTimeout(cleanup, TARGET_LOOKUP_MS + PREVIEW_EXIT_SHRINK_DURATION_MS +
    PREVIEW_EXIT_LANDING_FADE_MS + 250);
  activeExitCleanups.add(cleanup);
  raf = window.requestAnimationFrame(tick);
  return cleanup;
}

export const capturePreviewDismissSnapshot = capturePreviewExitSnapshot;

export function startPreviewDismissAnimation(snapshot: PreviewExitSnapshot): () => void {
  if (typeof document === "undefined" || prefersReducedMotion() || !Element.prototype.animate) {
    return () => undefined;
  }
  const layer = createExitLayer(snapshot);
  for (const frame of [...snapshot.companions, snapshot]) {
    mountPage(layer, frame, frame === snapshot).dataset.previewDismiss = "true";
  }
  const { left, top, width, height } = snapshot.fromRect;
  layer.style.transformOrigin = `${left + width / 2}px ${top + height / 2}px`;
  document.body.appendChild(layer);
  const animation = layer.animate([
    { transform: "translate3d(0px, 0px, 0) scale(1)", opacity: 1 },
    { transform: "translate3d(0px, 14px, 0) scale(0.94)", opacity: 0 }
  ], { duration: PREVIEW_DISMISS_DURATION_MS, easing: PREVIEW_DISMISS_EASING, fill: "forwards" });

  const cleanup = () => {
    window.clearTimeout(timeout);
    animation.cancel();
    layer.remove();
    activeExitCleanups.delete(cleanup);
  };
  const timeout = window.setTimeout(cleanup, PREVIEW_DISMISS_DURATION_MS + 120);
  activeExitCleanups.add(cleanup);
  animation.onfinish = cleanup;
  return cleanup;
}
