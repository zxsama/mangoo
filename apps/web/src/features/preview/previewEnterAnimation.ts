import { MOTION_EASE_SHEET, prefersReducedMotion } from "../../core/motion.ts";
import { PAGE_SELECTOR, pageVisual, positionElement, rasterizeElement, sameImageBounds } from "./previewPageVisual.ts";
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
  preferredNaturalSize?: PreviewNaturalSize | null,
  includeNeighbors = true
): PreviewEnterSnapshot | null {
  if (typeof document === "undefined" || prefersReducedMotion()) return null;

  const grid = document.querySelector<HTMLElement>(".virtual-grid");
  const surface = document.querySelector<HTMLElement>(".grid-surface");
  if (!grid || !surface) return null;

  const tile = grid.querySelector<HTMLElement>(`.media-tile[data-media-id="${mediaId}"]`);
  if (!tile) return null;

  const thumb =
    tile.querySelector<HTMLElement>(".tile-thumb") ??
    tile.querySelector<HTMLElement>(".tile-thumb-image");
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
    window.getComputedStyle(thumb).borderTopLeftRadius || "9"
  );
  const layoutElement = grid.closest<HTMLElement>(".library-browser-layout");
  const sourceCell = tile.closest<HTMLElement>(".media-gridcell");
  const partingNeighbors = includeNeighbors ? collectLaunchPartingNeighbors(grid, sourceCell) : [];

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

function createEnterGhost(snapshot: PreviewEnterSnapshot) {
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

  return ghost;
}

function expandFrames(snapshot: PreviewEnterSnapshot, to: ExitRect): Keyframe[] {
  const pose = computeCoverMorphPose(to, snapshot.fromRect, snapshot.borderRadiusPx);
  return [
    {
      transform: `translate3d(${pose.translateX}px, ${pose.translateY}px, 0) scale(${pose.scale})`,
      clipPath: `inset(${pose.insetY}px ${pose.insetX}px round ${pose.radiusPx}px)`,
      boxShadow: "0 12px 28px rgba(0, 0, 0, 0.3)"
    },
    {
      transform: "translate3d(0px, 0px, 0) scale(1)",
      clipPath: "inset(0px 0px round 0px)",
      boxShadow: "0 0 0 rgba(0, 0, 0, 0)"
    }
  ];
}

function expandReadingPages(
  viewport: HTMLElement,
  snapshot: PreviewEnterSnapshot,
  ghost: HTMLElement,
  complete: () => void
): () => void {
  const clip = document.createElement("div");
  clip.className = "preview-enter-layer";
  const bounds = viewport.getBoundingClientRect();
  positionElement(clip, bounds);
  document.body.appendChild(clip);

  const pages: {
    page: HTMLElement;
    source: PreviewEnterSnapshot;
    node: HTMLElement;
    flight: Animation;
    rect: ExitRect;
    sharp: boolean;
  }[] = [];
  for (const page of viewport.querySelectorAll<HTMLElement>(PAGE_SELECTOR)) {
    if (page.closest(".double-page-layer--incoming")) continue;
    const id = Number(page.dataset.previewMediaId);
    const primary = id === snapshot.mediaId;
    const rect = toRect(page.getBoundingClientRect());
    if (!intersectExitRects(rect, bounds)) continue;
    const source = primary ? snapshot : capturePreviewEnterSnapshot(id, undefined, null, false);
    if (!source || (!primary && !intersectExitRects(source.fromRect, bounds))) continue;
    const node = primary ? ghost : createEnterGhost(source);
    if (source.tileElement) source.tileElement.dataset.previewLaunching = "true";
    page.dataset.previewEnterTarget = "true";
    positionElement(node, rect, bounds);
    node.style.borderRadius = "0px";
    clip.appendChild(node);
    const flight = node.animate(expandFrames(source, rect), {
      duration: PREVIEW_ENTER_EXPAND_DURATION_MS,
      easing: MOTION_EASE_SHEET,
      fill: "both"
    });
    pages.push({ page, source, node, flight, rect, sharp: false });
  }

  let raf = 0;
  const deadline = performance.now() + PREVIEW_ENTER_EXPAND_DURATION_MS + LIVE_READY_MAX_EXTRA_WAIT_MS;
  const tick = () => {
    if (!viewport.isConnected || performance.now() > deadline) {
      complete();
      return;
    }
    let settled = true;
    for (const item of pages) {
      const { page, node, source, flight, rect } = item;
      if (!page.isConnected || Number(page.dataset.previewMediaId) !== source.mediaId) {
        complete();
        return;
      }
      const visual = pageVisual(page);
      const ready = visual && !page.querySelector('.manga-scroll-page-media[data-media-ready="false"]');
      // Use the entire page as the destination. Only the viewport clips a tall manga page.
      const next = (ready ? visual : page).getBoundingClientRect();
      if (!sameImageBounds(rect, next)) {
        positionElement(node, next, bounds);
        if (flight.effect instanceof KeyframeEffect) flight.effect.setKeyframes(expandFrames(source, next));
        item.rect = toRect(next);
      }
      if (ready && !item.sharp) {
        const original = rasterizeElement(visual, next, source.canvas ?? undefined);
        if (original && original !== source.canvas) {
          original.className = "preview-enter-ghost-media";
          node.replaceChildren(original);
        }
        item.sharp = true;
      }
      if (flight.playState !== "finished" || !ready) settled = false;
    }
    raf = window.requestAnimationFrame(settled ? complete : tick);
  };
  viewport.addEventListener("pointerdown", complete, true);
  viewport.addEventListener("wheel", complete, true);
  tick();
  return () => {
    window.cancelAnimationFrame(raf);
    viewport.removeEventListener("pointerdown", complete, true);
    viewport.removeEventListener("wheel", complete, true);
    for (const { page, source, flight } of pages) {
      flight.cancel();
      delete page.dataset.previewEnterTarget;
      if (source.tileElement) delete source.tileElement.dataset.previewLaunching;
    }
    clip.remove();
  };
}

export function startPreviewEnterExpandAnimation(
  snapshot: PreviewEnterSnapshot
): () => void {
  cancelActivePreviewEnterAnimation();
  const ghost = createEnterGhost(snapshot);
  positionElement(ghost, snapshot.fromRect);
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

  let releasePages: (() => void) | undefined;
  let cancelled = false;
  let frameId = 0;
  let handoffTimer: number | null = null;
  let fallbackTimer: number | null = null;

  const cleanup = () => {
    if (cancelled) return;
    cancelled = true;
    releasePages?.();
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

  activeEnterCleanup = cleanup;

  if (typeof ghost.animate !== "function") {
    cleanup();
    return cleanup;
  }

  const runExpandTo = (toRect: ExitRect) => {
    if (cancelled) return;
    positionElement(ghost, toRect);
    ghost.style.borderRadius = "0px";
    const transformAnimation = ghost.animate(expandFrames(snapshot, toRect), {
      duration: PREVIEW_ENTER_EXPAND_DURATION_MS,
      easing: PREVIEW_ENTER_EXPAND_EASING,
      fill: "forwards"
    });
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
    const viewport = document.querySelector<HTMLElement>(
      ".central-preview-overlay :is(.manga-scroll-viewport, .double-page-viewport)"
    );
    if (viewport) {
      const page = viewport.querySelector<HTMLElement>(`[data-preview-media-id="${snapshot.mediaId}"]`);
      if (page && intersectExitRects(page.getBoundingClientRect(), viewport.getBoundingClientRect())) {
        releasePages = expandReadingPages(viewport, snapshot, ghost, cleanup);
      } else if (++attempts < 12) {
        frameId = window.requestAnimationFrame(pollLiveTarget);
      } else {
        cleanup();
      }
      return;
    }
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
