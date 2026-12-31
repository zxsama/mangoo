import {
  isPreviewImageTransformIdentity,
  isQuarterTurnRotated,
  type ImageRotationQuarter,
  type PreviewImageTransform
} from "./previewImageTransform.ts";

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
  const scale = Math.max(
    0.02,
    Math.max(croppedRect.width / safeFullW, croppedRect.height / safeFullH)
  );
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

export interface PreviewExitSnapshot {
  mediaId: number;
  fromRect: ExitRect;
  canvas: HTMLCanvasElement | null;
  imageSrc: string | null;
}

const MAX_SNAPSHOT_EDGE_PX = 720;
const TARGET_LOOKUP_MAX_FRAMES = 14;
const TARGET_RECT_STABLE_EPSILON_PX = 0.75;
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

function resolveActivePreviewVisualElement(
  overlay: Element,
  mediaId: number
): HTMLElement | null {
  const scopedSelectors = [
    `.manga-scroll-page[data-preview-media-id="${mediaId}"] .preview-canvas`,
    `.manga-scroll-page[data-preview-media-id="${mediaId}"] .preview-image`,
    `.manga-scroll-page[data-preview-media-id="${mediaId}"] video`,
    `.manga-scroll-page[data-preview-media-id="${mediaId}"] img`,
    `.double-page-slot[data-preview-media-id="${mediaId}"] .preview-canvas`,
    `.double-page-slot[data-preview-media-id="${mediaId}"] .preview-image`,
    `.double-page-slot[data-preview-media-id="${mediaId}"] img`,
    `.central-preview-transform .preview-canvas`,
    `.central-preview-transform .preview-image`,
    `.central-preview-transform video`,
    `.central-preview-transform img`
  ];
  for (const selector of scopedSelectors) {
    const candidate = overlay.querySelector<HTMLElement>(selector);
    if (!candidate) continue;
    const rect = candidate.getBoundingClientRect();
    if (rect.width >= 8 && rect.height >= 8) {
      return candidate;
    }
  }
  return null;
}

function resolveAppliedPreviewTransform(
  visual: HTMLElement,
  explicit?: PreviewImageTransform
): PreviewImageTransform | undefined {
  if (explicit) {
    return explicit;
  }
  const transformHost = visual.closest<HTMLElement>(".central-preview-transform");
  if (!transformHost) {
    return undefined;
  }
  const rawRotation = Number(transformHost.dataset.imageRotation ?? "0");
  const rotation: ImageRotationQuarter =
    rawRotation === 90 || rawRotation === 180 || rawRotation === 270 ? rawRotation : 0;
  const flipHorizontal = transformHost.dataset.imageFlipH === "true";
  const flipVertical = transformHost.dataset.imageFlipV === "true";
  if (rotation === 0 && !flipHorizontal && !flipVertical) {
    return undefined;
  }
  return {
    rotation,
    flipHorizontal,
    flipVertical,
    visualRotationDeg: rotation
  };
}

function rasterizeVisualSnapshot(
  source: HTMLCanvasElement | HTMLVideoElement | HTMLImageElement,
  mediaRect: ExitRect,
  visibleRect: ExitRect,
  transform?: PreviewImageTransform
): HTMLCanvasElement | null {
  const sourceWidth =
    source instanceof HTMLCanvasElement
      ? source.width
      : source instanceof HTMLVideoElement
        ? source.videoWidth
        : source.naturalWidth;
  const sourceHeight =
    source instanceof HTMLCanvasElement
      ? source.height
      : source instanceof HTMLVideoElement
        ? source.videoHeight
        : source.naturalHeight;
  if (sourceWidth <= 0 || sourceHeight <= 0) {
    return null;
  }
  const scaleDown = Math.min(
    1,
    MAX_SNAPSHOT_EDGE_PX / Math.max(visibleRect.width, visibleRect.height, 1)
  );
  const outWidth = Math.max(1, Math.round(visibleRect.width * scaleDown));
  const outHeight = Math.max(1, Math.round(visibleRect.height * scaleDown));
  const canvas = document.createElement("canvas");
  canvas.width = outWidth;
  canvas.height = outHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  if (transform && !isPreviewImageTransformIdentity(transform)) {
    const scaleX = outWidth / Math.max(1, visibleRect.width);
    const scaleY = outHeight / Math.max(1, visibleRect.height);
    const quarterTurn = isQuarterTurnRotated(transform.rotation);
    const unrotW = quarterTurn ? mediaRect.height : mediaRect.width;
    const unrotH = quarterTurn ? mediaRect.width : mediaRect.height;
    const mediaCx = mediaRect.left + mediaRect.width / 2;
    const mediaCy = mediaRect.top + mediaRect.height / 2;
    try {
      ctx.save();
      ctx.scale(scaleX, scaleY);
      ctx.translate(mediaCx - visibleRect.left, mediaCy - visibleRect.top);
      ctx.scale(transform.flipHorizontal ? -1 : 1, transform.flipVertical ? -1 : 1);
      ctx.rotate((transform.rotation * Math.PI) / 180);
      ctx.drawImage(source, -unrotW / 2, -unrotH / 2, unrotW, unrotH);
      ctx.restore();
      return canvas;
    } catch {
      ctx.restore();
      return null;
    }
  }
  const crop = computeVisibleSourceCrop(mediaRect, visibleRect, sourceWidth, sourceHeight);
  try {
    ctx.drawImage(source, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, outWidth, outHeight);
    return canvas;
  } catch {
    return null;
  }
}

export function capturePreviewExitSnapshot(
  mediaId: number,
  transform?: PreviewImageTransform
): PreviewExitSnapshot | null {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return null;
  }
  if (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  ) {
    return null;
  }
  const overlay = document.querySelector(".central-preview-overlay");
  if (!overlay) return null;
  const stage = overlay.querySelector(".central-preview-viewport") ??
    overlay.querySelector(".central-preview-stage") ??
    overlay;
  const stageRect = toExitRect(stage.getBoundingClientRect());
  if (stageRect.width < 16 || stageRect.height < 16) return null;

  const visual = resolveActivePreviewVisualElement(overlay, mediaId);
  if (!visual) return null;

  const mediaRect = toExitRect(visual.getBoundingClientRect());
  const fromRect = intersectExitRects(mediaRect, stageRect);
  if (!fromRect) return null;

  const activeTransform = resolveAppliedPreviewTransform(visual, transform);
  let canvas: HTMLCanvasElement | null = null;
  let imageSrc: string | null = null;

  if (visual instanceof HTMLCanvasElement) {
    canvas = rasterizeVisualSnapshot(visual, mediaRect, fromRect, activeTransform);
  } else if (visual instanceof HTMLVideoElement) {
    if (visual.readyState >= 2) {
      canvas = rasterizeVisualSnapshot(visual, mediaRect, fromRect, activeTransform);
    }
    if (!canvas && visual.poster) {
      imageSrc = visual.poster;
    }
  } else if (visual instanceof HTMLImageElement) {
    if (visual.complete && visual.naturalWidth > 0) {
      canvas = rasterizeVisualSnapshot(visual, mediaRect, fromRect, activeTransform);
      if (!canvas) {
        imageSrc = visual.currentSrc || visual.src || null;
      }
    } else if (visual.currentSrc || visual.src) {
      imageSrc = visual.currentSrc || visual.src;
    }
  }

  if (!canvas && !imageSrc) {
    return null;
  }
  return { mediaId, fromRect, canvas, imageSrc };
}

interface GridThumbnailTarget {
  tile: HTMLElement;
  rect: ExitRect;
  radiusPx: number;
}

function rectsWithinEpsilon(a: ExitRect, b: ExitRect, epsilon: number): boolean {
  return (
    Math.abs(a.left - b.left) <= epsilon &&
    Math.abs(a.top - b.top) <= epsilon &&
    Math.abs(a.width - b.width) <= epsilon &&
    Math.abs(a.height - b.height) <= epsilon
  );
}

function resolveGridTargetThumbnail(mediaId: number): GridThumbnailTarget | null {
  const grid = document.querySelector<HTMLElement>(".virtual-grid");
  if (!grid) return null;
  if (grid.closest(".library-browser-layout--preview-covered")) {
    return null;
  }
  const tile = grid.querySelector<HTMLElement>(`[data-media-id="${mediaId}"]`);
  if (!tile) return null;
  const gridRect = toExitRect(grid.getBoundingClientRect());
  const thumbShell = tile.querySelector<HTMLElement>(".tile-thumb");
  const radiusParsed = thumbShell
    ? Number.parseFloat(window.getComputedStyle(thumbShell).borderRadius || "9")
    : 9;
  const radiusPx = Number.isFinite(radiusParsed) ? radiusParsed : 9;
  const candidates = [
    thumbShell,
    tile.querySelector<HTMLElement>(".tile-thumb-image"),
    tile
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const rawRect = toExitRect(candidate.getBoundingClientRect());
    if (rawRect.width < 8 || rawRect.height < 8) continue;
    if (intersectExitRects(rawRect, gridRect)) {
      return { tile, rect: rawRect, radiusPx };
    }
  }
  return null;
}

export function startPreviewExitShrinkAnimation(
  snapshot: PreviewExitSnapshot
): () => void {
  const ghost = document.createElement("div");
  ghost.className = "preview-exit-ghost";
  ghost.setAttribute("aria-hidden", "true");
  ghost.dataset.previewExitMediaId = String(snapshot.mediaId);
  ghost.style.left = `${snapshot.fromRect.left}px`;
  ghost.style.top = `${snapshot.fromRect.top}px`;
  ghost.style.width = `${snapshot.fromRect.width}px`;
  ghost.style.height = `${snapshot.fromRect.height}px`;

  if (snapshot.canvas) {
    snapshot.canvas.className = "preview-exit-ghost-media";
    ghost.appendChild(snapshot.canvas);
  } else if (snapshot.imageSrc) {
    const img = document.createElement("img");
    img.className = "preview-exit-ghost-media";
    img.alt = "";
    img.decoding = "sync";
    img.src = snapshot.imageSrc;
    ghost.appendChild(img);
  }

  document.body.appendChild(ghost);

  let cancelled = false;
  let frameId = 0;
  let delayTimer: number | null = null;
  let handoffTimer: number | null = null;
  let fallbackTimer: number | null = null;
  let landingTile: HTMLElement | null = null;
  let activeAnimations: Animation[] = [];

  const releaseLandingTile = () => {
    if (landingTile) {
      delete landingTile.dataset.previewLanding;
      landingTile = null;
    }
  };

  const cleanup = () => {
    if (cancelled) return;
    cancelled = true;
    if (frameId) {
      window.cancelAnimationFrame(frameId);
      frameId = 0;
    }
    if (delayTimer !== null) {
      window.clearTimeout(delayTimer);
      delayTimer = null;
    }
    if (handoffTimer !== null) {
      window.clearTimeout(handoffTimer);
      handoffTimer = null;
    }
    if (fallbackTimer !== null) {
      window.clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    for (const animation of activeAnimations) {
      try {
        animation.cancel();
      } catch {
        // Ignore cancellation errors on detached animations.
      }
    }
    activeAnimations = [];
    releaseLandingTile();
    ghost.remove();
    activeExitCleanups.delete(cleanup);
  };

  activeExitCleanups.add(cleanup);

  const runAnimation = (initialTarget: GridThumbnailTarget | null) => {
    if (cancelled) return;
    if (typeof ghost.animate !== "function") {
      cleanup();
      return;
    }
    if (initialTarget && initialTarget.tile.isConnected) {
      landingTile = initialTarget.tile;
      landingTile.dataset.previewLanding = "true";
    }
    const startDelayMs = initialTarget
      ? PREVIEW_EXIT_SHRINK_DELAY_MS
      : PREVIEW_EXIT_FALLBACK_DELAY_MS;
    delayTimer = window.setTimeout(() => {
      delayTimer = null;
      if (cancelled) return;
      const target = resolveGridTargetThumbnail(snapshot.mediaId) ?? initialTarget;
      if (target) {
        if (landingTile && landingTile !== target.tile) {
          releaseLandingTile();
        }
        if (target.tile.isConnected) {
          landingTile = target.tile;
          landingTile.dataset.previewLanding = "true";
        }
        const pose = computeCoverMorphPose(snapshot.fromRect, target.rect, target.radiusPx);
        const transformAnimation = ghost.animate(
          [
            {
              transform: "translate3d(0px, 0px, 0) scale(1)",
              clipPath: "inset(0px 0px round 0px)",
              boxShadow: "0 18px 48px rgba(0, 0, 0, 0.34)"
            },
            {
              transform: `translate3d(${pose.translateX}px, ${pose.translateY}px, 0) scale(${pose.scale})`,
              clipPath: `inset(${pose.insetY.toFixed(2)}px ${pose.insetX.toFixed(2)}px round ${pose.radiusPx.toFixed(1)}px)`,
              boxShadow: "0 6px 16px rgba(0, 0, 0, 0.14)"
            }
          ],
          {
            duration: PREVIEW_EXIT_SHRINK_DURATION_MS,
            easing: PREVIEW_EXIT_SHRINK_EASING,
            fill: "forwards"
          }
        );
        activeAnimations = [transformAnimation];

        let landingDissolveStarted = false;
        const dissolveAtRest = () => {
          if (cancelled || landingDissolveStarted) return;
          landingDissolveStarted = true;
          releaseLandingTile();
          frameId = window.requestAnimationFrame(() => {
            frameId = 0;
            if (cancelled) return;
            const opacityAnimation = ghost.animate(
              [{ opacity: 1 }, { opacity: 0 }],
              {
                duration: PREVIEW_EXIT_LANDING_FADE_MS,
                easing: "ease-out",
                fill: "forwards"
              }
            );
            activeAnimations.push(opacityAnimation);
            opacityAnimation.onfinish = cleanup;
            opacityAnimation.oncancel = cleanup;
          });
        };

        handoffTimer = window.setTimeout(() => {
          handoffTimer = null;
          dissolveAtRest();
        }, Math.max(0, PREVIEW_EXIT_SHRINK_DURATION_MS - 14));
        transformAnimation.onfinish = dissolveAtRest;
        fallbackTimer = window.setTimeout(
          cleanup,
          PREVIEW_EXIT_SHRINK_DURATION_MS + PREVIEW_EXIT_LANDING_FADE_MS + 140
        );
      } else {
        releaseLandingTile();
        const fallbackAnimation = ghost.animate(
          [
            {
              transform: "translate3d(0px, 0px, 0) scale(1)",
              opacity: 1
            },
            {
              transform: "translate3d(0px, 0px, 0) scale(0.84)",
              opacity: 0
            }
          ],
          {
            duration: PREVIEW_EXIT_FALLBACK_DURATION_MS,
            easing: PREVIEW_EXIT_SHRINK_EASING,
            fill: "forwards"
          }
        );
        activeAnimations = [fallbackAnimation];
        fallbackAnimation.onfinish = cleanup;
        fallbackAnimation.oncancel = cleanup;
        fallbackTimer = window.setTimeout(cleanup, PREVIEW_EXIT_FALLBACK_DURATION_MS + 100);
      }
    }, startDelayMs);
  };

  let attempts = 0;
  let lastTarget: GridThumbnailTarget | null = null;
  const pollTarget = () => {
    if (cancelled) return;
    const target = resolveGridTargetThumbnail(snapshot.mediaId);
    if (target) {
      if (target.tile.isConnected && landingTile !== target.tile) {
        releaseLandingTile();
        landingTile = target.tile;
        landingTile.dataset.previewLanding = "true";
      }
      if (
        lastTarget &&
        lastTarget.tile === target.tile &&
        rectsWithinEpsilon(lastTarget.rect, target.rect, TARGET_RECT_STABLE_EPSILON_PX)
      ) {
        runAnimation(target);
        return;
      }
      lastTarget = target;
    }
    attempts += 1;
    if (attempts >= TARGET_LOOKUP_MAX_FRAMES) {
      runAnimation(lastTarget);
      return;
    }
    frameId = window.requestAnimationFrame(pollTarget);
  };

  frameId = window.requestAnimationFrame(pollTarget);
  return cleanup;
}

export function capturePreviewDismissSnapshot(
  mediaId: number,
  transform?: PreviewImageTransform
): PreviewExitSnapshot | null {
  return capturePreviewExitSnapshot(mediaId, transform);
}

export function startPreviewDismissAnimation(
  snapshot: PreviewExitSnapshot
): () => void {
  if (
    typeof document === "undefined" ||
    typeof window === "undefined" ||
    (typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches)
  ) {
    return () => undefined;
  }

  const ghost = document.createElement("div");
  ghost.className = "preview-exit-ghost";
  ghost.setAttribute("aria-hidden", "true");
  ghost.dataset.previewExitMediaId = String(snapshot.mediaId);
  ghost.dataset.previewDismiss = "true";
  ghost.style.left = `${snapshot.fromRect.left}px`;
  ghost.style.top = `${snapshot.fromRect.top}px`;
  ghost.style.width = `${snapshot.fromRect.width}px`;
  ghost.style.height = `${snapshot.fromRect.height}px`;

  if (snapshot.canvas) {
    snapshot.canvas.className = "preview-exit-ghost-media";
    ghost.appendChild(snapshot.canvas);
  } else if (snapshot.imageSrc) {
    const img = document.createElement("img");
    img.className = "preview-exit-ghost-media";
    img.alt = "";
    img.decoding = "sync";
    img.src = snapshot.imageSrc;
    ghost.appendChild(img);
  }

  document.body.appendChild(ghost);

  let cancelled = false;
  let fallbackTimer: number | null = null;
  let animation: Animation | null = null;

  const cleanup = () => {
    if (cancelled) return;
    cancelled = true;
    if (fallbackTimer !== null) {
      window.clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    if (animation) {
      try {
        animation.cancel();
      } catch {
        // Ignore cancellation errors on detached animations.
      }
      animation = null;
    }
    ghost.remove();
    activeExitCleanups.delete(cleanup);
  };

  activeExitCleanups.add(cleanup);

  if (typeof ghost.animate !== "function") {
    cleanup();
    return cleanup;
  }

  animation = ghost.animate(
    [
      {
        transform: "translate3d(0px, 0px, 0) scale(1)",
        opacity: 1
      },
      {
        transform: "translate3d(0px, 14px, 0) scale(0.94)",
        opacity: 0
      }
    ],
    {
      duration: PREVIEW_DISMISS_DURATION_MS,
      easing: PREVIEW_DISMISS_EASING,
      fill: "forwards"
    }
  );
  animation.onfinish = cleanup;
  animation.oncancel = cleanup;
  fallbackTimer = window.setTimeout(cleanup, PREVIEW_DISMISS_DURATION_MS + 120);
  return cleanup;
}
