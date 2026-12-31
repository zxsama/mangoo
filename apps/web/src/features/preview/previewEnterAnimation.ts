import {
  computeCoverMorphPose,
  intersectExitRects,
  type ExitRect
} from "./previewExitAnimation.ts";
import {
  computeNeighborSqueezeOffset,
  LAUNCH_PARTING_MAX_PUSH_PX,
  LAUNCH_PARTING_PUSH_SCALE,
  LAUNCH_PARTING_REACH_SCALE,
  LAUNCH_PARTING_SHRINK_SCALE,
  LAUNCH_PARTING_STRENGTH,
  readCellInlineRect,
  resolveSqueezeTarget
} from "../media-grid/thumbnailCardMotion.ts";

export interface PreviewNaturalSize {
  width: number;
  height: number;
}

export interface LaunchPartingNeighbor {
  target: HTMLElement;
  startX: number;
  startY: number;
  startScale: number;
  pushX: number;
  pushY: number;
  scale: number;
}

export interface PreviewEnterSnapshot {
  mediaId: number;
  fromRect: ExitRect;
  stageRect: ExitRect;
  aspectRatio: number;
  naturalSize: PreviewNaturalSize | null;
  imageSrc: string | null;
  canvas: HTMLCanvasElement | null;
  borderRadiusPx: number;
  layoutElement: HTMLElement | null;
  tileElement: HTMLElement | null;
  partingNeighbors: LaunchPartingNeighbor[];
}

export const PREVIEW_ENTER_EXPAND_DURATION_MS = 330;
export const PREVIEW_ENTER_FADE_DURATION_MS = 90;
// Fast-out-slow-in deceleration (先快后慢) matching the exit shrink curve.
export const PREVIEW_ENTER_EXPAND_EASING = "cubic-bezier(0.16, 1, 0.3, 1)";
const MAX_PREVIEW_FIT_SCALE = 8;
const MAX_ENTER_SNAPSHOT_EDGE_PX = 720;
const LIVE_TARGET_MAX_POLL_FRAMES = 4;
const LIVE_READY_MAX_EXTRA_WAIT_MS = 1200;
let activeEnterCleanup: (() => void) | null = null;

export function cancelActivePreviewEnterAnimation(): void {
  const cleanup = activeEnterCleanup;
  activeEnterCleanup = null;
  cleanup?.();
}

/**
 * Matches CentralPreviewStage's exact `fitScaleForDimensions` math (`paddingPx = 0`,
 * capped at `MAX_PREVIEW_FIT_SCALE` when natural pixel dimensions are known) so
 * the expanding hero lands pixel-for-pixel onto the live preview image.
 */
export function computePreviewEnterTargetRect(
  stageRect: ExitRect,
  aspectRatio: number,
  paddingPx = 0,
  naturalSize?: PreviewNaturalSize | null
): ExitRect {
  const maxWidth = Math.max(48, stageRect.width - paddingPx * 2);
  const maxHeight = Math.max(48, stageRect.height - paddingPx * 2);
  if (
    naturalSize &&
    Number.isFinite(naturalSize.width) &&
    Number.isFinite(naturalSize.height) &&
    naturalSize.width > 0 &&
    naturalSize.height > 0
  ) {
    const scale = Math.min(
      MAX_PREVIEW_FIT_SCALE,
      Math.min(maxWidth / naturalSize.width, maxHeight / naturalSize.height)
    );
    const width = naturalSize.width * scale;
    const height = naturalSize.height * scale;
    return {
      left: stageRect.left + (stageRect.width - width) / 2,
      top: stageRect.top + (stageRect.height - height) / 2,
      width,
      height
    };
  }
  const safeRatio = Number.isFinite(aspectRatio) && aspectRatio > 0.05 ? aspectRatio : 1;
  let width = maxWidth;
  let height = width / safeRatio;
  if (height > maxHeight) {
    height = maxHeight;
    width = height * safeRatio;
  }
  return {
    left: stageRect.left + (stageRect.width - width) / 2,
    top: stageRect.top + (stageRect.height - height) / 2,
    width,
    height
  };
}

function toRect(rect: DOMRect): ExitRect {
  return {
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height
  };
}

function rasterizeImageOrVideo(
  source: HTMLImageElement | HTMLVideoElement
): HTMLCanvasElement | null {
  const sourceWidth =
    source instanceof HTMLVideoElement ? source.videoWidth : source.naturalWidth;
  const sourceHeight =
    source instanceof HTMLVideoElement ? source.videoHeight : source.naturalHeight;
  if (sourceWidth <= 0 || sourceHeight <= 0) return null;
  const scale = Math.min(1, MAX_ENTER_SNAPSHOT_EDGE_PX / Math.max(sourceWidth, sourceHeight, 1));
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  try {
    ctx.drawImage(source, 0, 0, width, height);
    return canvas;
  } catch {
    return null;
  }
}

function collectLaunchPartingNeighbors(
  grid: HTMLElement,
  sourceCell: HTMLElement | null
): LaunchPartingNeighbor[] {
  if (!sourceCell) return [];
  const sourceRect = readCellInlineRect(sourceCell);
  if (!sourceRect) return [];
  const spacer = grid.querySelector<HTMLElement>(".virtual-grid-spacer");
  if (!spacer) return [];
  const neighbors: LaunchPartingNeighbor[] = [];
  const cells = spacer.querySelectorAll<HTMLElement>(".media-gridcell, .folder-gridcell");
  for (const candidate of cells) {
    if (candidate === sourceCell) continue;
    const target = resolveSqueezeTarget(candidate);
    if (!target) continue;
    const neighborRect = readCellInlineRect(candidate);
    if (!neighborRect) continue;
    const offset = computeNeighborSqueezeOffset(sourceRect, neighborRect, LAUNCH_PARTING_STRENGTH, {
      reachScale: LAUNCH_PARTING_REACH_SCALE,
      maxPushPx: LAUNCH_PARTING_MAX_PUSH_PX,
      pushScale: LAUNCH_PARTING_PUSH_SCALE,
      shrinkScale: LAUNCH_PARTING_SHRINK_SCALE
    });
    if (offset.intensity > 0.01) {
      const startX = Number.parseFloat(target.style.getPropertyValue("--card-push-x")) || 0;
      const startY = Number.parseFloat(target.style.getPropertyValue("--card-push-y")) || 0;
      const startScaleRaw = Number.parseFloat(target.style.getPropertyValue("--card-push-scale"));
      const startScale = Number.isFinite(startScaleRaw) && startScaleRaw > 0.5 ? startScaleRaw : 1;
      const pushX =
        Math.abs(offset.pushX) >= Math.abs(startX) || Math.sign(offset.pushX) !== Math.sign(startX)
          ? offset.pushX
          : startX;
      const pushY =
        Math.abs(offset.pushY) >= Math.abs(startY) || Math.sign(offset.pushY) !== Math.sign(startY)
          ? offset.pushY
          : startY;
      neighbors.push({
        target,
        startX,
        startY,
        startScale,
        pushX,
        pushY,
        scale: Math.min(startScale, offset.scale)
      });
    }
  }
  return neighbors;
}

function resolveLivePreviewTargetRect(snapshot: PreviewEnterSnapshot): ExitRect | null {
  const overlay = document.querySelector<HTMLElement>(".central-preview-overlay");
  if (!overlay) return null;
  const viewport =
    overlay.querySelector<HTMLElement>(".central-preview-viewport") ??
    overlay.querySelector<HTMLElement>(".manga-scroll-viewport") ??
    overlay.querySelector<HTMLElement>(".central-preview-stage");
  if (!viewport) return null;
  const viewportRect = toRect(viewport.getBoundingClientRect());
  if (viewportRect.width < 48 || viewportRect.height < 48) return null;

  const scopedSelectors = [
    `.manga-scroll-page[data-preview-media-id="${snapshot.mediaId}"] .manga-scroll-page-media[data-media-ready="true"] .preview-canvas`,
    `.manga-scroll-page[data-preview-media-id="${snapshot.mediaId}"] .manga-scroll-page-media[data-media-ready="true"] .preview-image:not(.preview-image-pending)`,
    `.manga-scroll-page[data-preview-media-id="${snapshot.mediaId}"] .manga-scroll-page-media`,
    `.double-page-slot[data-preview-media-id="${snapshot.mediaId}"] .preview-canvas`,
    `.double-page-slot[data-preview-media-id="${snapshot.mediaId}"] .preview-image:not(.preview-image-pending)`,
    `.double-page-slot[data-preview-media-id="${snapshot.mediaId}"] video`,
    `.double-page-slot[data-preview-media-id="${snapshot.mediaId}"]`,
    `.central-preview-transform[data-preview-frame-ready="true"] .preview-canvas`,
    `.central-preview-transform[data-preview-frame-ready="true"] .preview-image:not(.preview-image-pending)`,
    `.central-preview-transform[data-preview-frame-ready="true"] video`
  ];
  for (const selector of scopedSelectors) {
    const candidate = overlay.querySelector<HTMLElement>(selector);
    if (!candidate) continue;
    const rawRect = toRect(candidate.getBoundingClientRect());
    if (rawRect.width >= 24 && rawRect.height >= 24) {
      const clipped = intersectExitRects(rawRect, viewportRect);
      if (clipped) {
        return clipped;
      }
    }
  }

  return computePreviewEnterTargetRect(
    viewportRect,
    snapshot.aspectRatio,
    0,
    snapshot.naturalSize
  );
}

function isLiveSinglePreviewStillLoading(): boolean {
  const transform = document.querySelector<HTMLElement>(
    ".central-preview-overlay .central-preview-transform"
  );
  return transform !== null && transform.dataset.previewFrameReady === "false";
}

export function capturePreviewEnterSnapshot(
  mediaId: number,
  preferredAspectRatio?: number,
  preferredNaturalSize?: PreviewNaturalSize | null
): PreviewEnterSnapshot | null {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return null;
  }
  if (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  ) {
    return null;
  }

  const grid = document.querySelector<HTMLElement>(".virtual-grid");
  const surface = document.querySelector<HTMLElement>(".grid-surface");
  if (!grid || !surface) return null;

  const tile = grid.querySelector<HTMLElement>(`[data-media-id="${mediaId}"]`);
  if (!tile) return null;

  const thumb =
    tile.querySelector<HTMLElement>(".tile-thumb-image") ??
    tile.querySelector<HTMLElement>(".tile-thumb");
  if (!thumb) return null;

  const fromRect = toRect(thumb.getBoundingClientRect());
  const stageRect = toRect(surface.getBoundingClientRect());
  if (fromRect.width < 12 || fromRect.height < 12 || stageRect.width < 48 || stageRect.height < 48) {
    return null;
  }

  let canvas: HTMLCanvasElement | null = null;
  let imageSrc: string | null = null;
  let naturalRatio = fromRect.width / fromRect.height;

  const video = tile.querySelector<HTMLVideoElement>("video");
  const img = tile.querySelector<HTMLImageElement>(".tile-thumb-image");
  if (video && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
    canvas = rasterizeImageOrVideo(video);
    naturalRatio = video.videoWidth / video.videoHeight;
  } else if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
    canvas = rasterizeImageOrVideo(img);
    if (!canvas) {
      imageSrc = img.currentSrc || img.src || null;
    }
    naturalRatio = img.naturalWidth / img.naturalHeight;
  } else if (img && (img.currentSrc || img.src)) {
    imageSrc = img.currentSrc || img.src;
  }

  if (!canvas && !imageSrc) {
    return null;
  }

  const naturalSize =
    preferredNaturalSize &&
    Number.isFinite(preferredNaturalSize.width) &&
    Number.isFinite(preferredNaturalSize.height) &&
    preferredNaturalSize.width > 0 &&
    preferredNaturalSize.height > 0
      ? preferredNaturalSize
      : null;

  const aspectRatio =
    preferredAspectRatio && Number.isFinite(preferredAspectRatio) && preferredAspectRatio > 0.05
      ? preferredAspectRatio
      : naturalRatio;
  const thumbRadius = Number.parseFloat(
    window.getComputedStyle(tile.querySelector<HTMLElement>(".tile-thumb") ?? thumb).borderRadius || "9"
  );
  const layoutElement = grid.closest<HTMLElement>(".library-browser-layout");
  const sourceCell = tile.closest<HTMLElement>(".media-gridcell");
  const partingNeighbors = collectLaunchPartingNeighbors(grid, sourceCell);

  return {
    mediaId,
    fromRect,
    stageRect,
    aspectRatio,
    naturalSize,
    imageSrc,
    canvas,
    borderRadiusPx: Number.isFinite(thumbRadius) ? thumbRadius : 9,
    layoutElement,
    tileElement: tile,
    partingNeighbors
  };
}

export function startPreviewEnterExpandAnimation(
  snapshot: PreviewEnterSnapshot
): () => void {
  const ghost = document.createElement("div");
  ghost.className = "preview-enter-ghost";
  ghost.setAttribute("aria-hidden", "true");
  ghost.dataset.previewEnterMediaId = String(snapshot.mediaId);

  if (snapshot.canvas) {
    snapshot.canvas.className = "preview-enter-ghost-media";
    ghost.appendChild(snapshot.canvas);
  } else if (snapshot.imageSrc) {
    const img = document.createElement("img");
    img.className = "preview-enter-ghost-media";
    img.alt = "";
    img.decoding = "sync";
    img.src = snapshot.imageSrc;
    ghost.appendChild(img);
  }

  // Place ghost immediately at the thumbnail rect so there is zero 1-frame gap
  // while waiting 1 frame for CentralPreviewStage's exact viewport rect.
  ghost.style.left = `${snapshot.fromRect.left}px`;
  ghost.style.top = `${snapshot.fromRect.top}px`;
  ghost.style.width = `${snapshot.fromRect.width}px`;
  ghost.style.height = `${snapshot.fromRect.height}px`;
  ghost.style.borderRadius = `${snapshot.borderRadiusPx}px`;
  document.body.appendChild(ghost);

  const layoutElement = snapshot.layoutElement;
  const tileElement = snapshot.tileElement;
  const activeAnimations: Animation[] = [];

  if (layoutElement && layoutElement.isConnected) {
    layoutElement.dataset.previewEntering = "true";
  }
  if (tileElement && tileElement.isConnected) {
    tileElement.dataset.previewLaunching = "true";
  }

  // Part surrounding thumbnails radially outward right as the tile launches.
  for (const neighbor of snapshot.partingNeighbors) {
    if (!neighbor.target.isConnected || typeof neighbor.target.animate !== "function") {
      continue;
    }
    const anim = neighbor.target.animate(
      [
        {
          transform: `translate3d(${neighbor.startX.toFixed(2)}px, ${neighbor.startY.toFixed(2)}px, 0) scale(${neighbor.startScale.toFixed(4)})`
        },
        {
          transform: `translate3d(${neighbor.pushX.toFixed(2)}px, ${neighbor.pushY.toFixed(2)}px, 0) scale(${neighbor.scale.toFixed(4)})`
        }
      ],
      {
        duration: PREVIEW_ENTER_EXPAND_DURATION_MS,
        easing: PREVIEW_ENTER_EXPAND_EASING,
        fill: "forwards"
      }
    );
    activeAnimations.push(anim);
  }

  let cancelled = false;
  let frameId = 0;
  let handoffTimer: number | null = null;
  let fallbackTimer: number | null = null;

  const cleanup = () => {
    if (cancelled) return;
    cancelled = true;
    if (frameId) {
      window.cancelAnimationFrame(frameId);
      frameId = 0;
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
    activeAnimations.length = 0;
    for (const neighbor of snapshot.partingNeighbors) {
      neighbor.target.style.removeProperty("--card-push-x");
      neighbor.target.style.removeProperty("--card-push-y");
      neighbor.target.style.removeProperty("--card-push-scale");
      delete neighbor.target.dataset.cardSqueezed;
    }
    if (layoutElement) {
      delete layoutElement.dataset.previewEntering;
    }
    if (tileElement) {
      delete tileElement.dataset.previewLaunching;
    }
    ghost.remove();
    if (activeEnterCleanup === cleanup) {
      activeEnterCleanup = null;
    }
  };

  cancelActivePreviewEnterAnimation();
  activeEnterCleanup = cleanup;

  if (typeof ghost.animate !== "function") {
    cleanup();
    return cleanup;
  }

  const runExpandTo = (toRect: ExitRect) => {
    if (cancelled) return;
    ghost.style.left = `${toRect.left}px`;
    ghost.style.top = `${toRect.top}px`;
    ghost.style.width = `${toRect.width}px`;
    ghost.style.height = `${toRect.height}px`;
    ghost.style.borderRadius = "0px";

    const startPose = computeCoverMorphPose(toRect, snapshot.fromRect, snapshot.borderRadiusPx);
    const transformAnimation = ghost.animate(
      [
        {
          transform: `translate3d(${startPose.translateX}px, ${startPose.translateY}px, 0) scale(${startPose.scale})`,
          clipPath: `inset(${startPose.insetY.toFixed(2)}px ${startPose.insetX.toFixed(2)}px round ${startPose.radiusPx.toFixed(1)}px)`,
          boxShadow: "0 12px 28px rgba(0, 0, 0, 0.3)"
        },
        {
          transform: "translate3d(0px, 0px, 0) scale(1)",
          clipPath: "inset(0px 0px round 0px)",
          boxShadow: "0 0 0 rgba(0, 0, 0, 0)"
        }
      ],
      {
        duration: PREVIEW_ENTER_EXPAND_DURATION_MS,
        easing: PREVIEW_ENTER_EXPAND_EASING,
        fill: "forwards"
      }
    );
    activeAnimations.push(transformAnimation);

    let fadeStarted = false;
    const startFadeOut = () => {
      if (cancelled || fadeStarted) return;
      fadeStarted = true;
      const opacityAnimation = ghost.animate([{ opacity: 1 }, { opacity: 0 }], {
        duration: PREVIEW_ENTER_FADE_DURATION_MS,
        easing: PREVIEW_ENTER_EXPAND_EASING,
        fill: "forwards"
      });
      activeAnimations.push(opacityAnimation);
      opacityAnimation.onfinish = cleanup;
      opacityAnimation.oncancel = cleanup;
    };

    const waitUntilLiveReadyThenFade = () => {
      if (cancelled || fadeStarted) return;
      if (!isLiveSinglePreviewStillLoading()) {
        startFadeOut();
        return;
      }
      const waitDeadline = performance.now() + LIVE_READY_MAX_EXTRA_WAIT_MS;
      const pollReady = () => {
        if (cancelled || fadeStarted) return;
        if (!isLiveSinglePreviewStillLoading() || performance.now() >= waitDeadline) {
          // Give the live frame one paint turn before dissolving the ghost over it.
          frameId = window.requestAnimationFrame(() => {
            frameId = 0;
            startFadeOut();
          });
          return;
        }
        frameId = window.requestAnimationFrame(pollReady);
      };
      frameId = window.requestAnimationFrame(pollReady);
    };

    handoffTimer = window.setTimeout(() => {
      handoffTimer = null;
      waitUntilLiveReadyThenFade();
    }, Math.max(0, PREVIEW_ENTER_EXPAND_DURATION_MS - 30));
    fallbackTimer = window.setTimeout(
      cleanup,
      PREVIEW_ENTER_EXPAND_DURATION_MS +
        LIVE_READY_MAX_EXTRA_WAIT_MS +
        PREVIEW_ENTER_FADE_DURATION_MS +
        160
    );
  };

  let attempts = 0;
  const pollLiveTarget = () => {
    if (cancelled) return;
    const liveRect = resolveLivePreviewTargetRect(snapshot);
    if (liveRect) {
      runExpandTo(liveRect);
      return;
    }
    attempts += 1;
    if (attempts >= LIVE_TARGET_MAX_POLL_FRAMES) {
      runExpandTo(
        computePreviewEnterTargetRect(
          snapshot.stageRect,
          snapshot.aspectRatio,
          0,
          snapshot.naturalSize
        )
      );
      return;
    }
    frameId = window.requestAnimationFrame(pollLiveTarget);
  };

  frameId = window.requestAnimationFrame(pollLiveTarget);
  return cleanup;
}
